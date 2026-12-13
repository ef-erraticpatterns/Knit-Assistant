// State lives in localStorage; photos and PDFs live in IndexedDB so they never fill it up.
const KEY = 'knit-assistant-v2';
const OLD_KEY = 'knit-assistant-v1';

// Projects and wishlist patterns can have several photos; the first is the cover.
export const photosOf = x => (x?.photos?.length ? x.photos : [x?.cover || x?.image].filter(r => r?.id || r?.url));

export const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
export const STATUSES = [['idea', 'Idea'], ['planning', 'Planning'], ['buying', 'Buying'], ['knitting', 'Knitting'], ['done', 'Done']];

const blank = () => ({ version: 2, projects: [], wishlist: [], stash: [], tutorials: [], people: [], chat: [], activeId: null, updatedAt: 0 });

// Old (v1) projects had steps with counters and a base64 PDF inline.
export function migrateProject(p) {
  const counters = [];
  (p.steps || []).forEach(st => (st.counters || []).forEach(c => {
    counters.push({ id: c.id || uid(), label: `${st.name} · ${c.label}`, value: c.value || 0 });
  }));
  const out = {
    id: p.id || uid(),
    name: p.name || p.title || 'Untitled',
    status: p.status || (p.guide ? 'knitting' : 'planning'),
    counters: p.counters || counters,
    createdAt: p.createdAt || new Date().toISOString(),
    ...p,
  };
  out.name = p.name || p.title || 'Untitled';
  delete out.title; delete out.steps; delete out.patternAnalysis;
  out.guide?.sections?.forEach(s => { s._loading = false; s._adjustLoading = false; });
  return out;
}

function normalise(s) {
  const st = { ...blank(), ...s };
  st.projects = (st.projects || []).map(migrateProject);
  st.wishlist = st.wishlist || [];
  st.stash = st.stash || [];
  st.chat = st.chat || [];
  st.tutorials = st.tutorials || [];
  st.people = st.people || [];
  return st;
}

export let state = (() => {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) return normalise(JSON.parse(raw));
    const old = localStorage.getItem(OLD_KEY);
    if (old) return normalise(JSON.parse(old));
  } catch { /* fall through */ }
  return blank();
})();

// Each synced item gets a `_t` stamp when its content changes, so sync can pick the newer side.
export const SYNC_COLS = ['projects', 'wishlist', 'stash', 'tutorials', 'people'];
export const cleanJson = x => JSON.stringify(x, (k, v) => (k.startsWith('_') || k === 'pdfData' ? undefined : v));
export function hashStr(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h.toString(36) + '.' + s.length;
}
let lastHashes = new Map();
function snapshotHashes() {
  lastHashes = new Map();
  SYNC_COLS.forEach(c => state[c].forEach(x => lastHashes.set(`${c}:${x.id}`, hashStr(cleanJson(x)))));
  lastHashes.set('chat', hashStr(cleanJson(state.chat)));
}
function stampChanges() {
  const t = Date.now();
  SYNC_COLS.forEach(c => state[c].forEach(x => {
    const k = `${c}:${x.id}`, hsh = hashStr(cleanJson(x));
    if (lastHashes.get(k) !== hsh) { x._t = t; lastHashes.set(k, hsh); }
  }));
  const ch = hashStr(cleanJson(state.chat));
  if (lastHashes.get('chat') !== ch) { state._chatT = t; lastHashes.set('chat', ch); }
}
snapshotHashes();

let onQuota = () => {};
export function setQuotaHandler(fn) { onQuota = fn; }
let onSaved = () => {};
export function setSavedHandler(fn) { onSaved = fn; }

function write() {
  try { localStorage.setItem(KEY, JSON.stringify(state, (k, v) => (k === 'pdfData' ? undefined : v))); }
  catch (e) { if (e.name === 'QuotaExceededError') onQuota(); }
}

export function save() {
  state.updatedAt = Date.now();
  stampChanges();
  write();
  onSaved();
}

export function replaceState(next) { state = normalise(next); snapshotHashes(); save(); }

// Take merged data from sync without marking it as a local change.
export function adoptSynced(next) {
  SYNC_COLS.forEach(c => { state[c] = next[c].map(x => (x.guide ? migrateProject(x) : x)); });
  state.chat = next.chat; state._chatT = next._chatT;
  if (state.activeId && !state.projects.some(p => p.id === state.activeId)) state.activeId = null;
  snapshotHashes();
  write();
}

export const project = id => state.projects.find(p => p.id === id);

// ── IndexedDB blobs ─────────────────────────────────────────────────────────
let dbp = null;
function db() {
  if (!dbp) dbp = new Promise((res, rej) => {
    const r = indexedDB.open('knit-assistant', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('blobs');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}
function tx(mode, fn) {
  return db().then(d => new Promise((res, rej) => {
    const t = d.transaction('blobs', mode);
    const req = fn(t.objectStore('blobs'));
    t.oncomplete = () => res(req?.result);
    t.onerror = () => rej(t.error);
  }));
}
export const putBlob = (id, blob) => tx('readwrite', s => s.put(blob, id)).then(() => id);
export const getBlob = id => tx('readonly', s => s.get(id));
export const delBlob = id => tx('readwrite', s => s.delete(id)).catch(() => {});

const urls = new Map();
export async function blobUrl(id) {
  if (urls.has(id)) return urls.get(id);
  const b = await getBlob(id).catch(() => null);
  if (!b) return null;
  const u = URL.createObjectURL(b);
  urls.set(id, u);
  return u;
}

export function dataUrlToBlob(dataUrl) {
  const [head, b64] = dataUrl.split(',');
  const mime = head.match(/data:([^;]+)/)?.[1] || 'application/octet-stream';
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

const blobToDataUrl = b => new Promise((res, rej) => {
  const r = new FileReader(); r.onload = () => res(r.result); r.onerror = () => rej(r.error); r.readAsDataURL(b);
});

// Move any inline v1 PDFs into IndexedDB.
export async function migrateInlinePdfs() {
  let changed = false;
  for (const p of state.projects) {
    if (p.pdfData) {
      try { p.pdfId = await putBlob('pdf-' + p.id, dataUrlToBlob(p.pdfData)); } catch { /* keep text only */ }
      delete p.pdfData; changed = true;
    }
  }
  if (changed) save();
}

// Shrink a photo to phone size before storing it.
export async function storePhoto(file, max = 1400, id = 'img-' + uid()) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url; });
    const scale = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * scale); c.height = Math.round(img.naturalHeight * scale);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    const blob = await new Promise(res => c.toBlob(res, 'image/jpeg', 0.84));
    await putBlob(id, blob || file);
    return { id };
  } finally { URL.revokeObjectURL(url); }
}

// ── Backup ──────────────────────────────────────────────────────────────────
// Everything stored outside localStorage: photos, pattern PDFs and pattern page photos.
function imageIds(s) {
  const ids = new Set();
  s.projects.forEach(p => {
    photosOf(p).forEach(r => { if (r.id) ids.add(r.id); });
    if (p.pdfId) ids.add(p.pdfId);
    (p.patternPages || []).forEach(id => ids.add(id));
  });
  s.wishlist.forEach(w => photosOf(w).forEach(r => { if (r.id) ids.add(r.id); }));
  return [...ids];
}

export async function exportBackup() {
  const images = {};
  for (const id of imageIds(state)) {
    const b = await getBlob(id).catch(() => null);
    if (b) images[id] = await blobToDataUrl(b);
  }
  return { app: 'knit-assistant', version: 2, exportedAt: new Date().toISOString(), state, images };
}

// Accepts a v2 backup, a v1 export, or the raw /api/state JSON from the old server.
export async function parseBackup(text) {
  const obj = JSON.parse(text);
  let incoming, images = {};
  if (obj?.app === 'knit-assistant' && obj.state) { incoming = obj.state; images = obj.images || {}; }
  else if (Array.isArray(obj?.projects)) incoming = obj;
  else throw new Error('not a backup');
  for (const [id, dataUrl] of Object.entries(images)) {
    try { await putBlob(id, dataUrlToBlob(dataUrl)); } catch { /* skip broken image */ }
  }
  const s = normalise(incoming);
  for (const p of s.projects) {
    if (p.pdfData) {
      try { p.pdfId = await putBlob('pdf-' + p.id, dataUrlToBlob(p.pdfData)); } catch { /* text is enough */ }
      delete p.pdfData;
    }
  }
  return s;
}

export function mergeBackup(incoming, replace) {
  if (replace) { replaceState(incoming); return; }
  for (const k of SYNC_COLS) {
    const have = new Set(state[k].map(x => x.id));
    incoming[k].forEach(x => { if (!have.has(x.id)) state[k].push(x); });
  }
  if (!state.activeId) state.activeId = incoming.activeId || state.projects[0]?.id || null;
  save();
}
