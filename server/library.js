import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';

export const DELETE_DIR = '_DELETE';
export const STATE_DIR = '.asset-triage';
const STATE_FILE = 'state.json';

// Directories we never walk into: our own quarantine + bookkeeping, plus the
// usual junk that shows up on media copied off old CDs and Mac volumes.
const SKIP_DIRS = new Set([
  DELETE_DIR,
  STATE_DIR,
  '.git',
  '.Trashes',
  '.Spotlight-V100',
  '.fseventsd',
  '__MACOSX',
  'node_modules',
]);

const SKIP_FILES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini', '.localized']);

/**
 * A library rooted at an absolute directory on disk. Owns the file scan, the
 * decision state, and the only two operations that touch user data: quarantine
 * (move into _DELETE) and restore (move back out).
 */
export class Library {
  constructor(root) {
    this.root = path.resolve(root);
    this.stateDir = path.join(this.root, STATE_DIR);
    this.statePath = path.join(this.stateDir, STATE_FILE);
    this.deleteRoot = path.join(this.root, DELETE_DIR);
    this.state = { version: 1, decisions: {}, opened: {}, moves: {}, notes: {}, tags: {} };
    this.assets = [];
    this.catalog = null;
    this._writeTimer = null;
    this._writing = null;
  }

  /* ---------------------------------------------------------------- paths */

  /**
   * Resolve a library-relative path to an absolute one, refusing anything that
   * escapes the root. Every request-supplied path goes through here.
   */
  resolve(relPath, { allowDeleteDir = false } = {}) {
    if (typeof relPath !== 'string' || relPath.length === 0) {
      throw new HttpError(400, 'path is required');
    }
    if (relPath.includes('\0')) throw new HttpError(400, 'invalid path');
    const abs = path.resolve(this.root, relPath);
    const rel = path.relative(this.root, abs);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new HttpError(403, 'path escapes the library root');
    }
    const top = rel.split(path.sep)[0];
    if (!allowDeleteDir && (top === STATE_DIR || top === DELETE_DIR)) {
      throw new HttpError(403, `path is inside ${top}`);
    }
    return abs;
  }

  rel(absPath) {
    return path.relative(this.root, absPath).split(path.sep).join('/');
  }

  /* ---------------------------------------------------------------- state */

  async loadState() {
    try {
      const raw = await fs.readFile(this.statePath, 'utf8');
      const parsed = JSON.parse(raw);
      this.state = {
        version: 1,
        decisions: parsed.decisions ?? {},
        opened: parsed.opened ?? {},
        moves: parsed.moves ?? {},
        notes: parsed.notes ?? {},
        tags: parsed.tags ?? {},
      };
    } catch (err) {
      if (err.code !== 'ENOENT') {
        console.warn(`[state] could not read ${this.statePath}: ${err.message}`);
        console.warn('[state] starting from an empty state; the old file is left untouched');
      }
    }
  }

  /** Debounced, atomic state write. Rapid keyboard triage shouldn't thrash the disk. */
  saveState() {
    if (this._writeTimer) clearTimeout(this._writeTimer);
    this._writeTimer = setTimeout(() => {
      this._writeTimer = null;
      this._writing = this.flushState().catch((err) =>
        console.error(`[state] write failed: ${err.message}`)
      );
    }, 250);
  }

  async flushState() {
    await fs.mkdir(this.stateDir, { recursive: true });
    const tmp = `${this.statePath}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(this.state, null, 2), 'utf8');
    await fs.rename(tmp, this.statePath);
  }

  /** Flush anything still pending — used on shutdown so no decision is lost. */
  async close() {
    if (this._writeTimer) {
      clearTimeout(this._writeTimer);
      this._writeTimer = null;
    }
    await this._writing;
    await this.flushState();
  }

  /* ----------------------------------------------------------------- scan */

  async scan() {
    const assets = [];
    const walk = async (dir) => {
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch (err) {
        console.warn(`[scan] skipping ${dir}: ${err.message}`);
        return;
      }
      for (const entry of entries) {
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (SKIP_DIRS.has(entry.name)) continue;
          await walk(abs);
        } else if (entry.isFile()) {
          if (SKIP_FILES.has(entry.name)) continue;
          let stat;
          try {
            stat = await fs.stat(abs);
          } catch {
            continue;
          }
          const rel = this.rel(abs);
          assets.push({
            path: rel,
            name: entry.name,
            dir: path.dirname(rel) === '.' ? '' : path.dirname(rel),
            ext: path.extname(entry.name).slice(1).toLowerCase(),
            bytes: stat.size,
            mtime: stat.mtimeMs,
          });
        }
      }
    };

    await walk(this.root);
    await this.appendQuarantined(assets);
    assets.sort((a, b) => a.path.localeCompare(b.path));

    this.catalog = await this.loadCatalog();
    if (this.catalog) this.mergeCatalog(assets);

    // The catalog describes the library; it isn't part of what gets triaged.
    this.assets = this.catalogName
      ? assets.filter((a) => a.path !== this.catalogName)
      : assets;
    return this.assets;
  }

  /**
   * Files we already quarantined live under `_DELETE/`, which the scan skips.
   * Re-add them at their original paths so they stay visible, reviewable and —
   * most importantly — restorable after a rescan or a restart.
   */
  async appendQuarantined(assets) {
    const present = new Set(assets.map((a) => a.path));
    for (const [original, move] of Object.entries(this.state.moves)) {
      if (present.has(original)) continue;
      const abs = path.join(this.root, move.to);
      let stat;
      try {
        stat = await fs.stat(abs);
      } catch {
        // Deleted for real, outside the tool. Drop the stale bookkeeping.
        delete this.state.moves[original];
        delete this.state.decisions[original];
        this.saveState();
        continue;
      }
      assets.push({
        path: original,
        name: path.basename(original),
        dir: path.dirname(original) === '.' ? '' : path.dirname(original),
        ext: path.extname(original).slice(1).toLowerCase(),
        bytes: stat.size,
        mtime: stat.mtimeMs,
        quarantined: true,
      });
    }
  }

  /**
   * An `_ASSETS.json` sidecar (as produced by the library's own cataloguer)
   * carries metadata we cannot cheaply recompute — vertex counts, source
   * collection, duplicate groups. Disk is still the source of truth for which
   * files exist; the catalog only decorates what the scan found.
   */
  async loadCatalog() {
    for (const name of ['_ASSETS.json', 'ASSETS.json']) {
      const candidate = path.join(this.root, name);
      try {
        const parsed = JSON.parse(await fs.readFile(candidate, 'utf8'));
        if (Array.isArray(parsed?.assets)) {
          console.log(`[catalog] loaded ${parsed.assets.length} records from ${name}`);
          this.catalogName = name;
          return parsed;
        }
      } catch (err) {
        if (err.code !== 'ENOENT') console.warn(`[catalog] ${name}: ${err.message}`);
      }
    }
    return null;
  }

  mergeCatalog(assets) {
    const byPath = new Map();
    for (const record of this.catalog.assets) {
      if (record?.path) byPath.set(String(record.path).replace(/\\/g, '/'), record);
    }
    // Fall back to matching on filename when the tree was reorganised after
    // the catalog was generated. Only unambiguous names are used.
    const byName = new Map();
    for (const [p, record] of byPath) {
      const base = p.split('/').pop().toLowerCase();
      if (byName.has(base)) byName.set(base, null);
      else byName.set(base, record);
    }

    let exact = 0;
    let fuzzy = 0;
    for (const asset of assets) {
      let record = byPath.get(asset.path);
      if (record) exact++;
      else {
        record = byName.get(asset.name.toLowerCase()) || null;
        if (record) fuzzy++;
      }
      if (!record) continue;
      asset.meta = {
        kind: record.kind,
        category: record.category,
        format: record.format,
        parser: record.parser,
        collection: record.collection,
        integrity: record.integrity,
        sha1: record.sha1,
        sourcePath: record.source_path,
        vertices: record.vertices,
        width: record.width,
        height: record.height,
        bitDepth: record.bit_depth,
        colorModel: record.color_model,
        lossless: record.lossless,
        powerOfTwo: record.power_of_two,
        identicalCopies: record.identical_copies,
        qualityScore: record.quality_score,
        mergeRecommended: record.merge_recommended,
        renamed: record.renamed_from_original,
      };
    }
    console.log(`[catalog] matched ${exact} by path, ${fuzzy} by filename`);
  }

  /* ------------------------------------------------------------ decisions */

  markOpened(relPath) {
    this.resolve(relPath);
    const prev = this.state.opened[relPath];
    this.state.opened[relPath] = {
      count: (prev?.count ?? 0) + 1,
      first: prev?.first ?? Date.now(),
      last: Date.now(),
    };
    this.saveState();
    return this.state.opened[relPath];
  }

  /**
   * Record a keep/remove/undecided verdict. `remove` quarantines the file
   * immediately; clearing a `remove` restores it.
   */
  async decide(relPath, decision) {
    if (!['keep', 'remove', null].includes(decision)) {
      throw new HttpError(400, `unknown decision: ${decision}`);
    }
    const previous = this.state.decisions[relPath]?.decision ?? null;
    if (previous === decision) return this.decisionFor(relPath);

    if (decision === 'remove') {
      await this.quarantine(relPath);
    } else if (previous === 'remove') {
      await this.restore(relPath);
    }

    if (decision === null) delete this.state.decisions[relPath];
    else this.state.decisions[relPath] = { decision, at: Date.now() };

    this.saveState();
    return this.decisionFor(relPath);
  }

  decisionFor(relPath) {
    return {
      path: relPath,
      decision: this.state.decisions[relPath]?.decision ?? null,
      move: this.state.moves[relPath] ?? null,
      opened: this.state.opened[relPath] ?? null,
    };
  }

  /** Move a file into `_DELETE/`, preserving its directory structure. */
  async quarantine(relPath) {
    const from = this.resolve(relPath);
    await fs.access(from).catch(() => {
      throw new HttpError(404, `file not found: ${relPath}`);
    });

    const target = await uniquePath(path.join(this.deleteRoot, relPath));
    await fs.mkdir(path.dirname(target), { recursive: true });
    await moveFile(from, target);

    this.state.moves[relPath] = { to: this.rel(target), at: Date.now() };
    return this.state.moves[relPath];
  }

  /** Move a quarantined file back to exactly where it came from. */
  async restore(relPath) {
    const move = this.state.moves[relPath];
    if (!move) return null;
    const from = this.resolve(move.to, { allowDeleteDir: true });
    const to = this.resolve(relPath);

    try {
      await fs.access(from);
    } catch {
      // Someone emptied _DELETE by hand. Forget the move rather than fail the
      // whole request — the user's intent (undo the removal) is unachievable,
      // but the state should stop claiming the file is quarantined.
      delete this.state.moves[relPath];
      throw new HttpError(409, `quarantined file is gone: ${move.to}`);
    }

    await fs.mkdir(path.dirname(to), { recursive: true });
    const target = await uniquePath(to);
    await moveFile(from, target);
    delete this.state.moves[relPath];
    await pruneEmptyDirs(path.dirname(from), this.deleteRoot);
    return { restoredTo: this.rel(target) };
  }

  setNote(relPath, note) {
    this.resolve(relPath);
    if (note) this.state.notes[relPath] = String(note).slice(0, 2000);
    else delete this.state.notes[relPath];
    this.saveState();
    return this.state.notes[relPath] ?? null;
  }

  /* --------------------------------------------------------------- export */

  exportCsv() {
    const rows = [['path', 'decision', 'decided_at', 'opened_count', 'last_opened', 'moved_to', 'note']];
    const paths = new Set([
      ...Object.keys(this.state.decisions),
      ...Object.keys(this.state.opened),
      ...Object.keys(this.state.notes),
    ]);
    for (const p of [...paths].sort()) {
      rows.push([
        p,
        this.state.decisions[p]?.decision ?? '',
        this.state.decisions[p] ? new Date(this.state.decisions[p].at).toISOString() : '',
        this.state.opened[p]?.count ?? 0,
        this.state.opened[p] ? new Date(this.state.opened[p].last).toISOString() : '',
        this.state.moves[p]?.to ?? '',
        this.state.notes[p] ?? '',
      ]);
    }
    return rows.map((r) => r.map(csvCell).join(',')).join('\n');
  }
}

/* -------------------------------------------------------------- utilities */

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function csvCell(value) {
  const s = String(value ?? '');
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** `rename` across filesystems throws EXDEV; fall back to copy + unlink. */
async function moveFile(from, to) {
  try {
    await fs.rename(from, to);
  } catch (err) {
    if (err.code !== 'EXDEV') throw err;
    await fs.copyFile(from, to);
    await fs.unlink(from);
  }
}

/** Never overwrite: `FOO.COB` becomes `FOO (2).COB` if taken. */
async function uniquePath(desired) {
  const dir = path.dirname(desired);
  const ext = path.extname(desired);
  const base = path.basename(desired, ext);
  let candidate = desired;
  let n = 2;
  for (;;) {
    try {
      await fs.access(candidate);
    } catch {
      return candidate;
    }
    candidate = path.join(dir, `${base} (${n})${ext}`);
    n++;
  }
}

/** After a restore, tidy up the now-empty directory chain inside _DELETE. */
async function pruneEmptyDirs(dir, stopAt) {
  let current = path.resolve(dir);
  const stop = path.resolve(stopAt);
  while (current.startsWith(stop) && current !== stop) {
    try {
      const entries = await fs.readdir(current);
      if (entries.length > 0) return;
      await fs.rmdir(current);
    } catch {
      return;
    }
    current = path.dirname(current);
  }
}

export function directoryExists(p) {
  try {
    return fsSync.statSync(p).isDirectory();
  } catch {
    return false;
  }
}
