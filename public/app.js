import { Preview, formatBytes } from './preview.js';
import { guess, GROUPS, FORMATS } from '/src/formats.js';

/**
 * Triage workspace controller: owns the asset index, the filter state, the
 * virtualised list, and the keep/remove verdicts.
 *
 * The library can hold tens of thousands of files, so the list never puts more
 * DOM nodes on the page than fit on screen, and filtering runs over plain
 * arrays rather than the DOM.
 */

const ROW_HEIGHT = 30;
const OVERSCAN = 8;
const MAX_VISIBLE_ROWS = 200;

const el = (id) => document.getElementById(id);

const dom = {
  app: el('app'),
  boot: el('boot'),
  bootMessage: el('boot-message'),
  root: el('library-root'),
  search: el('search'),
  progressKeep: el('progress-keep'),
  progressRemove: el('progress-remove'),
  progressLabel: el('progress-label'),
  rescan: el('btn-rescan'),
  shortcutsBtn: el('btn-shortcuts'),
  shortcuts: el('shortcuts'),
  shortcutsClose: el('shortcuts-close'),
  filterStatus: el('filter-status'),
  filterViewed: el('filter-viewed'),
  filterGroup: el('filter-group'),
  filterFormat: el('filter-format'),
  filterFolder: el('filter-folder'),
  filterCollection: el('filter-collection'),
  filterBucket: el('filter-bucket'),
  filterNote: el('filter-note'),
  bucketGroup: el('filters-bucket-group'),
  noteGroup: el('filters-note-group'),
  bulkRemove: el('btn-bulk-remove'),
  listCount: el('list-count'),
  listScroll: el('list-scroll'),
  listSizer: el('list-sizer'),
  listRows: el('list-rows'),
  listEmpty: el('list-empty'),
  sort: el('sort'),
  advance: el('opt-advance'),
  stageCanvas: el('stage-canvas'),
  stageOverlay: el('stage-overlay'),
  stageHud: el('stage-hud'),
  detailName: el('detail-name'),
  detailPath: el('detail-path'),
  detailBadges: el('detail-badges'),
  detailFacts: el('detail-facts'),
  detailNotice: el('detail-notice'),
  detailDupes: el('detail-dupes'),
  detailNote: el('detail-note'),
  renameBtn: el('btn-rename'),
  renameForm: el('rename-form'),
  renameInput: el('rename-input'),
  keep: el('btn-keep'),
  remove: el('btn-remove'),
  clear: el('btn-clear'),
  toasts: el('toasts'),
  picker: el('picker'),
  pickerForm: el('picker-form'),
  pickerPath: el('picker-path'),
  pickerOpen: el('picker-open'),
  pickerError: el('picker-error'),
  pickerList: el('picker-list'),
  pickerHere: el('picker-here'),
  pickerUp: el('picker-up'),
  pickerHome: el('picker-home'),
};

const state = {
  assets: [],
  byPath: new Map(),
  duplicates: new Map(), // sha1 -> asset[]
  filtered: [],
  selected: null,
  decisions: {},
  opened: {},
  moves: {},
  notes: {},
  filters: {
    status: new Set(),
    viewed: new Set(),
    group: new Set(),
    format: new Set(),
    folder: new Set(),
    collection: new Set(),
    bucket: new Set(),
    note: new Set(),
    search: '',
  },
  hasManifest: false,
  sort: 'path',
  undo: [],
  rowPool: [],
  loadToken: 0,
};

const preview = new Preview({
  canvasEl: dom.stageCanvas,
  overlayEl: dom.stageOverlay,
  hudEl: dom.stageHud,
});

/* ------------------------------------------------------------------ boot */

init();

async function init() {
  try {
    const library = await api('/api/library');
    dom.boot.hidden = true;

    // Started without a folder (a bare `npm start`) — ask for one.
    if (!library.configured) {
      await showPicker(library.home);
      return;
    }
    startWorkspace(library);
  } catch (err) {
    dom.boot.classList.add('boot--error');
    dom.bootMessage.textContent = `Could not load the library: ${err.message}`;
  }
}

let workspaceStarted = false;

function startWorkspace(library) {
  dom.picker.hidden = true;
  adoptLibrary(library);
  dom.app.hidden = false;
  if (!workspaceStarted) {
    bindEvents();
    workspaceStarted = true;
  }
  applyFilters();
  if (state.filtered.length) select(state.filtered[0].path, { open: true });
}

/* ---------------------------------------------------------- folder picker */

async function showPicker(startAt) {
  dom.picker.hidden = false;
  bindPickerEvents();
  await browseTo(startAt);
  dom.pickerPath.focus();
}

let pickerBound = false;

function bindPickerEvents() {
  if (pickerBound) return;
  pickerBound = true;

  dom.pickerForm.addEventListener('submit', (event) => {
    event.preventDefault();
    openFolder(dom.pickerPath.value.trim());
  });
  dom.pickerUp.addEventListener('click', () => {
    if (dom.pickerUp.dataset.target) browseTo(dom.pickerUp.dataset.target);
  });
  dom.pickerHome.addEventListener('click', () => {
    if (dom.pickerHome.dataset.target) browseTo(dom.pickerHome.dataset.target);
  });
}

async function browseTo(target) {
  try {
    const result = await api(`/api/browse?path=${encodeURIComponent(target ?? '')}`);
    dom.pickerHere.textContent = result.path;
    dom.pickerHere.title = result.path;
    dom.pickerPath.value = result.path;

    dom.pickerUp.dataset.target = result.parent ?? '';
    dom.pickerUp.disabled = !result.parent;
    dom.pickerHome.dataset.target = result.home ?? '';

    if (result.entries.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'picker__empty';
      empty.textContent = 'No subfolders here. Press Open to use this folder.';
      dom.pickerList.replaceChildren(empty);
      return;
    }

    dom.pickerList.replaceChildren(
      ...result.entries.map((entry) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'picker__item';
        button.textContent = entry.name;
        button.title = entry.path;
        // Single click descends; double click commits, matching a file dialog.
        button.addEventListener('click', () => browseTo(entry.path));
        button.addEventListener('dblclick', () => openFolder(entry.path));
        return button;
      })
    );
  } catch (err) {
    showPickerError(err.message);
  }
}

async function openFolder(target) {
  if (!target) return showPickerError('Enter or choose a folder first.');
  dom.pickerOpen.disabled = true;
  dom.pickerOpen.textContent = 'Scanning…';
  showPickerError(null);
  try {
    const library = await api('/api/open', { path: target });
    // Switching libraries mid-session: reload so no state from the previous
    // one (selection, undo stack, filters) can leak into the new one.
    if (workspaceStarted && library.root !== state.root) {
      window.location.reload();
      return;
    }
    state.root = library.root;
    startWorkspace(library);
  } catch (err) {
    showPickerError(err.message);
  } finally {
    dom.pickerOpen.disabled = false;
    dom.pickerOpen.textContent = 'Open';
  }
}

function showPickerError(message) {
  dom.pickerError.hidden = !message;
  if (message) dom.pickerError.textContent = message;
}

function adoptLibrary(library) {
  dom.root.textContent = library.root;
  dom.root.title = `${library.root}\n\nClick to open a different folder`;
  state.root = library.root;
  state.hasManifest = Boolean(library.manifest);
  dom.bucketGroup.hidden = !state.hasManifest;
  dom.noteGroup.hidden = !state.hasManifest;
  Object.assign(state, {
    decisions: library.state.decisions ?? {},
    opened: library.state.opened ?? {},
    moves: library.state.moves ?? {},
    notes: library.state.notes ?? {},
  });
  indexAssets(library.assets);
}

function indexAssets(assets) {
  state.assets = assets;
  state.byPath = new Map();
  state.duplicates = new Map();

  for (const asset of assets) {
    asset.format = guess(asset.name, asset.meta?.format);
    // Precomputed lowercase haystack: search runs on every keystroke over the
    // whole library, and rebuilding these strings each time is what makes a
    // naive implementation feel sluggish.
    asset.haystack = [
      asset.path,
      asset.meta?.category ?? '',
      asset.meta?.collection ?? '',
      asset.meta?.sourcePath ?? '',
      asset.format.label,
    ]
      .join(' ')
      .toLowerCase();
    asset.topFolder = asset.path.split('/')[0] ?? '';

    state.byPath.set(asset.path, asset);

    const sha1 = asset.meta?.sha1;
    if (sha1) {
      if (!state.duplicates.has(sha1)) state.duplicates.set(sha1, []);
      state.duplicates.get(sha1).push(asset);
    }
  }

  for (const [sha1, group] of state.duplicates) {
    if (group.length < 2) state.duplicates.delete(sha1);
  }
}

/* --------------------------------------------------------------- filtering */

const STATUS_OPTIONS = [
  { id: 'undecided', label: 'Undecided' },
  { id: 'keep', label: 'Keep' },
  { id: 'remove', label: 'Removed' },
];

const VIEWED_OPTIONS = [
  { id: 'unviewed', label: 'Not opened' },
  { id: 'viewed', label: 'Opened' },
];

const GROUP_OPTIONS = [
  { id: GROUPS.MODEL, label: 'Models' },
  { id: GROUPS.IMAGE, label: 'Textures' },
  { id: GROUPS.TERRAIN, label: 'Terrain' },
  { id: GROUPS.SCENE, label: 'Scenes' },
  { id: GROUPS.FONT, label: 'Fonts' },
  { id: GROUPS.TEXT, label: 'Text' },
  { id: GROUPS.ARCHIVE, label: 'Archives' },
  { id: GROUPS.BINARY, label: 'Other' },
];

function statusOf(asset) {
  return state.decisions[asset.path]?.decision ?? 'undecided';
}

function matches(asset, filters, { skip = null } = {}) {
  if (skip !== 'status' && filters.status.size && !filters.status.has(statusOf(asset))) return false;
  if (skip !== 'viewed' && filters.viewed.size) {
    const viewed = state.opened[asset.path] ? 'viewed' : 'unviewed';
    if (!filters.viewed.has(viewed)) return false;
  }
  if (skip !== 'group' && filters.group.size && !filters.group.has(asset.format.group)) return false;
  if (skip !== 'format' && filters.format.size && !filters.format.has(asset.format.id)) return false;
  if (skip !== 'folder' && filters.folder.size && !filters.folder.has(asset.topFolder)) return false;
  if (skip !== 'collection' && filters.collection.size) {
    if (!filters.collection.has(asset.meta?.collection ?? '—')) return false;
  }
  if (skip !== 'bucket' && filters.bucket.size && !filters.bucket.has(asset.manifest?.bucket ?? '—')) {
    return false;
  }
  if (skip !== 'note' && filters.note.size && !filters.note.has(asset.manifest?.note ?? '—')) {
    return false;
  }
  if (filters.search && !asset.haystack.includes(filters.search)) return false;
  return true;
}

function applyFilters({ keepSelection = true } = {}) {
  const filters = state.filters;
  state.filtered = state.assets.filter((asset) => matches(asset, filters));
  sortFiltered();
  renderFacets();
  renderList();
  updateCounts();

  if (keepSelection && state.selected && !state.filtered.some((a) => a.path === state.selected)) {
    // The selected file no longer matches; keep it shown in the inspector but
    // don't pretend it is in the list.
    renderRows();
  }
}

function sortFiltered() {
  const cmp = {
    path: (a, b) => a.path.localeCompare(b.path),
    name: (a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path),
    'size-desc': (a, b) => b.bytes - a.bytes,
    'size-asc': (a, b) => a.bytes - b.bytes,
    'quality-desc': (a, b) => (b.meta?.qualityScore ?? -Infinity) - (a.meta?.qualityScore ?? -Infinity),
    dupes: (a, b) => {
      const ga = state.duplicates.get(a.meta?.sha1)?.length ?? 0;
      const gb = state.duplicates.get(b.meta?.sha1)?.length ?? 0;
      if (ga !== gb) return gb - ga;
      return (a.meta?.sha1 ?? '').localeCompare(b.meta?.sha1 ?? '') || a.path.localeCompare(b.path);
    },
  }[state.sort];
  state.filtered.sort(cmp);
}

/* ------------------------------------------------------------------ facets */

function renderFacets() {
  renderChips(dom.filterStatus, STATUS_OPTIONS, 'status', (asset) => [statusOf(asset)]);
  renderChips(dom.filterViewed, VIEWED_OPTIONS, 'viewed', (asset) => [
    state.opened[asset.path] ? 'viewed' : 'unviewed',
  ]);
  renderChips(dom.filterGroup, GROUP_OPTIONS, 'group', (asset) => [asset.format.group]);

  if (state.hasManifest) {
    renderFacetList(dom.filterBucket, 'bucket', (a) => a.manifest?.bucket ?? '—', (id) => id);
    renderFacetList(dom.filterNote, 'note', (a) => a.manifest?.note ?? '—', (id) => id);
  }

  renderFacetList(dom.filterFormat, 'format', (asset) => asset.format.id, (id) => FORMATS[id]?.label ?? id);
  renderFacetList(dom.filterFolder, 'folder', (asset) => asset.topFolder, (id) => id || '(root)');
  renderFacetList(dom.filterCollection, 'collection', (asset) => asset.meta?.collection ?? '—', (id) => id);
}

/** Counts for a facet ignore that facet's own selection, so it stays explorable. */
function countsFor(dimension, keyOf) {
  const counts = new Map();
  for (const asset of state.assets) {
    if (!matches(asset, state.filters, { skip: dimension })) continue;
    const key = keyOf(asset);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function renderChips(container, options, dimension, keysOf) {
  const counts = countsFor(dimension, (asset) => keysOf(asset)[0]);
  const selected = state.filters[dimension];
  container.replaceChildren(
    ...options.map(({ id, label }) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'chip';
      button.setAttribute('aria-pressed', String(selected.has(id)));
      button.textContent = label;

      const count = document.createElement('span');
      count.className = 'chip__count';
      count.textContent = (counts.get(id) ?? 0).toLocaleString();
      button.appendChild(count);

      button.addEventListener('click', () => toggleFilter(dimension, id));
      return button;
    })
  );
}

function renderFacetList(container, dimension, keyOf, labelOf) {
  const counts = countsFor(dimension, keyOf);
  const selected = state.filters[dimension];
  const entries = [...counts.entries()].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])));

  container.replaceChildren(
    ...entries.map(([id, count]) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'facet__item';
      button.setAttribute('aria-pressed', String(selected.has(id)));

      const label = document.createElement('span');
      label.className = 'facet__label';
      label.textContent = labelOf(id);
      label.title = labelOf(id);

      const badge = document.createElement('span');
      badge.className = 'facet__count';
      badge.textContent = count.toLocaleString();

      button.append(label, badge);
      button.addEventListener('click', () => toggleFilter(dimension, id));
      return button;
    })
  );
}

function toggleFilter(dimension, id) {
  const set = state.filters[dimension];
  if (set.has(id)) set.delete(id);
  else set.add(id);
  applyFilters();
}

/* -------------------------------------------------------- virtualised list */

function renderList() {
  dom.listSizer.style.height = `${state.filtered.length * ROW_HEIGHT}px`;
  dom.listEmpty.hidden = state.filtered.length > 0;
  renderRows();
}

function renderRows() {
  const scrollTop = dom.listScroll.scrollTop;
  const viewport = dom.listScroll.clientHeight;
  const first = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN);
  const last = Math.min(state.filtered.length, Math.ceil((scrollTop + viewport) / ROW_HEIGHT) + OVERSCAN);

  // Hard ceiling. No viewport is 200 rows tall, so exceeding this means the
  // scroller lost its height constraint — render a screenful rather than
  // materialising the whole library.
  let needed = Math.max(0, last - first);
  if (needed > MAX_VISIBLE_ROWS) {
    console.warn(
      `[list] viewport reported ${viewport}px, asking for ${needed} rows — ` +
        'the scroll container has lost its height constraint'
    );
    needed = MAX_VISIBLE_ROWS;
  }

  while (state.rowPool.length < needed) {
    const row = createRow();
    state.rowPool.push(row);
    dom.listRows.appendChild(row.element);
  }
  for (let i = needed; i < state.rowPool.length; i++) state.rowPool[i].element.hidden = true;

  for (let i = 0; i < needed; i++) {
    const index = first + i;
    updateRow(state.rowPool[i], state.filtered[index], index);
  }
}

function createRow() {
  const element = document.createElement('div');
  element.className = 'row';
  element.setAttribute('role', 'option');

  const dot = document.createElement('span');
  dot.className = 'row__dot';
  const name = document.createElement('span');
  name.className = 'row__name';
  const dir = document.createElement('span');
  dir.className = 'row__dir';
  const size = document.createElement('span');
  size.className = 'row__size';

  element.append(dot, name, dir, size);
  const row = { element, name, dir, size, path: null };

  element.addEventListener('click', () => {
    if (row.path) select(row.path, { open: true });
  });
  return row;
}

function updateRow(row, asset, index) {
  const { element } = row;
  element.hidden = false;
  element.style.transform = `translateY(${index * ROW_HEIGHT}px)`;
  row.path = asset.path;

  const status = statusOf(asset);
  element.className = `row${status === 'keep' ? ' row--keep' : status === 'remove' ? ' row--remove' : ''}${
    state.opened[asset.path] && status === 'undecided' ? ' row--viewed' : ''
  }`;
  element.setAttribute('aria-selected', String(asset.path === state.selected));

  row.name.textContent = asset.name;
  row.dir.textContent = asset.dir;
  row.dir.title = asset.path;
  row.size.textContent = formatBytes(asset.bytes);
}

function updateCounts() {
  const total = state.assets.length;
  let keep = 0;
  let remove = 0;
  for (const decision of Object.values(state.decisions)) {
    if (decision.decision === 'keep') keep++;
    else if (decision.decision === 'remove') remove++;
  }
  const decided = keep + remove;

  // An empty library would otherwise produce `width: NaN%`.
  const pct = (n) => (total > 0 ? (n / total) * 100 : 0);
  dom.progressKeep.style.width = `${pct(keep)}%`;
  dom.progressRemove.style.width = `${pct(remove)}%`;
  dom.progressLabel.textContent =
    `${decided.toLocaleString()} / ${total.toLocaleString()} decided · ` +
    `${keep.toLocaleString()} keep · ${remove.toLocaleString()} remove`;

  dom.listCount.textContent =
    state.filtered.length === total
      ? `${total.toLocaleString()} file${total === 1 ? '' : 's'}`
      : `${state.filtered.length.toLocaleString()} of ${total.toLocaleString()}`;

  // Bulk removal is offered only for a genuinely narrowed selection — never
  // for "everything", which would be a catastrophic mis-click.
  const undecided = state.filtered.filter((a) => statusOf(a) === 'undecided');
  const narrowed = state.filtered.length < total && undecided.length > 1;
  dom.bulkRemove.hidden = !narrowed;
  if (narrowed) {
    dom.bulkRemove.textContent = `Remove all ${undecided.length.toLocaleString()}`;
    dom.bulkRemove.title = `Move these ${undecided.length.toLocaleString()} undecided files to _DELETE/`;
  }
}

/* -------------------------------------------------------------- selection */

async function select(path, { open = false } = {}) {
  const asset = state.byPath.get(path);
  if (!asset) return;
  // Moving to another file abandons an in-progress rename rather than
  // silently applying it to the wrong asset.
  if (!dom.renameForm.hidden && path !== state.selected) cancelRename();
  state.selected = path;
  renderRows();
  scrollSelectedIntoView();
  renderInspector(asset);

  if (!open) return;
  await openAsset(asset);
}

function scrollSelectedIntoView() {
  const index = state.filtered.findIndex((a) => a.path === state.selected);
  if (index === -1) return;
  const top = index * ROW_HEIGHT;
  const { scrollTop, clientHeight } = dom.listScroll;
  if (top < scrollTop) dom.listScroll.scrollTop = top;
  else if (top + ROW_HEIGHT > scrollTop + clientHeight) {
    dom.listScroll.scrollTop = top + ROW_HEIGHT - clientHeight;
  }
}

async function openAsset(asset) {
  const token = ++state.loadToken;
  const quarantined = statusOf(asset) === 'remove';

  try {
    const url = `/api/raw?path=${encodeURIComponent(quarantined ? state.moves[asset.path]?.to ?? asset.path : asset.path)}${
      quarantined ? '&quarantined=1' : ''
    }`;
    const response = await fetch(url);
    if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
    const buffer = await response.arrayBuffer();
    if (token !== state.loadToken) return;

    const result = await preview.render(asset, buffer);
    if (!result || token !== state.loadToken) return;

    // "Opened" means the file was actually shown, not merely highlighted.
    markOpened(asset);
    renderInspector(asset, { detected: result.format, notice: result.notice });
  } catch (err) {
    if (token !== state.loadToken) return;
    showNotice({ level: 'error', text: err.message });
  }
}

async function markOpened(asset) {
  const wasUnopened = !state.opened[asset.path];
  try {
    const { opened } = await api('/api/opened', { path: asset.path });
    state.opened[asset.path] = opened;
    if (wasUnopened) {
      renderRows();
      renderFacets();
    }
  } catch {
    /* view tracking is best-effort; never block the preview on it */
  }
}

/* -------------------------------------------------------------- inspector */

function renderInspector(asset, { detected = null, notice = null } = {}) {
  dom.detailName.textContent = asset.name;
  dom.detailPath.textContent = asset.path;
  dom.detailNote.value = state.notes[asset.path] ?? '';

  const format = detected ?? asset.format;
  const status = statusOf(asset);
  const badges = [];

  if (status === 'keep') badges.push(['Keep', 'badge--keep']);
  if (status === 'remove') badges.push(['Removed', 'badge--remove']);
  badges.push([format.label, format.support === 'full' ? '' : 'badge--warn']);
  if (state.opened[asset.path]) badges.push([`opened ×${state.opened[asset.path].count}`, '']);
  if (asset.meta?.integrity && asset.meta.integrity !== 'ok') badges.push(['damaged', 'badge--warn']);
  if (asset.meta?.identicalCopies > 0) {
    badges.push([`${asset.meta.identicalCopies} identical copies`, 'badge--accent']);
  }
  if (detected && asset.format.id !== detected.id) {
    badges.push([`catalog said ${asset.format.label}`, 'badge--warn']);
  }
  if (asset.manifest?.bucket) {
    badges.push([asset.manifest.bucket, asset.manifest.bucket.startsWith('_') ? 'badge--warn' : '']);
  }

  dom.detailBadges.replaceChildren(
    ...badges.map(([text, cls]) => {
      const span = document.createElement('span');
      span.className = `badge ${cls}`.trim();
      span.textContent = text;
      return span;
    })
  );

  const meta = asset.meta ?? {};
  const facts = [
    ['Size', formatBytes(asset.bytes)],
    ['Folder', asset.dir || '(root)'],
    meta.category ? ['Category', meta.category] : null,
    meta.collection ? ['Collection', meta.collection] : null,
    meta.vertices != null ? ['Vertices', Number(meta.vertices).toLocaleString()] : null,
    meta.width != null ? ['Pixels', `${meta.width} x ${meta.height}`] : null,
    meta.bitDepth != null ? ['Bit depth', `${meta.bitDepth} (${meta.colorModel ?? '—'})`] : null,
    meta.lossless != null ? ['Lossless', meta.lossless ? 'yes' : 'no'] : null,
    meta.powerOfTwo != null ? ['Power of two', meta.powerOfTwo ? 'yes' : 'no'] : null,
    meta.qualityScore != null ? ['Quality score', Number(meta.qualityScore).toFixed(3)] : null,
    meta.integrity && meta.integrity !== 'ok' ? ['Integrity', meta.integrity] : null,
    meta.sourcePath && meta.sourcePath !== asset.path ? ['Original path', meta.sourcePath] : null,
    meta.sha1 ? ['SHA-1', meta.sha1] : null,
    state.moves[asset.path] ? ['Moved to', state.moves[asset.path].to] : null,
  ].filter(Boolean);

  dom.detailFacts.replaceChildren(
    ...facts.flatMap(([label, value]) => {
      const dt = document.createElement('dt');
      dt.textContent = label;
      const dd = document.createElement('dd');
      dd.textContent = value;
      return [dt, dd];
    })
  );

  showNotice(notice);
  renderDuplicates(asset);
  updateVerdictButtons(status);
}

function showNotice(notice) {
  if (!notice) {
    dom.detailNotice.hidden = true;
    return;
  }
  dom.detailNotice.hidden = false;
  dom.detailNotice.className = `notice${notice.level === 'error' ? ' notice--error' : ''}`;
  dom.detailNotice.textContent = notice.text;
}

function renderDuplicates(asset) {
  const group = state.duplicates.get(asset.meta?.sha1);
  const others = group?.filter((a) => a.path !== asset.path) ?? [];
  if (others.length === 0) {
    dom.detailDupes.hidden = true;
    return;
  }

  dom.detailDupes.hidden = false;
  const title = document.createElement('div');
  title.className = 'dupes__title';
  title.textContent = `Byte-identical copies (${others.length})`;

  const buttons = others.map((other) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'dupes__item';
    button.textContent = other.path;
    button.title = other.path;
    button.addEventListener('click', () => select(other.path, { open: true }));
    return button;
  });

  const removeOthers = document.createElement('button');
  removeOthers.type = 'button';
  removeOthers.className = 'btn btn--wide';
  removeOthers.style.marginTop = '4px';
  removeOthers.textContent = `Remove the other ${others.length}`;
  removeOthers.addEventListener('click', () => decideMany(others, 'remove'));

  dom.detailDupes.replaceChildren(title, ...buttons, removeOthers);
}

function updateVerdictButtons(status) {
  dom.keep.classList.toggle('btn--active', status === 'keep');
  dom.remove.classList.toggle('btn--active', status === 'remove');
  dom.clear.disabled = status === 'undecided';
}

/* ----------------------------------------------------------------- rename */

function startRename() {
  const asset = state.byPath.get(state.selected);
  if (!asset) return;

  dom.renameForm.hidden = false;
  dom.renameInput.value = asset.name;
  dom.renameInput.focus();

  // Preselect the stem so typing replaces the name but keeps the extension —
  // the extension is load-bearing here, since it feeds format detection.
  const dot = asset.name.lastIndexOf('.');
  dom.renameInput.setSelectionRange(0, dot > 0 ? dot : asset.name.length);
}

function cancelRename() {
  dom.renameForm.hidden = true;
  dom.renameInput.value = '';
  dom.listScroll.focus();
}

async function commitRename() {
  const asset = state.byPath.get(state.selected);
  const name = dom.renameInput.value.trim();
  if (!asset || !name) return cancelRename();
  if (name === asset.name) return cancelRename();

  try {
    const result = await api('/api/rename', { path: asset.path, name });
    cancelRename();
    if (result.unchanged) return;

    applyRename(asset, result.to, result.name);
    if (result.collided) {
      toast(`That name was taken — saved as ${result.name}`);
    } else {
      toast(`Renamed to ${result.name}`);
    }
  } catch (err) {
    toast(`Rename failed: ${err.message}`, { error: true });
    dom.renameInput.focus();
  }
}

/** Re-key the client-side index so the list, filters and state stay consistent. */
function applyRename(asset, newPath, newName) {
  const oldPath = asset.path;
  state.byPath.delete(oldPath);

  asset.path = newPath;
  asset.name = newName;
  asset.ext = newName.includes('.') ? newName.split('.').pop().toLowerCase() : '';
  asset.format = guess(newName, asset.meta?.format);
  asset.haystack = [
    newPath,
    asset.meta?.category ?? '',
    asset.meta?.collection ?? '',
    asset.meta?.sourcePath ?? '',
    asset.format.label,
  ]
    .join(' ')
    .toLowerCase();
  state.byPath.set(newPath, asset);

  for (const table of [state.decisions, state.opened, state.notes, state.moves]) {
    if (Object.prototype.hasOwnProperty.call(table, oldPath)) {
      table[newPath] = table[oldPath];
      delete table[oldPath];
    }
  }

  // Any pending undo entries still point at the old path.
  for (const batch of state.undo) {
    for (const entry of batch) if (entry.path === oldPath) entry.path = newPath;
  }

  state.selected = newPath;
  applyFilters();
  renderInspector(asset);
}

/* -------------------------------------------------------------- decisions */

async function decide(decision) {
  const asset = state.byPath.get(state.selected);
  if (!asset) return;

  const previous = state.decisions[asset.path]?.decision ?? null;
  if (previous === decision) return;

  try {
    const result = await api('/api/decide', { path: asset.path, decision });
    recordDecision(asset.path, result);
    state.undo.push([{ path: asset.path, previous }]);

    afterDecision(asset, decision);
  } catch (err) {
    toast(`Could not ${decision ?? 'clear'} ${asset.name}: ${err.message}`, { error: true });
  }
}

async function decideMany(assets, decision) {
  const paths = assets.map((a) => a.path);
  const previous = paths.map((p) => ({ path: p, previous: state.decisions[p]?.decision ?? null }));

  try {
    const { results, errors } = await api('/api/decide-bulk', { paths, decision });
    for (const result of results) recordDecision(result.path, result);

    const applied = new Set(results.map((r) => r.path));
    const batch = previous.filter((p) => applied.has(p.path));
    if (batch.length) state.undo.push(batch);

    refreshAfterBulk();
    if (errors.length) {
      toast(`${results.length} updated, ${errors.length} failed`, { error: true });
      console.warn('[bulk] failures:', errors);
    } else {
      toast(`${results.length.toLocaleString()} files marked ${decision}`, { undo: true });
    }
  } catch (err) {
    toast(`Bulk update failed: ${err.message}`, { error: true });
  }
}

function recordDecision(path, result) {
  if (result.decision === null) delete state.decisions[path];
  else state.decisions[path] = { decision: result.decision, at: Date.now() };

  if (result.move) state.moves[path] = result.move;
  else delete state.moves[path];
}

function afterDecision(asset, decision) {
  const shouldAdvance = dom.advance.checked && decision !== null;
  const nextPath = shouldAdvance ? pathAfter(asset.path) : null;

  refreshAfterBulk();

  if (decision === 'remove') {
    toast(`${asset.name} → _DELETE/`, { undo: true });
  }

  if (nextPath) select(nextPath, { open: true });
  else renderInspector(state.byPath.get(state.selected) ?? asset);
}

/** The next row in the current view, computed before filters are reapplied. */
function pathAfter(path) {
  const index = state.filtered.findIndex((a) => a.path === path);
  if (index === -1) return null;
  return state.filtered[index + 1]?.path ?? null;
}

function refreshAfterBulk() {
  const selected = state.selected;
  applyFilters();
  if (selected && state.byPath.has(selected)) {
    renderInspector(state.byPath.get(selected));
  }
}

/**
 * Undo one batch. A single keystroke pushes a batch of one, so this reverses
 * either the last keypress or an entire bulk action — whichever came last.
 */
async function undoLast() {
  const batch = state.undo.pop();
  if (!batch || batch.length === 0) {
    toast('Nothing to undo');
    return;
  }

  // Entries in a batch can have different prior verdicts; restore each group.
  const groups = new Map();
  for (const { path, previous } of batch) {
    const key = previous ?? 'null';
    if (!groups.has(key)) groups.set(key, { decision: previous, paths: [] });
    groups.get(key).paths.push(path);
  }

  try {
    for (const { decision, paths } of groups.values()) {
      const { results } = await api('/api/decide-bulk', { paths, decision });
      for (const result of results) recordDecision(result.path, result);
    }
    refreshAfterBulk();
    if (batch.length === 1) {
      select(batch[0].path);
      toast(`Undid ${batch[0].path.split('/').pop()}`);
    } else {
      toast(`Undid ${batch.length.toLocaleString()} files`);
    }
  } catch (err) {
    toast(`Undo failed: ${err.message}`, { error: true });
  }
}

/* ---------------------------------------------------------------- events */

function bindEvents() {
  dom.listScroll.addEventListener('scroll', renderRows, { passive: true });
  new ResizeObserver(renderRows).observe(dom.listScroll);

  dom.search.addEventListener('input', debounce(() => {
    state.filters.search = dom.search.value.trim().toLowerCase();
    applyFilters();
  }, 120));

  dom.sort.addEventListener('change', () => {
    state.sort = dom.sort.value;
    applyFilters();
  });

  dom.keep.addEventListener('click', () => decide('keep'));
  dom.remove.addEventListener('click', () => decide('remove'));
  dom.clear.addEventListener('click', () => decide(null));

  dom.renameBtn.addEventListener('click', () => {
    if (dom.renameForm.hidden) startRename();
    else cancelRename();
  });

  dom.renameForm.addEventListener('submit', (event) => {
    event.preventDefault();
    commitRename();
  });

  dom.renameInput.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      cancelRename();
    }
  });

  dom.detailNote.addEventListener('change', async () => {
    const path = state.selected;
    if (!path) return;
    const note = dom.detailNote.value.trim();
    try {
      await api('/api/note', { path, note });
      if (note) state.notes[path] = note;
      else delete state.notes[path];
    } catch (err) {
      toast(`Could not save note: ${err.message}`, { error: true });
    }
  });

  dom.rescan.addEventListener('click', async () => {
    dom.rescan.disabled = true;
    try {
      const { assets } = await api('/api/rescan', {});
      indexAssets(assets);
      applyFilters();
      toast(`Rescanned — ${assets.length.toLocaleString()} files`);
    } catch (err) {
      toast(`Rescan failed: ${err.message}`, { error: true });
    } finally {
      dom.rescan.disabled = false;
    }
  });

  dom.bulkRemove.addEventListener('click', async () => {
    const targets = state.filtered.filter((a) => statusOf(a) === 'undecided');
    if (targets.length === 0) return;
    const confirmed = window.confirm(
      `Move ${targets.length.toLocaleString()} files to _DELETE/?\n\n` +
        'They keep their folder structure and can be restored with Undo or by ' +
        'clearing each decision. Nothing is deleted from disk.'
    );
    if (!confirmed) return;
    dom.bulkRemove.disabled = true;
    try {
      await decideMany(targets, 'remove');
    } finally {
      dom.bulkRemove.disabled = false;
    }
  });

  dom.root.addEventListener('click', () => {
    dom.app.hidden = true;
    showPicker(state.root);
  });

  dom.shortcutsBtn.addEventListener('click', () => dom.shortcuts.showModal());
  dom.shortcutsClose.addEventListener('click', () => dom.shortcuts.close());

  document.addEventListener('keydown', onKeyDown);
}

function onKeyDown(event) {
  // The picker is a modal step over the workspace; triage keys must not reach
  // through it and act on whatever was selected before.
  if (!dom.picker.hidden) return;

  const typing =
    event.target instanceof HTMLInputElement ||
    event.target instanceof HTMLTextAreaElement ||
    event.target instanceof HTMLSelectElement;

  if (event.key === 'Escape') {
    if (dom.shortcuts.open) dom.shortcuts.close();
    else if (!dom.renameForm.hidden) cancelRename();
    else if (typing) event.target.blur();
    return;
  }

  // F2 reaches the rename box even from the search field, matching every file
  // manager; everything else defers while the user is typing.
  if (event.key === 'F2') {
    event.preventDefault();
    startRename();
    return;
  }

  // Undo is deliberately global. Reversing a file move — possibly thousands of
  // them — matters more than a text-field's own undo, and focus is often left
  // in the search box. The one exception is an open rename, where undoing the
  // text you are editing is what you actually mean.
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
    if (event.target === dom.renameInput) return;
    event.preventDefault();
    undoLast();
    return;
  }

  if (typing) return;
  if (event.ctrlKey || event.metaKey || event.altKey) return;

  switch (event.key) {
    case '/':
      event.preventDefault();
      dom.search.focus();
      dom.search.select();
      return;
    case 'ArrowDown':
      event.preventDefault();
      step(1);
      return;
    case 'ArrowUp':
      event.preventDefault();
      step(-1);
      return;
    case 'Enter':
      event.preventDefault();
      if (state.selected) openAsset(state.byPath.get(state.selected));
      return;
    case 'Delete':
    case 'Backspace':
      event.preventDefault();
      decide('remove');
      return;
    default:
      break;
  }

  switch (event.key.toLowerCase()) {
    case 'k':
      event.preventDefault();
      decide('keep');
      break;
    case 'x':
      event.preventDefault();
      decide('remove');
      break;
    case 'u':
      event.preventDefault();
      decide(null);
      break;
    case 'n':
      event.preventDefault();
      jumpToNextUndecided();
      break;
    case 'r':
      event.preventDefault();
      preview.resetCamera();
      break;
    case '?':
      dom.shortcuts.showModal();
      break;
    default:
      break;
  }
}

function step(delta) {
  if (state.filtered.length === 0) return;
  const index = state.filtered.findIndex((a) => a.path === state.selected);
  const next = Math.min(state.filtered.length - 1, Math.max(0, (index === -1 ? 0 : index) + delta));
  select(state.filtered[next].path, { open: true });
}

function jumpToNextUndecided() {
  const start = state.filtered.findIndex((a) => a.path === state.selected);
  for (let i = start + 1; i < state.filtered.length; i++) {
    if (statusOf(state.filtered[i]) === 'undecided') {
      select(state.filtered[i].path, { open: true });
      return;
    }
  }
  toast('No undecided files after this one');
}

/* -------------------------------------------------------------- utilities */

async function api(url, body) {
  const response = await fetch(url, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error ?? `${response.status} ${response.statusText}`);
  return payload;
}

function toast(message, { error = false, undo = false } = {}) {
  const node = document.createElement('div');
  node.className = `toast${error ? ' toast--error' : ''}`;

  const text = document.createElement('span');
  text.textContent = message;
  node.appendChild(text);

  if (undo) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'toast__action';
    button.textContent = 'Undo';
    button.addEventListener('click', () => {
      node.remove();
      undoLast();
    });
    node.appendChild(button);
  }

  dom.toasts.appendChild(node);
  setTimeout(() => node.remove(), undo ? 6000 : 3200);
}

function debounce(fn, ms) {
  let timer = null;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}
