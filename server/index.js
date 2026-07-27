#!/usr/bin/env node
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { Library, HttpError, directoryExists, DELETE_DIR } from './library.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, '..');

/* ------------------------------------------------------------------- args */

function parseArgs(argv) {
  const opts = { root: null, port: 4173, host: '127.0.0.1', open: true };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--port' || arg === '-p') opts.port = Number(argv[++i]);
    else if (arg === '--host') opts.host = argv[++i];
    else if (arg === '--no-open') opts.open = false;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else rest.push(arg);
  }
  opts.root = rest[0] ?? process.env.ASSET_LIBRARY ?? null;
  return opts;
}

const opts = parseArgs(process.argv.slice(2));

if (opts.help) {
  console.log(`
  Asset Library Manager — preview a local asset library and triage it.

    npm start                        then pick the folder in the browser
    npm start -- <library-folder>    open a folder straight away
    node server/index.js <library-folder> [options]

  Options
    -p, --port <n>   port to listen on            (default 4173)
        --host <h>   interface to bind            (default 127.0.0.1)
        --no-open    don't print the ready banner in colour

  Removed files are moved to <library-folder>/${DELETE_DIR}/, keeping their
  original subfolder structure. Nothing is ever deleted from disk, and every
  removal can be undone from the UI.
`);
  process.exit(0);
}

/* ---------------------------------------------------------------- library */

/**
 * The library is chosen either on the command line or, when the server is
 * started bare (`npm start` with no arguments, as most run-scripts do), from
 * the folder picker in the browser.
 */
let library = null;

async function openLibrary(root) {
  if (!directoryExists(root)) throw new HttpError(400, `not a directory: ${root}`);
  const next = new Library(root);
  await next.loadState();
  console.log(`[library] scanning ${next.root} ...`);
  const t0 = Date.now();
  await next.scan();
  console.log(`[library] ${next.assets.length} files in ${Date.now() - t0}ms`);
  library = next;
  return library;
}

function requireLibrary() {
  if (!library) throw new HttpError(409, 'no library is open — choose a folder first');
  return library;
}

if (opts.root) {
  try {
    await openLibrary(opts.root);
  } catch (err) {
    console.error(`error: ${err.message}`);
    process.exit(1);
  }
}

/* ------------------------------------------------------------------ mime */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

/* --------------------------------------------------------------- helpers */

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

async function readBody(req, limit = 1 << 20) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, 'request body too large');
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid JSON body');
  }
}

/** Serve a file from the app's own static directories (never the library). */
async function serveStatic(res, urlPath) {
  const roots = [
    { prefix: '/vendor/three/', dir: path.join(projectRoot, 'node_modules/three') },
    { prefix: '/src/', dir: path.join(projectRoot, 'src') },
    { prefix: '/', dir: path.join(projectRoot, 'public') },
  ];
  for (const { prefix, dir } of roots) {
    if (!urlPath.startsWith(prefix)) continue;
    const relative = urlPath.slice(prefix.length) || 'index.html';
    const abs = path.resolve(dir, relative);
    if (!abs.startsWith(path.resolve(dir))) continue;
    let stat;
    try {
      stat = await fsp.stat(abs);
    } catch {
      continue;
    }
    if (stat.isDirectory()) continue;
    res.writeHead(200, {
      'content-type': MIME[path.extname(abs).toLowerCase()] ?? 'application/octet-stream',
      'content-length': stat.size,
      'cache-control': 'no-cache',
    });
    fs.createReadStream(abs).pipe(res);
    return true;
  }
  return false;
}

/** Stream a library file. Supports Range so large models can be probed cheaply. */
function serveLibraryFile(req, res, abs, size) {
  const range = req.headers.range;
  const headers = {
    'content-type': MIME[path.extname(abs).toLowerCase()] ?? 'application/octet-stream',
    'accept-ranges': 'bytes',
    'cache-control': 'no-store',
  };

  const match = range && /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  if (match) {
    let start = match[1] === '' ? null : Number(match[1]);
    let end = match[2] === '' ? null : Number(match[2]);
    if (start === null) {
      // suffix range: last N bytes
      start = Math.max(0, size - (end ?? 0));
      end = size - 1;
    } else if (end === null || end >= size) {
      end = size - 1;
    }
    if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= size) {
      res.writeHead(416, { 'content-range': `bytes */${size}` });
      res.end();
      return;
    }
    headers['content-range'] = `bytes ${start}-${end}/${size}`;
    headers['content-length'] = end - start + 1;
    res.writeHead(206, headers);
    fs.createReadStream(abs, { start, end }).pipe(res);
    return;
  }

  headers['content-length'] = size;
  res.writeHead(200, headers);
  fs.createReadStream(abs).pipe(res);
}

/* ------------------------------------------------------------------ routes */

function libraryPayload() {
  return {
    configured: true,
    root: library.root,
    deleteDir: DELETE_DIR,
    count: library.assets.length,
    catalog: library.catalog
      ? { counts: library.catalog.counts ?? null, formats: library.catalog.formats ?? null }
      : null,
    manifest: library.manifestName
      ? { name: library.manifestName, buckets: library.manifestBuckets ?? {} }
      : null,
    assets: library.assets,
    state: library.state,
  };
}

/** Directories only, sorted, hidden entries omitted — enough to find a folder. */
async function listDirectories(target) {
  const abs = path.resolve(target && target.length ? target : os.homedir());
  const entries = await fsp.readdir(abs, { withFileTypes: true });
  const dirs = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    dirs.push({ name: entry.name, path: path.join(abs, entry.name) });
  }
  dirs.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

  const parent = path.dirname(abs);
  return { path: abs, parent: parent === abs ? null : parent, home: os.homedir(), entries: dirs };
}

async function handleApi(req, res, url) {
  const route = url.pathname.slice('/api/'.length);

  if (req.method === 'GET' && route === 'browse') {
    try {
      return sendJson(res, 200, await listDirectories(url.searchParams.get('path')));
    } catch (err) {
      throw new HttpError(400, `cannot read that folder: ${err.message}`);
    }
  }

  if (req.method === 'POST' && route === 'open') {
    const { path: target } = await readBody(req);
    if (typeof target !== 'string' || !target.trim()) {
      throw new HttpError(400, 'a folder path is required');
    }
    await openLibrary(target.trim());
    return sendJson(res, 200, libraryPayload());
  }

  if (req.method === 'GET' && route === 'library') {
    if (!library) return sendJson(res, 200, { configured: false, home: os.homedir() });
    return sendJson(res, 200, libraryPayload());
  }

  // Everything past this point operates on an open library.
  requireLibrary();

  if (req.method === 'POST' && route === 'rescan') {
    await library.scan();
    return sendJson(res, 200, { count: library.assets.length, assets: library.assets });
  }

  if (req.method === 'GET' && route === 'state') {
    return sendJson(res, 200, library.state);
  }

  if (req.method === 'POST' && route === 'opened') {
    const { path: p } = await readBody(req);
    return sendJson(res, 200, { path: p, opened: library.markOpened(p) });
  }

  if (req.method === 'POST' && route === 'decide') {
    const { path: p, decision } = await readBody(req);
    return sendJson(res, 200, await library.decide(p, decision ?? null));
  }

  if (req.method === 'POST' && route === 'decide-bulk') {
    const { paths, decision } = await readBody(req, 8 << 20);
    if (!Array.isArray(paths)) throw new HttpError(400, 'paths must be an array');
    const results = [];
    const errors = [];
    for (const p of paths) {
      try {
        results.push(await library.decide(p, decision ?? null));
      } catch (err) {
        errors.push({ path: p, error: err.message });
      }
    }
    return sendJson(res, 200, { results, errors });
  }

  if (req.method === 'POST' && route === 'rename') {
    const { path: p, name } = await readBody(req);
    return sendJson(res, 200, await library.rename(p, name));
  }

  if (req.method === 'POST' && route === 'note') {
    const { path: p, note } = await readBody(req);
    return sendJson(res, 200, { path: p, note: library.setNote(p, note) });
  }

  if (req.method === 'GET' && route === 'export.csv') {
    const csv = library.exportCsv();
    res.writeHead(200, {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': 'attachment; filename="triage-decisions.csv"',
      'content-length': Buffer.byteLength(csv),
    });
    return res.end(csv);
  }

  if (req.method === 'GET' && route === 'raw') {
    const p = url.searchParams.get('path');
    const inDelete = url.searchParams.get('quarantined') === '1';
    const abs = library.resolve(p, { allowDeleteDir: inDelete });
    let stat;
    try {
      stat = await fsp.stat(abs);
    } catch {
      throw new HttpError(404, `not found: ${p}`);
    }
    if (!stat.isFile()) throw new HttpError(400, 'not a file');
    return serveLibraryFile(req, res, abs, stat.size);
  }

  throw new HttpError(404, `no such endpoint: ${route}`);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);
  try {
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      throw new HttpError(405, 'method not allowed');
    }
    if (await serveStatic(res, url.pathname)) return;
    throw new HttpError(404, 'not found');
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500;
    if (status >= 500) console.error(`[${req.method} ${url.pathname}]`, err);
    if (!res.headersSent) sendJson(res, status, { error: err.message });
    else res.end();
  }
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(
      `\nerror: port ${opts.port} is already in use.\n` +
        `Something else is on it — most likely another copy of this server.\n\n` +
        `  Use a different port:  npm start -- --port ${opts.port + 1}\n`
    );
  } else if (err.code === 'EACCES') {
    console.error(`\nerror: not allowed to bind ${opts.host}:${opts.port}.\n`);
  } else {
    console.error(`\nerror: ${err.message}\n`);
  }
  process.exit(1);
});

server.listen(opts.port, opts.host, () => {
  const bold = opts.open ? '\x1b[1m' : '';
  const reset = opts.open ? '\x1b[0m' : '';
  const where = `${bold}http://${opts.host}:${opts.port}${reset}`;

  if (library) {
    console.log(`
  ${bold}Asset Library Manager${reset}
  library   ${library.root}
  files     ${library.assets.length}
  removals  ${library.root}/${DELETE_DIR}
  open      ${where}
`);
  } else {
    console.log(`
  ${bold}Asset Library Manager${reset}
  open      ${where}
  then      choose your asset folder in the browser

  (or restart with:  npm start -- /path/to/your/library)
`);
  }
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    if (library) {
      console.log('\n[state] flushing decisions ...');
      await library.close().catch((err) => console.error(err.message));
    }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 500).unref();
  });
}
