// Sync through a private GitHub repository the knitter owns.
// knit-data.json holds projects, wishlist, stash and chat; files/ holds photos and PDFs.
import { state, SYNC_COLS, cleanJson, hashStr, adoptSynced, getBlob, putBlob, photosOf } from './store.js';

const CFG = 'ka-sync';
const BASE = 'ka-sync-base';
const DATA = 'knit-data.json';

export const syncCfg = () => { try { return JSON.parse(localStorage.getItem(CFG)); } catch { return null; } };
export function setSyncCfg(c) {
  if (c) localStorage.setItem(CFG, JSON.stringify(c));
  else { localStorage.removeItem(CFG); localStorage.removeItem(BASE); }
}

let status = { state: 'off', at: 0, error: '' };
let listeners = [];
export const syncStatus = () => status;
export function onSyncStatus(fn) { listeners.push(fn); }
function setStatus(s) { status = { ...status, ...s }; listeners.forEach(f => f(status)); }

let onRemote = () => {};
export function setRemoteHandler(fn) { onRemote = fn; }
let paused = false;
export function pauseSync(on) { paused = on; if (!on) scheduleSync(1000); }

async function gh(path, { method = 'GET', body, raw } = {}) {
  const c = syncCfg();
  return fetch(`https://api.github.com/repos/${c.repo}/${path}`, {
    method, cache: 'no-store',
    headers: {
      Authorization: `Bearer ${c.token}`,
      Accept: raw ? 'application/vnd.github.raw' : 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

function httpError(r) {
  if (r.status === 401) return new Error('GitHub rejected the token. Check it in Settings.');
  if (r.status === 403) return new Error('The token isn’t allowed to change this repository. Give it Contents: read and write.');
  if (r.status === 404) return new Error('Repository not found. Check the name, and that the token can see it.');
  return new Error(`GitHub error ${r.status}`);
}

const toB64 = bytes => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
const textToB64 = t => toB64(new TextEncoder().encode(t));
const b64ToText = b => new TextDecoder().decode(Uint8Array.from(atob(b.replace(/\s/g, '')), c => c.charCodeAt(0)));

// Check the repository is reachable and private before the first sync.
export async function testConnection(repo, token) {
  const r = await fetch(`https://api.github.com/repos/${repo}`, {
    cache: 'no-store', headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
  });
  if (!r.ok) throw httpError(r);
  const j = await r.json();
  if (!j.private) throw new Error('That repository is public. Make it private first, so your notes stay yours.');
  if (j.permissions && !j.permissions.push) throw new Error('The token can read but not write. Give it Contents: read and write.');
}

const serialise = s => JSON.stringify({
  version: 2, projects: s.projects, wishlist: s.wishlist, stash: s.stash, tutorials: s.tutorials || [], people: s.people || [], chat: s.chat, _chatT: s._chatT || 0,
}, (k, v) => (k === '_loading' || k === '_adjustLoading' || k === 'pdfData' ? undefined : v));

const loadBase = () => { try { return JSON.parse(localStorage.getItem(BASE)) || null; } catch { return null; } };
function saveBase(s) {
  const b = { chat: hashStr(cleanJson(s.chat)) };
  SYNC_COLS.forEach(c => { b[c] = {}; s[c].forEach(x => { b[c][x.id] = hashStr(cleanJson(x)); }); });
  localStorage.setItem(BASE, JSON.stringify(b));
}

// Three-way merge per item: whichever side changed since the last sync wins;
// if both changed, the newer edit wins. Deletions carry over the same way.
function merge(local, remote, base) {
  const out = {};
  for (const c of SYNC_COLS) {
    const B = base?.[c] || {};
    const R = new Map((remote[c] || []).map(x => [x.id, x]));
    const list = [];
    const seen = new Set();
    for (const l of local[c]) {
      seen.add(l.id);
      const r = R.get(l.id), b = B[l.id], lh = hashStr(cleanJson(l));
      if (!r) { if (!(b && lh === b)) list.push(l); continue; }
      const rh = hashStr(cleanJson(r));
      if (lh === rh || rh === b) list.push(l);
      else if (lh === b) list.push(r);
      else list.push((r._t || 0) > (l._t || 0) ? r : l);
    }
    for (const r of remote[c] || []) {
      if (seen.has(r.id)) continue;
      const b = B[r.id];
      if (!(b && hashStr(cleanJson(r)) === b)) list.push(r);
    }
    out[c] = list;
  }
  const lc = hashStr(cleanJson(local.chat)), rc = hashStr(cleanJson(remote.chat || []));
  const useRemoteChat = lc !== rc && (lc === base?.chat || (rc !== base?.chat && (remote._chatT || 0) > (local._chatT || 0)));
  out.chat = useRemoteChat ? remote.chat || [] : local.chat;
  out._chatT = useRemoteChat ? remote._chatT || 0 : local._chatT || 0;
  return out;
}

function blobIds(s) {
  const ids = new Set();
  s.projects.forEach(p => {
    photosOf(p).forEach(r => { if (r.id) ids.add(r.id); });
    if (p.pdfId) ids.add(p.pdfId);
    (p.patternPages || []).forEach(id => ids.add(id));
  });
  s.wishlist.forEach(w => photosOf(w).forEach(r => { if (r.id) ids.add(r.id); }));
  return [...ids];
}

async function syncBlobs() {
  const r = await gh('contents/files');
  const remote = new Set(r.ok ? (await r.json()).map(f => f.name) : []);
  if (!r.ok && r.status !== 404) throw httpError(r);
  for (const id of blobIds(state)) {
    const local = await getBlob(id).catch(() => null);
    if (local && !remote.has(id)) {
      const up = await gh(`contents/files/${encodeURIComponent(id)}`, {
        method: 'PUT', body: { message: `Add ${id}`, content: toB64(new Uint8Array(await local.arrayBuffer())) },
      });
      if (!up.ok && up.status !== 422) throw httpError(up);
    } else if (!local && remote.has(id)) {
      const down = await gh(`contents/files/${encodeURIComponent(id)}`, { raw: true });
      if (down.ok) {
        const type = id.startsWith('pdf-') ? 'application/pdf' : 'image/jpeg';
        await putBlob(id, new Blob([await down.arrayBuffer()], { type }));
        onRemote(true);
      }
    }
  }
}

let running = false, again = false, timer = null;
export function scheduleSync(delay = 6000) {
  if (!syncCfg()) return;
  clearTimeout(timer);
  timer = setTimeout(syncNow, delay);
}

export async function syncNow() {
  if (!syncCfg() || paused) return;
  if (running) { again = true; return; }
  running = true; setStatus({ state: 'syncing' });
  try {
    const meta = await gh(`contents/${DATA}`);
    let remote = null, sha;
    if (meta.ok) {
      const j = await meta.json();
      sha = j.sha;
      remote = j.content ? JSON.parse(b64ToText(j.content)) : await (await gh(`contents/${DATA}`, { raw: true })).json();
    } else if (meta.status !== 404) throw httpError(meta);

    const stamp = state.updatedAt;
    const before = serialise(state);
    const merged = remote ? merge(state, remote, loadBase()) : { projects: state.projects, wishlist: state.wishlist, stash: state.stash, tutorials: state.tutorials, people: state.people, chat: state.chat, _chatT: state._chatT || 0 };
    const out = serialise(merged);
    const localChanged = out !== before;
    if (!remote || out !== serialise(remote)) {
      const put = await gh(`contents/${DATA}`, { method: 'PUT', body: { message: 'Sync', content: textToB64(out), ...(sha ? { sha } : {}) } });
      if (put.status === 409 || put.status === 422) { again = true; return; }
      if (!put.ok) throw httpError(put);
    }
    // Something was edited while we were talking to GitHub: merge again rather than overwrite it.
    if (state.updatedAt !== stamp) { again = true; return; }
    if (localChanged) adoptSynced(merged);
    saveBase(merged);
    if (localChanged) onRemote(false);
    await syncBlobs();
    setStatus({ state: 'ok', at: Date.now(), error: '' });
  } catch (e) {
    setStatus({ state: 'error', error: e.message || 'Sync failed' });
  } finally {
    running = false;
    if (again) { again = false; scheduleSync(800); }
  }
}
