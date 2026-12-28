import {
  state, save, uid, STATUSES, project, putBlob, getBlob, delBlob, blobUrl, storePhoto,
  migrateInlinePdfs, exportBackup, parseBackup, mergeBackup, setQuotaHandler, setSavedHandler, photosOf,
} from './store.js';
import * as AI from './ai.js';
import { GLOSSARY } from './glossary.js';
import { syncCfg, setSyncCfg, syncNow, scheduleSync, syncStatus, onSyncStatus, setRemoteHandler, pauseSync, testConnection } from './sync.js';

// ── DOM helpers ─────────────────────────────────────────────────────────────
function h(tag, attrs, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'style') e.style.cssText = v;
    else if (k === 'svg') e.innerHTML = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k in e && typeof v !== 'string') e[k] = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat(Infinity)) {
    if (c == null || c === false || c === '') continue;
    e.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return e;
}

const ICONS = {
  plus: '<path d="M12 5v14M5 12h14"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  back: '<path d="M15 5l-7 7 7 7"/>',
  edit: '<path d="M4 20h4L19 9l-4-4L4 16z"/>',
  camera: '<path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/>',
  swap: '<path d="M7 4L3 8l4 4M3 8h14M17 20l4-4-4-4M21 16H7"/>',
  send: '<path d="M4 12l16-8-6 16-2-7z"/>',
  focus: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
  play: '<path d="M8 5.5v13l10.5-6.5z"/>',
  moon: '<path d="M20 14.5A8 8 0 0 1 9.5 4 8 8 0 1 0 20 14.5z"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
  gear: '<path d="M4 7h9M17 7h3M4 12h3M11 12h9M4 17h11M19 17h1"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="17" cy="17" r="2"/>',
};
const icon = name => {
  const t = document.createElement('template');
  t.innerHTML = `<svg class="ico" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`;
  return t.content.firstChild;
};
const iconBtn = (name, label, onclick, cls = '') => h('button', { class: `icon-btn ${cls}`, 'aria-label': label, title: label, onclick }, icon(name));
const gearBtn = () => iconBtn('gear', 'Settings', openSettings);
const chip = (label, on, onclick) => h('button', { class: `chip${on ? ' on' : ''}`, onclick }, label);
const safeUrl = u => (/^https?:\/\//i.test(u || '') ? u : '');
const safeColor = c => (/^#[0-9a-f]{3,8}$/i.test(c || '') ? c : '');
const eur = n => new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' }).format(n);
const statusLabel = s => (STATUSES.find(([k]) => k === s) || [s, s])[1];
const statusPill = s => h('span', { class: `pill s-${s}` }, statusLabel(s));
const now = () => new Date().toISOString();
const unitOne = l => ({ rows: 'row', rounds: 'round', stitches: 'stitch' }[l] || 'row');

const view = document.getElementById('view');
const top = document.getElementById('top');
const toastEl = document.getElementById('toast');
let toastTimer;
function toast(msg) {
  toastEl.textContent = msg; toastEl.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { toastEl.hidden = true; }, 3200);
}
setQuotaHandler(() => toast('Storage is full. Export a backup in Settings and remove old photos.'));

function setTop(...nodes) { top.replaceChildren(...nodes.flat().filter(Boolean)); }

function empty(title, text, ...actions) {
  return h('div', { class: 'empty' }, h('h2', {}, title), h('p', {}, text), ...actions);
}

// Two taps to delete, so a stray tap never loses anything.
function dangerBtn(label, onConfirm, cls = 'btn danger small') {
  const b = h('button', { class: cls }, label);
  let armed = false, t;
  b.addEventListener('click', () => {
    if (!armed) { armed = true; b.textContent = 'Tap again to confirm'; t = setTimeout(() => { armed = false; b.textContent = label; }, 4000); return; }
    clearTimeout(t); onConfirm();
  });
  return b;
}

// ── Pictures ────────────────────────────────────────────────────────────────
const POOL = ['#3d5fd0', '#8db3cf', '#d8a1b6', '#a9be93', '#e7a51e', '#c9b8a6', '#6c8f6b', '#cbb9c9', '#24405e', '#b5654a'];
function hash(s) { let x = 0; for (const c of String(s || '')) x = (x * 31 + c.charCodeAt(0)) | 0; return Math.abs(x); }

// A knitted-swatch drawing in the project's yarn colours, used when there is no photo.
function swatch(palette, seed, ratio = 1.25, cls = '') {
  let cols = (palette || []).map(c => safeColor(c.hex || c)).filter(Boolean);
  if (!cols.length) { const k = hash(seed); cols = [POOL[k % POOL.length], POOL[(k >> 3) % POOL.length]]; }
  const W = 120, H = Math.round(120 * ratio), stripe = 3 + (hash(seed) % 4);
  let rows = '';
  for (let r = 0, y = -4; y < H + 4; r++, y += 8) {
    const c = cols[Math.floor(r / stripe) % cols.length];
    for (let x = -2; x < W + 12; x += 12) rows += `<use href="#ka-v" x="${x}" y="${y}" fill="${c}"/>`;
  }
  return h('div', {
    class: `swatch ${cls}`, style: `aspect-ratio:1/${ratio}`, 'aria-hidden': 'true',
    svg: `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid slice"><defs><g id="ka-v"><ellipse cx="3.4" cy="5" rx="2.5" ry="5.2" transform="rotate(-32 3.4 5)"/><ellipse cx="8.6" cy="5" rx="2.5" ry="5.2" transform="rotate(32 8.6 5)"/></g></defs><rect width="${W}" height="${H}" fill="${cols[0]}"/><rect width="${W}" height="${H}" fill="#000" opacity=".35"/>${rows}</svg>`,
  });
}

function pic(ref, { palette, seed, ratio = 1.25, cls = '', alt = '' } = {}) {
  const fallback = () => swatch(palette, seed, ratio, cls);
  if (!ref?.url && !ref?.id) return fallback();
  const img = h('img', { class: cls, alt, loading: 'lazy', decoding: 'async' });
  img.addEventListener('error', () => img.replaceWith(fallback()), { once: true });
  if (ref.url) img.src = ref.url;
  else blobUrl(ref.id).then(u => { if (u) img.src = u; else img.replaceWith(fallback()); });
  return img;
}

function imageInUse(ref) {
  if (!ref?.id) return false;
  const has = x => photosOf(x).some(r => r.id === ref.id);
  return state.projects.some(has) || state.wishlist.some(has);
}
function dropImage(ref) { if (ref?.id && !imageInUse(ref)) delBlob(ref.id); }
function setPhotos(x, list, key) { x.photos = list; x[key] = list[0] || null; }
const photoCount = x => (photosOf(x).length > 1 ? h('span', { class: 'count-badge' }, `${photosOf(x).length} photos`) : null);

// Swipeable photos with dots; tapping one opens them full screen.
function gallery(refs, { palette, seed, title, ratio = 0.75 } = {}) {
  if (refs.length <= 1) return tapPics(refs, 0, { palette, seed, ratio, alt: title }, title);
  const track = h('div', { class: 'gallery' }, refs.map((r, i) => h('div', { class: 'slide' }, tapPics(refs, i, { alt: `${title} ${i + 1}` }, title))));
  const dots = h('div', { class: 'dots' }, refs.map((_, i) => h('i', { class: i ? '' : 'on' })));
  const go = d => {
    const i = Math.max(0, Math.min(refs.length - 1, Math.round(track.scrollLeft / track.clientWidth) + d));
    track.scrollTo({ left: i * track.clientWidth, behavior: 'smooth' });
  };
  track.addEventListener('scroll', () => {
    const i = Math.round(track.scrollLeft / Math.max(1, track.clientWidth));
    dots.querySelectorAll('i').forEach((d, j) => d.classList.toggle('on', j === i));
  }, { passive: true });
  return h('div', { class: 'gallery-wrap' }, track, dots,
    h('button', { class: 'gal-btn prev', 'aria-label': 'Previous photo', onclick: () => go(-1) }, '‹'),
    h('button', { class: 'gal-btn next', 'aria-label': 'Next photo', onclick: () => go(1) }, '›'));
}

// ── Sheet (bottom drawer) ───────────────────────────────────────────────────
const sheetEl = document.getElementById('sheet');
let sheetClose = null, sheetLocked = false, pendingRender = false;
function openSheet(title, ...body) {
  sheetLocked = false;
  sheetEl.classList.remove('full');
  const inner = h('div', { class: 'sheet-in' },
    h('div', { class: 'sheet-head' }, h('h2', {}, title), iconBtn('x', 'Close', closeSheet)), ...body);
  sheetEl.replaceChildren(inner);
  if (!sheetEl.open) sheetEl.showModal();
  inner.scrollTop = 0;
}
function lockSheet(on) {
  sheetLocked = on;
  const x = sheetEl.querySelector('.sheet-head .icon-btn');
  if (x) x.hidden = on;
}
function closeSheet() { if (sheetEl.open) sheetEl.close(); }
sheetEl.addEventListener('cancel', e => { if (sheetLocked) e.preventDefault(); });
sheetEl.addEventListener('click', e => { if (e.target === sheetEl && !sheetLocked) closeSheet(); });
sheetEl.addEventListener('close', () => {
  const f = sheetClose; sheetClose = null; f?.();
  if (pendingRender && !sheetEl.open) { pendingRender = false; render(); }
});

function choose(title, text, options) {
  return new Promise(res => {
    let picked = null;
    openSheet(title, text ? h('p', { style: 'margin:0' }, text) : null,
      h('div', { class: 'choices' }, options.map(o => h('button', {
        class: `btn ${o.cls || ''}`, onclick: () => { picked = o.value; closeSheet(); },
      }, o.label))));
    sheetClose = () => res(picked);
  });
}

function field(label, input) { return h('label', { class: 'field' }, label, input); }

// ── Routing ─────────────────────────────────────────────────────────────────
const lsGet = k => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } };
const ui = {
  tab: lsGet('ka-tab') || 'projects', projectId: null, seg: 'projects', pfilter: 'all', wfilter: 'all',
  q: '', askProject: undefined, askSection: null, draft: '', focus: lsGet('ka-focus') === '1',
};
let lastKey = '';

function go(tab) { tickTime(false); ui.tab = tab; ui.projectId = null; lsSet('ka-tab', tab); render(); }
function openProject(id) { tickTime(false); ui.tab = 'projects'; ui.projectId = id; lsSet('ka-tab', 'projects'); render(); }
function knit(p, sectionId) {
  state.activeId = p.id;
  if (sectionId && p.guide) p.guide.currentId = sectionId;
  save(); go('knitting');
}

document.querySelectorAll('#tabs button').forEach(b => b.addEventListener('click', () => go(b.dataset.tab)));

function render() {
  const key = ui.tab + '|' + (ui.projectId || '');
  const keep = key === lastKey ? view.scrollTop : 0;
  document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === ui.tab));
  document.body.dataset.tab = ui.tab;
  document.body.classList.toggle('focus', ui.tab === 'knitting' && ui.focus && !!project(state.activeId));
  knitControls = null;
  if (ui.tab !== 'knitting' && voice.on) stopVoice();
  const node = { wishlist: viewWishlist, projects: viewProjects, knitting: viewKnitting, glossary: viewGlossary, ask: viewAsk }[ui.tab]?.() || viewProjects();
  view.replaceChildren(node);
  view.scrollTop = keep;
  lastKey = key;
  wakeLock(ui.tab === 'knitting');
}

// ── Wishlist ────────────────────────────────────────────────────────────────
const KINDS = ['Sweater', 'Cardigan', 'Top', 'Vest', 'Accessory', 'Bag', 'Socks & slippers', 'Home', 'Other'];

function viewWishlist() {
  setTop(h('h1', {}, 'Wishlist'), iconBtn('plus', 'Save a pattern', () => wishForm(), 'primary'), gearBtn());
  const items = [...state.wishlist].sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  if (!items.length) return empty('Nothing saved yet', 'Save patterns you’d love to knit one day: paste the link and add a photo.',
    h('button', { class: 'btn primary', onclick: () => wishForm() }, 'Save a pattern'));
  const kinds = KINDS.filter(k => items.some(w => w.kind === k));
  if (ui.wfilter !== 'all' && !kinds.includes(ui.wfilter)) ui.wfilter = 'all';
  const list = items.filter(w => ui.wfilter === 'all' || w.kind === ui.wfilter);
  return h('div', { class: 'wrap' },
    kinds.length ? h('div', { class: 'chips' },
      chip(`All ${items.length}`, ui.wfilter === 'all', () => { ui.wfilter = 'all'; render(); }),
      kinds.map(k => chip(k, ui.wfilter === k, () => { ui.wfilter = k; render(); }))) : null,
    h('div', { class: 'board' }, list.map(w => h('button', { class: 'pin', onclick: () => wishDetail(w.id) },
      pic(photosOf(w)[0], { palette: w.palette, seed: w.title, alt: w.title }),
      h('div', { class: 'pb' }, photoCount(w),
        w.projectId && project(w.projectId) ? h('span', { class: 'tag', style: 'align-self:flex-start' }, 'In projects') : null,
        h('b', {}, w.title), w.designer ? h('small', {}, w.designer) : null)))));
}

function wishDetail(id) {
  const w = state.wishlist.find(x => x.id === id);
  if (!w) return;
  const linked = w.projectId && project(w.projectId);
  openSheet(w.title,
    photosOf(w).length ? gallery(photosOf(w), { palette: w.palette, seed: w.title, title: w.title }) : null,
    w.designer || w.kind ? h('div', { class: 'meta' }, w.designer, w.kind ? h('span', { class: 'tag' }, w.kind) : null) : null,
    w.note ? h('p', { style: 'margin:0;white-space:pre-wrap' }, w.note) : null,
    h('div', { class: 'row-btns' },
      safeUrl(w.url) ? h('a', { class: 'btn', href: w.url, target: '_blank', rel: 'noopener' }, 'Open pattern page') : null,
      linked
        ? h('button', { class: 'btn primary', onclick: () => { closeSheet(); openProject(w.projectId); } }, 'Open project')
        : h('button', { class: 'btn primary', onclick: () => startProject(w) }, 'Start as project')),
    h('div', { class: 'row-btns' },
      h('button', { class: 'btn small', onclick: () => wishForm(w) }, 'Edit'),
      h('button', { class: 'btn small', onclick: () => photosSheet(w, 'image', w.title, () => wishDetail(w.id)) }, 'Photos'),
      dangerBtn('Remove from wishlist', () => {
        state.wishlist = state.wishlist.filter(x => x.id !== w.id);
        photosOf(w).forEach(dropImage); save(); closeSheet(); render();
      })));
}

function startProject(w) {
  const p = {
    id: uid(), name: w.title, designer: w.designer || '', url: w.url || '', notes: w.note || '',
    photos: photosOf(w).slice(), cover: photosOf(w)[0] || null, palette: w.palette || [], kind: w.kind || '', status: 'idea',
    counters: [], shopping: [], createdAt: now(), updatedAt: now(),
  };
  state.projects.unshift(p);
  w.projectId = p.id;
  save(); closeSheet(); openProject(p.id);
}

async function fetchWithin(url, ms, opts = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try { return await fetch(url, { ...opts, signal: ctrl.signal }); } finally { clearTimeout(t); }
}
function splitTitle(title, designer) {
  const m = title.match(/^(.*?) pattern by (.+?)(?:\s+[-–|].*)?$/i);
  return m ? { title: m[1].trim(), designer: (designer || m[2]).trim() } : { title: title.trim(), designer: (designer || '').trim() };
}

// Two free page-reading services; pattern sites often block one of them.
async function linkPreview(url) {
  let found = { title: '', designer: '', image: null };
  try {
    const j = await (await fetchWithin('https://api.microlink.io/?url=' + encodeURIComponent(url), 15000)).json();
    if (j.status === 'success') found = { ...splitTitle(j.data.title || '', j.data.author), image: safeUrl(j.data.image?.url) || null };
  } catch { /* try the next service */ }
  if (found.image && found.title) return found;
  try {
    const text = await (await fetchWithin('https://r.jina.ai/' + url, 20000, { headers: { 'X-Return-Format': 'markdown' } })).text();
    const title = text.match(/^Title:\s*(.+)$/m)?.[1] || '';
    const imgs = [...text.matchAll(/!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/g)].map(m => m[1])
      .filter(u => /\.(jpe?g|png|webp)(\?|$)/i.test(u) && !/avatar|logo|icon|sprite|badge/i.test(u));
    const image = imgs.find(u => /ravelrycache|uploads|photos/i.test(u)) || imgs[0] || null;
    const t = splitTitle(title, '');
    found = { title: found.title || t.title, designer: found.designer || t.designer, image: found.image || safeUrl(image) || null };
  } catch { /* nothing more to try */ }
  if (!found.title && !found.image) throw new Error('no preview');
  return found;
}

// Keep a copy of a web picture on the device when the site allows it, so it survives offline and syncs.
async function keepImage(url) {
  try {
    const r = await fetchWithin(url, 15000);
    const b = await r.blob();
    if (!r.ok || !b.type.startsWith('image/')) throw new Error('not an image');
    return await storePhoto(new File([b], 'web', { type: b.type }));
  } catch { return { url }; }
}

function showPhotos(refs, start, title) {
  const track = h('div', { class: 'gallery full-gallery' }, refs.map(r => h('div', { class: 'slide' }, pic(r, { alt: title || '' }))));
  openSheet(title || 'Photos', track, refs.length > 1 ? h('p', { class: 'hint small muted', style: 'margin:0;text-align:center' }, 'Swipe to see the other photos') : null);
  sheetEl.classList.add('full');
  requestAnimationFrame(() => { track.scrollLeft = start * track.clientWidth; });
}
// A picture that opens the whole set full size when tapped.
function tapPics(refs, i, opts, title) {
  const el = pic(refs[i], opts);
  if (el.tagName === 'IMG') { el.style.cursor = 'zoom-in'; el.addEventListener('click', () => showPhotos(refs, i, title)); }
  return el;
}

// Safari often copies a web picture as its address rather than the picture itself,
// so every route here accepts either and loads the picture from the address.
function photoPicker(initial, onPick, { multiple = false } = {}) {
  const prevWrap = h('div', { class: multiple ? 'mini-prevs' : '' }, initial ? pic(initial, { cls: 'preview' }) : null);
  const put = el => (multiple ? prevWrap.append(el) : prevWrap.replaceChildren(el));
  const show = f => { onPick(f); put(h('img', { class: multiple ? 'mini-prev' : 'preview', src: URL.createObjectURL(f), alt: '' })); };
  const fromUrl = async url => {
    try {
      const r = await fetchWithin(url, 15000);
      const b = await r.blob();
      if (r.ok && b.type.startsWith('image/')) { show(new File([b], 'pasted', { type: b.type })); return; }
    } catch { /* the site doesn't allow downloading; show it from the web instead */ }
    onPick({ url });
    put(pic({ url }, { cls: multiple ? 'mini-prev' : 'preview' }));
  };
  const urlIn = t => (t || '').split(/\s+/).find(x => safeUrl(x));
  const notPicture = () => toast('That wasn’t a picture. In Safari, press and hold the picture, tap Copy, then try again.');

  const input = h('input', { type: 'file', accept: 'image/*', multiple });
  input.addEventListener('change', () => { [...input.files].slice(0, multiple ? 20 : 1).forEach(show); input.value = ''; });
  const upload = h('label', { class: 'upload' }, icon('camera'), multiple ? 'Add photos or screenshots' : initial ? 'Change photo' : 'Choose a photo or screenshot', input);
  upload.addEventListener('dragover', e => e.preventDefault());
  upload.addEventListener('drop', e => {
    e.preventDefault();
    const files = [...(e.dataTransfer?.files || [])].filter(x => x.type.startsWith('image/'));
    const u = urlIn(e.dataTransfer?.getData('text/uri-list')) || urlIn(e.dataTransfer?.getData('text/plain'));
    if (files.length) files.slice(0, multiple ? 20 : 1).forEach(show); else if (u) fromUrl(u);
  });

  const placeholder = 'Or press and hold here, then tap Paste';
  const box = h('div', { class: 'pastebox', contenteditable: 'true', inputmode: 'none', role: 'textbox', 'aria-label': 'Paste a picture here' }, placeholder);
  box.addEventListener('paste', e => {
    e.preventDefault();
    const cd = e.clipboardData;
    const f = [...(cd?.files || [])].find(x => x.type.startsWith('image/'))
      || [...(cd?.items || [])].find(i => i.kind === 'file' && i.type.startsWith('image/'))?.getAsFile();
    if (f) { show(f); return; }
    const src = (cd?.getData('text/html') || '').match(/<img[^>]+src=["']([^"']+)["']/i)?.[1];
    const u = safeUrl(src) || urlIn(cd?.getData('text/uri-list')) || urlIn(cd?.getData('text/plain'));
    if (u) fromUrl(u); else notPicture();
  });
  box.addEventListener('input', () => { box.textContent = placeholder; });

  const paste = navigator.clipboard?.read ? h('button', { class: 'btn small', type: 'button', onclick: async () => {
    try {
      for (const item of await navigator.clipboard.read()) {
        const type = item.types.find(t => t.startsWith('image/'));
        if (type) { show(new File([await item.getType(type)], 'pasted', { type })); return; }
        for (const t of ['text/uri-list', 'text/plain', 'text/html']) {
          if (!item.types.includes(t)) continue;
          const text = await (await item.getType(t)).text();
          const u = t === 'text/html' ? safeUrl(text.match(/<img[^>]+src=["']([^"']+)["']/i)?.[1]) : urlIn(text);
          if (u) { fromUrl(u); return; }
        }
      }
      notPicture();
    } catch { toast('Couldn’t paste with the button. Try pressing and holding the box below instead.'); }
  } }, 'Paste a copied picture') : null;
  return { el: h('div', { class: 'form' }, prevWrap, upload, paste, box,
    h('p', { class: 'hint small muted', style: 'margin:0' }, 'You can also drag a picture here from Safari next to the app.')), prevWrap, show };
}

// A picked picture is a file, or a web address when the site won't let us download it.
const storePicked = x => (x instanceof Blob ? storePhoto(x) : keepImage(x.url));

// Add, remove and reorder photos; the first one is the cover.
function photosSheet(x, key, title, after) {
  const list = photosOf(x).slice();
  const added = [];
  let saved = false;
  const grid = h('div', { class: 'thumbs' });
  const paint = () => grid.replaceChildren(...list.map((r, i) => h('div', { class: 'thumb' },
    pic(r, { cls: 'thumb-img', ratio: 1, palette: x.palette, seed: title }),
    i === 0 ? h('span', { class: 'tag', style: 'align-self:center' }, 'Cover')
      : h('button', { class: 'btn small', onclick: () => { list.unshift(...list.splice(i, 1)); paint(); } }, 'Make cover'),
    h('button', { class: 'btn small danger', onclick: () => { list.splice(i, 1); paint(); } }, 'Remove'))),
    list.length ? null : h('p', { class: 'hint muted', style: 'margin:0' }, 'No photos yet.'));
  const picker = photoPicker(null, async f => {
    try { const ref = await storePicked(f); added.push(ref); list.push(ref); paint(); }
    catch { toast('Couldn’t save that photo. Try a smaller one.'); }
  }, { multiple: true });
  picker.prevWrap.hidden = true;
  openSheet(`Photos: ${title}`, grid, picker.el, h('button', { class: 'btn primary wide', onclick: () => {
    const gone = photosOf(x).filter(r => !list.includes(r));
    setPhotos(x, list, key); x.updatedAt = now(); saved = true; save();
    gone.forEach(dropImage);
    closeSheet(); render(); after?.();
  } }, 'Save'));
  sheetClose = () => { if (!saved) added.forEach(dropImage); };
  paint();
}

function wishForm(w) {
  const picked = [];
  let fetchedUrl = null;
  const url = h('input', { type: 'url', inputmode: 'url', placeholder: 'https://www.ravelry.com/patterns/library/…', value: w?.url || '' });
  const title = h('input', { placeholder: 'Norma Sweater', value: w?.title || '' });
  const designer = h('input', { placeholder: 'My Favourite Things', value: w?.designer || '' });
  const kind = h('select', {}, h('option', { value: '' }, 'Choose…'), KINDS.map(k => h('option', { value: k, selected: w?.kind === k }, k)));
  const note = h('textarea', { placeholder: 'What you like about it, yarn ideas, who it’s for' }, w?.note || '');
  const msg = h('p', { class: 'hint small muted', style: 'margin:0' });
  const photo = photoPicker(null, f => picked.push(f), { multiple: true });
  const have = photosOf(w).length;
  const fetchBtn = h('button', { class: 'btn small', type: 'button' }, 'Get details');
  fetchBtn.addEventListener('click', async () => {
    if (!safeUrl(url.value.trim())) { msg.textContent = 'Paste a link starting with https:// first.'; return; }
    fetchBtn.disabled = true; msg.textContent = 'Looking up the link…';
    try {
      const d = await linkPreview(url.value.trim());
      if (d.title && !title.value) title.value = d.title;
      if (d.designer && !designer.value) designer.value = d.designer;
      if (d.image && !have && !fetchedUrl) { fetchedUrl = d.image; photo.prevWrap.prepend(pic({ url: d.image }, { cls: 'mini-prev' })); }
      msg.textContent = d.image ? 'Found it. Check the details below.' : 'Found the name but no picture. Add a screenshot instead.';
    } catch { msg.textContent = 'That site didn’t share its details. Fill them in and add a screenshot.'; }
    fetchBtn.disabled = false;
  });
  const saveBtn = h('button', { class: 'btn primary wide' }, w ? 'Save changes' : 'Save to wishlist');
  saveBtn.addEventListener('click', async () => {
    if (!title.value.trim()) { title.focus(); msg.textContent = 'Give it a name first.'; return; }
    if (url.value.trim() && !safeUrl(url.value.trim())) { msg.textContent = 'The link should start with https://'; return; }
    saveBtn.disabled = true;
    try {
      const photos = photosOf(w).slice();
      if (fetchedUrl) photos.unshift(await keepImage(fetchedUrl));
      for (const f of picked) photos.push(await storePicked(f));
      const data = { title: title.value.trim(), url: url.value.trim(), designer: designer.value.trim(), kind: kind.value, note: note.value.trim(), photos, image: photos[0] || null };
      if (w) Object.assign(w, data);
      else state.wishlist.unshift({ id: uid(), createdAt: now(), palette: [], ...data });
      save(); closeSheet(); render();
    } catch { msg.textContent = 'Couldn’t save that photo. Try a smaller one.'; saveBtn.disabled = false; }
  });
  openSheet(w ? 'Edit pattern' : 'Save a pattern',
    h('div', { class: 'form' },
      h('div', { class: 'field-row' }, field('Link', url), fetchBtn), msg,
      field('Name', title), field('Designer', designer), field('Type', kind), field('Notes', note),
      have ? h('p', { class: 'hint small muted', style: 'margin:0' }, `It has ${have} ${have === 1 ? 'photo' : 'photos'}. Add more here, or tap Photos on the pattern to remove or reorder them.`) : null,
      photo.el, saveBtn));
}

// ── Projects ────────────────────────────────────────────────────────────────
const ORDER = { knitting: 0, buying: 1, planning: 2, idea: 3, done: 4 };
const guideDone = p => (p.guide?.sections || []).filter(s => s.isComplete).length;

function viewProjects() {
  const open = ui.projectId && project(ui.projectId);
  if (open) return viewProject(open);
  ui.projectId = null;
  const stash = ui.seg === 'stash';
  setTop(h('h1', {}, 'Projects'), iconBtn('plus', stash ? 'Add yarn' : 'New project', () => (stash ? stashForm() : projectForm()), 'primary'), gearBtn());
  const seg = h('div', { class: 'seg' },
    h('button', { class: stash ? '' : 'on', onclick: () => { ui.seg = 'projects'; render(); } }, 'Projects'),
    h('button', { class: stash ? 'on' : '', onclick: () => { ui.seg = 'stash'; render(); } }, 'Stash'));
  if (stash) return h('div', { class: 'wrap' }, seg, viewStash());
  if (!state.projects.length) return h('div', { class: 'wrap' }, seg, empty('No projects yet',
    'Start one here, from a pattern on your wishlist, or restore a backup in Settings.',
    h('button', { class: 'btn primary', onclick: () => projectForm() }, 'New project'),
    h('button', { class: 'btn ghost', onclick: openSettings }, 'Restore a backup')));
  const counts = {};
  state.projects.forEach(p => { counts[p.status] = (counts[p.status] || 0) + 1; });
  if (ui.pfilter !== 'all' && !counts[ui.pfilter]) ui.pfilter = 'all';
  const list = state.projects.filter(p => ui.pfilter === 'all' || p.status === ui.pfilter)
    .sort((a, b) => (ORDER[a.status] ?? 9) - (ORDER[b.status] ?? 9) || String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  return h('div', { class: 'wrap' }, seg,
    h('div', { class: 'chips' },
      chip(`All ${state.projects.length}`, ui.pfilter === 'all', () => { ui.pfilter = 'all'; render(); }),
      STATUSES.filter(([k]) => counts[k]).map(([k, l]) => chip(`${l} ${counts[k]}`, ui.pfilter === k, () => { ui.pfilter = k; render(); }))),
    h('div', { class: 'board' }, list.map(p => {
      const total = p.guide?.sections?.length || 0;
      return h('button', { class: 'pcard', onclick: () => openProject(p.id) },
        pic(photosOf(p)[0], { palette: p.palette, seed: p.name, cls: 'cover', alt: p.name }),
        h('div', { class: 'pb' }, photoCount(p), h('b', {}, p.name), h('div', {}, statusPill(p.status)),
          total ? h('div', { class: 'bar' }, h('i', { class: guideDone(p) === total ? 'done' : '', style: `width:${Math.round(guideDone(p) / total * 100)}%` })) : null));
    })));
}

function viewProject(p) {
  setTop(h('button', { class: 'back', onclick: () => { ui.projectId = null; render(); } }, icon('back'), 'Projects'),
    iconBtn('edit', 'Edit details', () => projectForm(p)));
  const g = p.guide;
  const sec = g ? currentSection(p) : null;

  const status = h('select', { class: `status s-${p.status}`, 'aria-label': 'Status' },
    STATUSES.map(([k, l]) => h('option', { value: k, selected: p.status === k }, l)));
  status.addEventListener('change', () => { p.status = status.value; p.updatedAt = now(); save(); render(); });

  const palette = (p.palette || []).filter(c => safeColor(c.hex));
  const cta = g
    ? h('button', { class: 'btn primary wide', onclick: () => knit(p) }, sec?.isComplete ? 'Open in Knitting' : `Continue knitting · ${sec?.title || ''}`)
    : (p.status === 'knitting' || p.counters?.length)
      ? h('button', { class: 'btn primary wide', onclick: () => knit(p) }, 'Open row counter') : null;

  return h('div', { class: 'wrap' },
    h('div', { class: 'hero' }, gallery(photosOf(p), { palette: p.palette, seed: p.name, title: p.name }),
      iconBtn('camera', 'Photos', () => photosSheet(p, 'cover', p.name), 'photo-btn')),
    h('div', { class: 'title-row' }, h('h2', {}, p.name), status),
    (p.designer || safeUrl(p.url)) ? h('div', { class: 'meta' }, p.designer || null,
      safeUrl(p.url) ? h('a', { href: p.url, target: '_blank', rel: 'noopener' }, 'Pattern page') : null) : null,
    p.sizes ? h('div', { class: 'small' }, h('b', {}, 'Size: '), p.sizes) : null,
    p.timeSpent ? timeLine(p) : null,
    palette.length ? h('div', { class: 'meta small' }, palette.map(c => h('span', {},
      h('span', { class: 'dotc', style: `background:${c.hex}` }), c.name || ''))) : null,
    cta,
    patternCard(p),
    forCard(p),
    yarnCard(p),
    shoppingCard(p),
    notesCard(p),
    dangerBtn('Delete project', () => {
      state.projects = state.projects.filter(x => x.id !== p.id);
      state.wishlist.forEach(w => { if (w.projectId === p.id) delete w.projectId; });
      if (state.activeId === p.id) state.activeId = null;
      photosOf(p).forEach(dropImage); if (p.pdfId) delBlob(p.pdfId);
      save(); ui.projectId = null; render();
    }));
}

function patternCard(p) {
  const g = p.guide;
  if (!g) return h('div', { class: 'card' }, h('h3', {}, 'Pattern'),
    h('p', { class: 'hint' }, 'Add the pattern and it gets split into parts, each with its rows written out in plain English and a row counter.'),
    h('button', { class: 'btn primary', onclick: () => openWizard(p) }, 'Add pattern'));
  const cur = currentSection(p);
  const total = g.sections.length, done = guideDone(p);
  return h('div', { class: 'card' },
    h('div', { class: 'title-row' }, h('h3', {}, 'Pattern'), h('span', { class: 'pill' }, `${done} of ${total} parts done`)),
    h('p', { class: 'hint' }, [g.patternName, g.sizeChosen].filter(Boolean).join(' · ')),
    h('div', { class: 'secs' }, g.sections.map(s => {
      const t = s.progress?.target && s.progress.type !== 'none' ? s.progress.target : 0;
      const pct = s.isComplete ? 100 : t ? Math.round((s.currentProgress || 0) / t * 100) : 0;
      return h('button', { class: 'sec-row', onclick: () => knit(p, s.id) },
        h('span', { class: `dot ${s.isComplete ? 'done' : s === cur ? 'now' : ''}` }),
        h('span', {}, s.title),
        h('em', {}, s.isComplete ? 'done' : t ? `${s.currentProgress || 0} / ${t}` : ''),
        t || s.isComplete ? h('div', { class: 'bar' }, h('i', { class: s.isComplete ? 'done' : '', style: `width:${pct}%` })) : null);
    })),
    h('div', { class: 'row-btns' },
      h('button', { class: 'btn small', onclick: () => overview(p) }, 'Overview'),
      hasPattern(p) ? h('button', { class: 'btn small', onclick: () => viewPattern(p) }, 'View pattern') : null,
      designerVideos(p).length ? h('button', { class: 'btn small', onclick: () => designerVideoList(p) }, `Designer’s videos (${designerVideos(p).length})`) : null,
      h('button', { class: 'btn small', onclick: () => refixGuide(p) }, 'Refresh wording'),
      dangerBtn('Replace pattern', () => { p.guide = null; save(); render(); openWizard(p); }, 'btn small')));
}

function yarnBox(label, o, cls) {
  if (!o || !Object.keys(o).length) return null;
  const rows = [['Weight', o.weight], ['Fibre', o.fibre], ['Length', o.perBall], ['Gauge', o.gauge], ['Needles', o.needles],
    ['Amount', o.amount], ['Shop', o.shop], ['Price', o.pricePer != null ? `${eur(o.pricePer)} / ball` : o.price]].filter(([, v]) => v);
  return h('div', { class: `yarn ${cls || ''}` },
    h('span', { class: 'lab' }, label),
    h('span', { class: 'name' }, safeUrl(o.url) ? h('a', { href: o.url, target: '_blank', rel: 'noopener' }, o.yarn) : o.yarn),
    rows.length ? h('dl', { class: 'kv' }, rows.map(([k, v]) => [h('dt', {}, k), h('dd', {}, v)])) : null,
    o.rule ? h('div', { class: 'small' }, o.rule) : null,
    o.why ? h('div', { class: 'small' }, o.why) : null,
    o.alternatives?.length ? h('div', { class: 'small muted' }, 'Also possible: ',
      o.alternatives.map(a => [a.yarn, a.note ? ` (${a.note})` : '']).flatMap((x, i) => (i ? ['; ', x] : [x]))) : null);
}

function yarnCard(p) {
  if (!p.pattern?.yarn && !p.pick?.yarn) return null;
  return h('div', { class: 'card' }, h('h3', {}, 'Yarn'),
    h('div', { class: 'yarns' }, yarnBox('Pattern calls for', p.pattern), yarnBox('Your yarn', p.pick, 'pick')));
}

function shoppingCard(p) {
  const items = p.shopping || [];
  let left = 0, cost = 0, unpriced = false;
  items.forEach(r => {
    if (r.bought) return;
    const n = Number(r.buy) || 0;
    left += n;
    if (r.pricePer != null) cost += n * Number(r.pricePer); else if (n) unpriced = true;
  });
  return h('div', { class: 'card' },
    h('div', { class: 'title-row' }, h('h3', {}, 'Shopping list'),
      h('button', { class: 'btn ghost small', onclick: () => shopForm(p) }, 'Add item')),
    items.length ? h('div', { class: 'shop' }, items.map((r, i) => {
      const cb = h('input', { type: 'checkbox', checked: !!r.bought, 'aria-label': `Bought ${r.label}` });
      cb.addEventListener('change', () => { r.bought = cb.checked; p.updatedAt = now(); save(); render(); });
      return h('div', { class: `shop-row${r.bought ? ' got' : ''}` }, cb,
        h('button', { class: 'what', style: 'border:0;background:none;padding:0;text-align:left;font-weight:600', onclick: () => shopForm(p, i) },
          safeColor(r.hex) ? h('span', { class: 'dotc', style: `background:${r.hex}` }) : null, r.label),
        h('span', { class: 'n' }, Number(r.buy) > 0 ? `${r.buy}×` : '', r.pricePer != null ? ` ${eur(r.pricePer)}` : ''),
        r.use || r.have ? h('span', { class: 'use' }, [r.have ? `Have ${r.have}` : '', r.use].filter(Boolean).join(' · ')) : null);
    })) : h('p', { class: 'hint' }, 'Nothing to buy yet.'),
    items.length ? h('p', { class: 'hint' }, left
      ? `Still to buy: ${left} ${left === 1 ? 'item' : 'items'}${cost ? `, about ${eur(cost)}${unpriced ? ' plus unpriced items' : ''}` : ''}`
      : 'Everything’s bought.') : null);
}

function shopForm(p, i) {
  const r = i != null ? p.shopping[i] : null;
  const label = h('input', { placeholder: 'DROPS Kid-Silk 22 Aschgrau', value: r?.label || '' });
  const buy = h('input', { type: 'number', inputmode: 'numeric', min: '0', value: r?.buy ?? '' });
  const price = h('input', { type: 'number', inputmode: 'decimal', min: '0', step: '0.01', value: r?.pricePer ?? '' });
  const use = h('input', { placeholder: 'What it’s for', value: r?.use || '' });
  const color = h('input', { type: 'color', value: safeColor(r?.hex) || '#8db3cf', style: 'height:46px;padding:4px' });
  openSheet(r ? 'Edit item' : 'Add item', h('div', { class: 'form' },
    field('Item', label), h('div', { class: 'field-row' }, field('How many', buy), field('Price each (€)', price)),
    field('Note', use), field('Colour', color),
    h('button', { class: 'btn primary wide', onclick: () => {
      if (!label.value.trim()) { label.focus(); return; }
      const data = { label: label.value.trim(), buy: buy.value === '' ? '' : Number(buy.value), use: use.value.trim(), hex: color.value,
        pricePer: price.value === '' ? undefined : Number(price.value) };
      if (r) Object.assign(r, data); else (p.shopping ||= []).push({ ...data, bought: false });
      p.updatedAt = now(); save(); closeSheet(); render();
    } }, 'Save'),
    r ? dangerBtn('Remove item', () => { p.shopping.splice(i, 1); save(); closeSheet(); render(); }) : null));
}

function notesCard(p) {
  const ta = h('textarea', { class: 'notes', placeholder: 'Fit notes, changes you’re making, reminders…' }, p.notes || '');
  let t;
  ta.addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => { p.notes = ta.value; p.updatedAt = now(); save(); }, 500); });
  ta.addEventListener('blur', () => { clearTimeout(t); if (p.notes !== ta.value) { p.notes = ta.value; save(); } });
  return h('div', { class: 'card' }, h('h3', {}, 'Notes'), ta);
}

function projectForm(p) {
  const name = h('input', { placeholder: 'Klein Cardigan', value: p?.name || '' });
  const designer = h('input', { placeholder: 'Mochiknits', value: p?.designer || '' });
  const url = h('input', { type: 'url', inputmode: 'url', placeholder: 'https://…', value: p?.url || '' });
  const sizes = h('input', { placeholder: 'Size 4, 6 cm ease', value: p?.sizes || '' });
  const yarn = h('input', { placeholder: 'DROPS Brushed Alpaca Silk', value: p?.pick?.yarn || '' });
  const status = h('select', {}, STATUSES.map(([k, l]) => h('option', { value: k, selected: (p?.status || 'planning') === k }, l)));
  const picked = [];
  const photo = p ? null : photoPicker(null, f => picked.push(f), { multiple: true });
  const msg = h('p', { class: 'hint small muted', style: 'margin:0' });
  const saveBtn = h('button', { class: 'btn primary wide' }, p ? 'Save changes' : 'Create project');
  saveBtn.addEventListener('click', async () => {
    if (!name.value.trim()) { name.focus(); msg.textContent = 'Give it a name first.'; return; }
    if (url.value.trim() && !safeUrl(url.value.trim())) { msg.textContent = 'The link should start with https://'; return; }
    saveBtn.disabled = true;
    const data = { name: name.value.trim(), designer: designer.value.trim(), url: url.value.trim(), sizes: sizes.value.trim(), status: status.value, updatedAt: now() };
    if (p) {
      Object.assign(p, data);
      if (yarn.value.trim() || p.pick) p.pick = { ...(p.pick || {}), yarn: yarn.value.trim() };
      save(); closeSheet(); render(); return;
    }
    const np = { id: uid(), ...data, counters: [], shopping: [], palette: [], createdAt: now(), cover: null };
    if (yarn.value.trim()) np.pick = { yarn: yarn.value.trim() };
    try { const photos = []; for (const f of picked) photos.push(await storePicked(f)); setPhotos(np, photos, 'cover'); }
    catch { toast('A photo couldn’t be saved, but the project was.'); }
    state.projects.unshift(np); save(); closeSheet(); openProject(np.id);
  });
  openSheet(p ? 'Edit project' : 'New project', h('div', { class: 'form' },
    field('Name', name), field('Designer', designer), field('Pattern link', url), field('Size and fit', sizes),
    field('Yarn you’re using', yarn), field('Status', status), photo?.el, msg, saveBtn));
}

// ── Stash ───────────────────────────────────────────────────────────────────
function viewStash() {
  if (!state.stash.length) return empty('Your stash is empty', 'Add yarn and notions you already own, so new projects can use them first.',
    h('button', { class: 'btn primary', onclick: () => stashForm() }, 'Add yarn'));
  return h('div', { class: 'skeins' }, state.stash.map(s => h('button', { class: 'skein', onclick: () => stashForm(s) },
    h('span', { class: 'ball', style: `--c:${safeColor(s.hex) || 'var(--line)'}` }),
    h('div', {}, h('b', {}, s.yarn), s.colour ? h('span', { class: 'muted' }, ` · ${s.colour}`) : null,
      h('small', {}, [s.amount, s.note].filter(Boolean).join(' · '))))));
}

function stashForm(s) {
  const yarn = h('input', { placeholder: 'Hobbii Snowstorm', value: s?.yarn || '' });
  const colour = h('input', { placeholder: 'Dusty blue', value: s?.colour || '' });
  const hex = h('input', { type: 'color', value: safeColor(s?.hex) || '#8db3cf', style: 'height:46px;padding:4px' });
  const amount = h('input', { placeholder: '2.5 skeins (125 g)', value: s?.amount || '' });
  const note = h('input', { placeholder: 'Planned for…', value: s?.note || '' });
  openSheet(s ? 'Edit yarn' : 'Add yarn', h('div', { class: 'form' },
    field('Yarn', yarn), h('div', { class: 'field-row' }, field('Colour name', colour), field('Colour', hex)),
    field('How much', amount), field('Note', note),
    h('button', { class: 'btn primary wide', onclick: () => {
      if (!yarn.value.trim()) { yarn.focus(); return; }
      const data = { yarn: yarn.value.trim(), colour: colour.value.trim(), hex: hex.value, amount: amount.value.trim(), note: note.value.trim() };
      if (s) Object.assign(s, data); else state.stash.unshift({ id: uid(), ...data });
      save(); closeSheet(); render();
    } }, 'Save'),
    s ? dangerBtn('Remove from stash', () => { state.stash = state.stash.filter(x => x.id !== s.id); save(); closeSheet(); render(); }) : null));
}

// ── Knitting ────────────────────────────────────────────────────────────────
function currentSection(p) {
  const secs = p.guide?.sections || [];
  return secs.find(s => s.id === p.guide.currentId) || secs.find(s => !s.isComplete) || secs[secs.length - 1];
}

let wl = null;
async function wakeLock(on) {
  try {
    if (on && !wl && 'wakeLock' in navigator && document.visibilityState === 'visible') {
      wl = await navigator.wakeLock.request('screen');
      wl.addEventListener('release', () => { wl = null; });
    } else if (!on && wl) { await wl.release(); wl = null; }
  } catch { wl = null; }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') { wakeLock(ui.tab === 'knitting'); syncNow(); }
  else if (voice.on) stopVoice();
});

function pickProject() {
  const list = [...state.projects].sort((a, b) => (ORDER[a.status] ?? 9) - (ORDER[b.status] ?? 9));
  const rows = list.map(p => h('button', { class: 'skein', onclick: () => { state.activeId = p.id; save(); closeSheet(); render(); } },
    pic(photosOf(p)[0], { palette: p.palette, seed: p.name, cls: 'ball', ratio: 1 }),
    h('div', {}, h('b', {}, p.name), h('small', {}, statusLabel(p.status)))));
  return rows.length ? h('div', { class: 'skeins' }, rows) : empty('No projects yet', 'Create a project first, then come back here to count rows.',
    h('button', { class: 'btn primary', onclick: () => go('projects') }, 'Go to projects'));
}

function viewKnitting() {
  const p = project(state.activeId);
  if (!p) {
    setTop(h('h1', {}, 'Knitting'), gearBtn());
    return h('div', { class: 'wrap' }, h('p', { class: 'muted', style: 'margin:0' }, 'What are you knitting?'), pickProject());
  }
  setTop(h('h1', {}, h('span', { class: 'sub' }, 'Knitting'), p.name),
    themeBtn(),
    iconBtn('focus', 'Focus mode', () => setFocus(true)),
    iconBtn('swap', 'Switch project', () => openSheet('Switch project', pickProject())), gearBtn());
  const awake = h('div', {}, p.guide?.sections?.length ? null : timeLine(p), 'wakeLock' in navigator ? h('p', { class: 'awake' }, 'Your screen stays on while this page is open.') : null);
  return p.guide?.sections?.length ? guided(p, awake) : countersOnly(p, awake);
}

// One big counter. `c` adapts it to a section or a plain project counter.
function bigCounter({ label, get, set, target, onChange, onFull }) {
  const num = h('div', { class: 'num', 'aria-live': 'polite' });
  const fill = h('i');
  const paint = () => {
    num.replaceChildren(String(get()), target ? h('span', {}, ` / ${target}`) : '');
    fill.style.width = target ? `${Math.min(100, Math.round(get() / target * 100))}%` : '0';
  };
  const change = d => {
    const v = Math.max(0, Math.min(target || Infinity, get() + d));
    // Already at the last row: +1 means "I'm done", so offer to finish instead of doing nothing.
    if (v === get()) { if (d > 0 && target && v >= target) onFull?.(); return; }
    set(v); save(); paint();
    num.classList.remove('bump'); void num.offsetWidth; num.classList.add('bump');
    navigator.vibrate?.(8);
    onChange?.(v, d);
  };
  paint();
  const el = h('div', { class: 'counter' }, h('span', { class: 'lab' }, label), num,
    target ? h('div', { class: 'bar' }, fill) : null,
    h('div', { class: 'btns' },
      h('button', { 'aria-label': 'Undo one', onclick: e => { e.currentTarget.blur(); change(-1); } }, '−'),
      h('button', { class: 'plus', 'aria-label': 'Add one', onclick: e => { e.currentTarget.blur(); change(1); } }, '+ 1')));
  el.change = change;
  return el;
}

function miniCounter(c, list, owner) {
  const v = h('span', { class: 'mv' }, String(c.value || 0));
  const change = d => {
    c.value = Math.max(0, (c.value || 0) + d);
    v.textContent = String(c.value); save(); navigator.vibrate?.(6);
  };
  return h('div', { class: 'mini' },
    h('button', { class: 'ml', style: 'all:unset;cursor:pointer', onclick: () => counterForm(list, owner, c) },
      c.label, c.target ? h('small', {}, `of ${c.target}`) : h('small', {}, 'tap to edit')),
    h('button', { 'aria-label': `Less ${c.label}`, onclick: () => change(-1) }, '−'), v,
    h('button', { class: 'plus', 'aria-label': `More ${c.label}`, onclick: () => change(1) }, '+'));
}

function counterForm(list, owner, c) {
  const label = h('input', { placeholder: 'Pattern repeats', value: c?.label || '' });
  const target = h('input', { type: 'number', inputmode: 'numeric', min: '1', placeholder: 'Optional', value: c?.target || '' });
  const value = h('input', { type: 'number', inputmode: 'numeric', min: '0', value: c?.value ?? 0 });
  openSheet(c ? 'Edit counter' : 'Add a counter', h('div', { class: 'form' },
    h('p', { class: 'hint muted', style: 'margin:0' }, 'For repeats, decreases or anything else you need to count alongside the rows.'),
    field('Name', label), h('div', { class: 'field-row' }, field('Count', value), field('Goal', target)),
    h('button', { class: 'btn primary wide', onclick: () => {
      if (!label.value.trim()) { label.focus(); return; }
      const data = { label: label.value.trim(), target: Number(target.value) || undefined, value: Math.max(0, Number(value.value) || 0) };
      if (c) Object.assign(c, data); else list.push({ id: uid(), ...data });
      save(); closeSheet(); render();
    } }, 'Save'),
    c ? dangerBtn('Remove counter', () => { list.splice(list.indexOf(c), 1); save(); closeSheet(); render(); }) : null));
}

// ── Light and dark ──────────────────────────────────────────────────────────
const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');
const themeChoice = () => lsGet('ka-theme') || 'auto';
const isDark = () => (themeChoice() === 'auto' ? darkQuery.matches : themeChoice() === 'dark');
const THEME_BG = { yellow: '#fbf0c4' };
function applyTheme() {
  const t = themeChoice();
  if (t === 'auto') delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = t;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', isDark() ? '#11141f' : THEME_BG[t] || '#f4f6fc');
}
function setTheme(t) { lsSet('ka-theme', t); if (t === 'light' || t === 'yellow') lsSet('ka-light', t); applyTheme(); render(); }
darkQuery.addEventListener?.('change', applyTheme);
const themeBtn = () => iconBtn(isDark() ? 'sun' : 'moon', isDark() ? 'Switch to light' : 'Switch to dark', () => setTheme(isDark() ? lsGet('ka-light') || 'light' : 'dark'));

// Focus mode hides everything but the step and the counter; it stays on until switched off.
function setFocus(on) { ui.focus = on; lsSet('ka-focus', on ? '1' : '0'); render(); }
const focusBar = (sub, title, p) => h('div', { class: 'focus-bar' },
  h('div', {}, sub ? h('span', { class: 'part-of' }, sub) : null, h('h2', {}, title), p ? timeChip(p) : null),
  themeBtn(),
  h('button', { class: 'nav-btn', onclick: () => setFocus(false) }, 'Exit focus'));

function countersOnly(p, awake) {
  if (!p.counters?.length) { p.counters = [{ id: uid(), label: 'Rows', value: 0 }]; save(); }
  const [main, ...rest] = p.counters;
  const counter = bigCounter({ label: main.label, get: () => main.value || 0, set: v => { main.value = v; }, target: main.target });
  knitControls = { inc: () => counter.change(1), dec: () => counter.change(-1) };
  if (ui.focus) return h('div', { class: 'wrap focus-wrap' }, focusBar('', p.name, p), counter,
    rest.length ? h('div', { class: 'minis' }, rest.map(c => miniCounter(c, p.counters, p))) : null);
  return h('div', { class: 'wrap' },
    counter,
    h('div', { class: 'minis' }, rest.map(c => miniCounter(c, p.counters, p)),
      h('button', { class: 'btn ghost', onclick: () => counterForm(p.counters, p) }, '+ Add a counter')),
    handsFreeCard(),
    hasPattern(p) ? h('button', { class: 'btn', onclick: () => viewPattern(p) }, 'View pattern') : null,
    awake,
    h('div', { class: 'card' }, h('h3', {}, 'Step-by-step help'),
      h('p', { class: 'hint' }, 'Add the pattern and each part gets its rows written out, with a counter that knows when the part is finished.'),
      h('button', { class: 'btn primary', onclick: () => openWizard(p) }, 'Add pattern')),
    h('button', { class: 'btn ghost', onclick: () => openProject(p.id) }, 'Project details'));
}

// ── Your size in the numbers ────────────────────────────────────────────────
// Patterns write numbers for every size at once: "33 (33) 35 (35) 37 (37) 39 (41)" or
// "33 (35, 37, 39)". We find those runs and pick out the knitter's size by position.
const SIZE_RUN = /\d+(?:\.\d+)?(?:[\s(\[\]),/]+\d+(?:\.\d+)?)+[)\]]?/g;
const runNums = r => [...r.matchAll(/\d+(?:\.\d+)?/g)];
// A size run uses brackets ("33 (35) 37") or slashes between every number ("46/52/58/64").
const isSizeRun = r => {
  const nums = runNums(r);
  if (nums.length < 3) return false;
  if (/[(\[]/.test(r)) return true;
  return nums.slice(1).every((n, i) => /^\s*\/\s*$/.test(r.slice(nums[i].index + nums[i][0].length, n.index)));
};
// Letter sizes ("S / M / L / XL") as the pattern lists them, so a chosen "M" finds its position.
const SIZE_WORD = /\b(XXS|XS|S|M|L|XL|XXL|2XL|3XL|4XL|5XL)\b/;
function letterSizeIndex(p, chosen) {
  const want = String(chosen || '').toUpperCase().match(SIZE_WORD)?.[1];
  if (!want) return null;
  const text = `${p?.patternText || ''}`;
  const list = text.match(/\b(?:XXS|XS|S|M|L|XL|XXL|2XL|3XL|4XL|5XL)(?:\s*(?:\/|\(|\)|,)\s*(?:XXS|XS|S|M|L|XL|XXL|2XL|3XL|4XL|5XL)\)?){2,}/);
  if (!list) return null;
  const labels = list[0].toUpperCase().match(/XXS|XS|5XL|4XL|3XL|2XL|XXL|XL|S|M|L/g) || [];
  const i = labels.indexOf(want);
  return i >= 0 ? i : null;
}
const sizeCache = new Map();

// How many sizes the pattern has: the most common length of those runs.
function sizeCountOf(p) {
  const text = `${p?.patternText || ''} ${(p?.guide?.sections || []).flatMap(s => (s.instructions || []).map(i => i.original || '')).join(' ')}`;
  const hit = sizeCache.get(p?.id);
  if (hit?.len === text.length) return hit.count;
  const tally = {};
  for (const m of text.matchAll(SIZE_RUN)) if (isSizeRun(m[0])) { const n = runNums(m[0]).length; tally[n] = (tally[n] || 0) + 1; }
  const count = Number(Object.entries(tally).sort((a, b) => b[1] - a[1])[0]?.[0]) || 0;
  sizeCache.set(p?.id, { len: text.length, count });
  return count;
}

function sizeIndexOf(p) {
  const g = p?.guide;
  if (Number.isInteger(g?.sizeIndex)) return g.sizeIndex;
  const n = parseInt(String(g?.sizeChosen || '').match(/\d+/)?.[0], 10);
  const count = sizeCountOf(p);
  if (n >= 1 && n <= count) return n - 1;
  const li = letterSizeIndex(p, g?.sizeChosen);
  return li != null && li < count ? li : null;
}

// Text with the knitter's number highlighted in every size run, the others faded.
function sized(p, text) {
  if (!text) return text;
  const idx = sizeIndexOf(p), count = sizeCountOf(p);
  if (idx == null || !count) return text;
  const out = [];
  let last = 0;
  for (const m of String(text).matchAll(SIZE_RUN)) {
    const run = m[0], nums = runNums(run);
    if (!isSizeRun(run) || nums.length !== count) continue;
    out.push(text.slice(last, m.index));
    let pos = 0;
    const parts = [];
    nums.forEach((n, i) => {
      parts.push(run.slice(pos, n.index), h('span', { class: i === idx ? 'size-pick' : 'size-other' }, n[0]));
      pos = n.index + n[0].length;
    });
    parts.push(run.slice(pos));
    out.push(h('span', { class: 'size-run' }, parts));
    last = m.index + run.length;
  }
  out.push(text.slice(last));
  return out;
}

const ordinal = n => `${n}${['th', 'st', 'nd', 'rd'][(n % 100 > 10 && n % 100 < 14) ? 0 : Math.min(n % 10, 4) % 4] || 'th'}`;
function sizePicker(p) {
  const count = sizeCountOf(p), g = p.guide;
  const text = `${p.patternText || ''} ${g.sections.flatMap(s => (s.instructions || []).map(i => i.original || '')).join(' ')}`;
  const example = [...text.matchAll(SIZE_RUN)].map(m => m[0]).find(r => isSizeRun(r) && runNums(r).length === count);
  const nums = example ? runNums(example).map(n => n[0]) : [];
  const cur = sizeIndexOf(p);
  openSheet('Which size are you making?',
    h('p', { class: 'hint muted', style: 'margin:0' }, example
      ? `The pattern lists ${count} sizes in a row, like “${example.trim()}”. Pick the position of yours and it’s highlighted in every step.`
      : `The pattern lists ${count} sizes in a row. Pick the position of yours.`),
    h('div', { class: 'choices' }, Array.from({ length: count }, (_, i) => h('button', {
      class: `btn${i === cur ? ' primary' : ''}`, style: 'justify-content:space-between',
      onclick: () => { g.sizeIndex = i; p.updatedAt = now(); save(); closeSheet(); render(); toast('Size saved'); },
    }, g.sizeLabels?.[i] ? `Size ${g.sizeLabels[i]}` : `${ordinal(i + 1)} size`, nums[i] ? h('span', { class: 'muted' }, `e.g. ${nums[i]}`) : null))));
}
const sizeLabel = p => {
  const i = sizeIndexOf(p), g = p.guide;
  return i == null ? 'Choose your size' : `Size ${g?.sizeLabels?.[i] || i + 1} of ${sizeCountOf(p)}`;
};

function stepPosition(p, s, unit) {
  const n = (s.currentProgress || 0) + 1;
  const plan = repeatPlan(p, s);
  const total = partTarget(p, s);
  const pos = rowPosition(plan, n);
  const bits = [`${unitOne(unit)[0].toUpperCase()}${unitOne(unit).slice(1)} ${n}${total ? ` of ${total}` : ''} in this part`];
  if (plan && pos.label !== n) bits.push(`pattern ${unitOne(unit)} ${pos.label}`);
  if (plan && pos.repeat) bits.push(`repeat ${pos.repeat}${plan.times ? ` of ${plan.times}` : ''}`);
  return bits.join(' · ');
}

// ── Overview of every step ──────────────────────────────────────────────────
// Your place in the pattern is the first step not yet done. Ticking a step also ticks
// everything before it, so you can skip quickly through what you've already knitted.
const stepsOf = s => (s.instructions?.length ? s.instructions : [{ plain: s.description || s.title }]);
const targetOf = s => (s.progress?.type !== 'none' && Number(s.progress?.target) > 0 ? Number(s.progress.target) : 0);

function position(p) {
  const secs = p.guide.sections;
  const j = secs.findIndex(s => !s.isComplete);
  if (j === -1) return { j: secs.length, k: 0 };
  return { j, k: Math.min(secs[j].currentStep || 0, stepsOf(secs[j]).length - 1) };
}

function setPosition(p, j, k) {
  const g = p.guide, secs = g.sections;
  if (j < secs.length && k >= stepsOf(secs[j]).length) { j++; k = 0; }
  secs.forEach((s, i) => {
    const t = targetOf(s);
    if (i < j) { s.isComplete = true; s.currentStep = stepsOf(s).length - 1; if (t) s.currentProgress = t; }
    else if (i === j) {
      s.isComplete = false; s.currentStep = k;
      const m = (s.instructions?.[k]?.highlight || s.instructions?.[k]?.original || '').match(ROW_RE);
      if (m && (!t || Number(m[1]) - 1 <= t)) s.currentProgress = Number(m[1]) - 1;
    } else { s.isComplete = false; s.currentStep = 0; }
  });
  g.currentId = (secs[j] || secs[secs.length - 1]).id;
  p.updatedAt = now(); save();
}

function overview(p) {
  const secs = p.guide.sections;
  const opened = new Set();
  const list = h('div', { class: 'ov' });
  const paint = () => {
    const pos = position(p);
    list.replaceChildren();
    secs.forEach((s, j) => {
      const steps = stepsOf(s);
      const open = j === pos.j || opened.has(s.id);
      const doneCount = j < pos.j ? steps.length : j === pos.j ? pos.k : 0;
      list.append(h('button', { class: `ov-head ${j < pos.j ? 'done' : ''} ${j === pos.j ? 'now' : ''}`, 'aria-expanded': String(open),
        onclick: () => { if (opened.has(s.id)) opened.delete(s.id); else opened.add(s.id); paint(); } },
      h('span', { class: 'ov-dot' }), h('span', { class: 'ov-title' }, `${j + 1}. ${s.title}`, modsFor(p, s).length ? h('span', { class: 'mod-tag' }, 'Modified') : null), h('em', {}, `${doneCount}/${steps.length}`)));
      if (!open) return;
      steps.forEach((it, k) => {
        const done = j < pos.j || (j === pos.j && k < pos.k);
        const here = j === pos.j && k === pos.k;
        const cb = h('input', { type: 'checkbox', checked: done, 'aria-label': `Step ${k + 1} of ${s.title} done` });
        cb.addEventListener('change', () => { setPosition(p, j, done ? k : k + 1); paint(); });
        list.append(h('div', { class: `ov-step ${done ? 'done' : ''} ${here ? 'here' : ''}` }, cb,
          h('button', { class: 'ov-text', onclick: () => { p.guide.currentId = s.id; s.currentStep = k; save(); closeSheet(); knit(p); } },
            it.highlight ? h('code', {}, it.highlight) : null, h('span', {}, it.plain || it.original || ''),
            here ? h('span', { class: 'tag', style: 'align-self:flex-start' }, 'You’re here') : null)));
      });
    });
    if (pos.j >= secs.length) list.append(h('div', { class: 'note v-safe' }, h('p', {}, 'Every step is done.')));
    requestAnimationFrame(() => list.querySelector('.here')?.scrollIntoView({ block: 'center' }));
  };
  openSheet('Overview',
    h('p', { class: 'hint muted', style: 'margin:0' }, 'Tick a step to mark it and everything before it as done. Tap a step’s text to jump to it.'),
    list);
  sheetEl.classList.add('full');
  sheetClose = () => { if (ui.tab === 'knitting' || ui.projectId) render(); };
  paint();
}

const ROW_RE = /\b(?:rows?|rnds?|rounds?)\s*(\d+)(?:\s*(?:-|–|to|and)\s*(\d+))?/i;
// When the row being worked matches a "Row N" instruction, jump to it.
// ── Repeats ─────────────────────────────────────────────────────────────────
// Steps are the pattern's row instructions ("Row 3", "Row 4"); a line like "Repeat Rows 3–4
// 7 (8) 8 (9) … more times" says how often they're worked. From that we know how many rows
// the part has, which pattern row the knitter is on and which repeat it is.
const WORD_TIMES = { once: 1, twice: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
const rowLabelOf = it => Number((it?.highlight || it?.original || '').match(/^\s*(?:rows?|rnds?|rounds?)\s*(\d+)/i)?.[1]) || null;

// "77 (83) 87 (95) 101 (109) …" → "101 sts" for the knitter's size, or null if it can't tell.
function stsForSize(p, text) {
  if (!text) return null;
  const v = pickForSize(p, String(text).match(SIZE_RUN)?.[0] || String(text));
  return v ? `${v} sts` : null;
}
// The knitter's count big and bold, with every size's numbers (theirs highlighted) small underneath.
function countFor(p, text) {
  const mine = stsForSize(p, text);
  return mine && runNums(String(text)).length > 1
    ? [h('b', { class: 'my-count' }, mine), h('span', { class: 'all-sizes' }, ' · all sizes: ', sized(p, text))]
    : h('b', {}, sized(p, text));
}

function pickForSize(p, text) {
  const nums = runNums(text).map(n => Number(n[0]));
  if (nums.length === 1) return nums[0];
  const idx = sizeIndexOf(p);
  return idx != null && nums.length === sizeCountOf(p) ? nums[idx] : null;
}

function repeatPlan(p, s) {
  const list = s.instructions || [];
  const labels = list.map(rowLabelOf);
  const last = Math.max(0, ...labels.filter(Boolean));
  for (let k = 0; k < list.length; k++) {
    const m = (list[k].original || '').match(/(?:work|rep(?:eat)?)\s+(?:the\s+)?(?:rows?|rnds?|rounds?)\s*(\d+)\s*(?:-|–|to|and|&)\s*(\d+)(.*)/i);
    if (!m || Number(m[2]) < Number(m[1])) continue;
    const from = Number(m[1]), to = Number(m[2]), tail = m[3].toLowerCase();
    let times = null;
    const word = tail.match(/\b(once|twice|three|four|five|six|seven|eight|nine|ten)\b/);
    const num = tail.match(/((?:\d+(?:\.\d+)?[\s(\[\]),/]*)+?)\s*(more\s+)?times/);
    if (num) times = pickForSize(p, num[1]);
    else if (word && !/until/.test(tail.slice(0, word.index))) times = WORD_TIMES[word[1]];
    if (times != null && num?.[2]) times += 1; // "more times": the rows were already worked once
    const block = to - from + 1;
    const total = times != null && last >= to ? (from - 1) + block * times + (last - to) : null;
    // The repeated rows: the run of row instructions just before the repeat line.
    const idxs = [];
    for (let i = k - 1; i >= 0; i--) {
      const l = labels[i];
      if (l == null || l < from || l > to) { if (idxs.length) break; continue; }
      idxs.unshift(i);
      if (l === from) break;
    }
    // Edges that grow by one stitch every row (K2, P3, K4, P5…): the numbers in the
    // repeated rows are only right for the first repeat and need shifting after that.
    const edge = i => Number((list[i].original || '').match(/:\s*[kp](\d+)/i)?.[1]);
    const grow = idxs.length >= 2 && idxs.every((i, j) => j === 0 || edge(i) - edge(idxs[j - 1]) === labels[i] - labels[idxs[j - 1]] && edge(i) > 0);
    return { from, to, block, times, total, labels, at: k, idxs, grow, until: times == null && /until/.test(tail) };
  }
  return null;
}

// Where the knitter is for a given row of the part (1-based).
function rowPosition(plan, n) {
  if (!plan || n < plan.from) return { label: n, repeat: null };
  const into = n - plan.from;
  if (plan.times == null || into < plan.block * plan.times) return { label: plan.from + (into % plan.block), repeat: Math.floor(into / plan.block) + 1 };
  return { label: plan.to + (into - plan.block * plan.times) + 1, repeat: null };
}

function planText(plan, unit) {
  if (!plan) return '';
  const one = unitOne(unit), many = unit[0].toUpperCase() + unit.slice(1);
  const parts = [];
  if (plan.from > 1) parts.push(`${many} 1–${plan.from - 1} once`);
  parts.push(`${many} ${plan.from}–${plan.to} ${plan.times != null ? `× ${plan.times}` : 'repeated until the pattern says to stop'}${plan.grow ? ' (edges grow by 1 stitch every row)' : ''}`);
  if (plan.labels.some(l => l > plan.to)) parts.push(`${one[0].toUpperCase()}${one.slice(1)} ${plan.to + 1}${Math.max(...plan.labels.filter(Boolean)) > plan.to + 1 ? `–${Math.max(...plan.labels.filter(Boolean))}` : ''}`);
  return parts.join(', then ').replace(', then then', ', then') + (plan.total ? ` · ${plan.total} ${unit} in this part` : '');
}

// Total rows in a part: worked out from the repeat when possible, else what the guide says.
function partTarget(p, s) {
  if (s.progress?.type === 'none') return null;
  return repeatPlan(p, s)?.total || Number(s.totalRows) || Number(s.progress?.target) || null;
}

// Move to the instruction for the row being worked.
function autoStep(s, p) {
  const n = (s.currentProgress || 0) + 1;
  const plan = p ? repeatPlan(p, s) : null;
  if (plan) {
    const label = rowPosition(plan, n).label;
    const i = plan.idxs.find(x => plan.labels[x] === label) ?? plan.labels.indexOf(label);
    if (i !== -1) { s.currentStep = i; return; }
  }
  const i = (s.instructions || []).findIndex(it => {
    const m = (it.highlight || it.original || '').match(ROW_RE);
    return m && n >= Number(m[1]) && n <= Number(m[2] || m[1]);
  });
  if (i !== -1) s.currentStep = i;
}

function guided(p, awake) {
  const g = p.guide, secs = g.sections, s = currentSection(p), idx = secs.indexOf(s);
  const unit = s.progress?.label || 'rows';
  const target = partTarget(p, s);
  const hasTarget = !!target;
  const plan = repeatPlan(p, s);
  s.counters ||= [];

  const instrBox = h('div', {});
  const nextBox = h('div', {});
  const move = d => {
    const { groups } = stepGroups(p, s);
    if (!groups.length) return;
    const gi = currentGroup(groups, s);
    const target = groups[Math.max(0, Math.min(groups.length - 1, gi + d))];
    s.currentStep = target.idxs[0];
    save(); refresh();
  };
  const refresh = () => { instrBox.replaceChildren(instrCard(p, s, move)); nextBox.replaceChildren(...[nextPreview(p, s)].filter(Boolean)); };
  refresh();

  // One thin segment per part: filled when done, accent for the part you're on.
  const parts = h('div', { class: 'parts', 'aria-label': 'Parts of the pattern' }, secs.map((x, i) => h('button', {
    class: `seg-part${x === s ? ' on' : ''}${x.isComplete ? ' done' : ''}${modsFor(p, x).length ? ' mod' : ''}`,
    'aria-label': `Part ${i + 1}: ${x.title}${x.isComplete ? ', done' : ''}${modsFor(p, x).length ? ', modified' : ''}`, title: x.title,
    onclick: () => { g.currentId = x.id; save(); render(); },
  })));

  const counter = counterBar({
    label: `${unit[0].toUpperCase()}${unit.slice(1)} done in this part`,
    get: () => s.currentProgress || 0, set: v => { s.currentProgress = v; },
    target: hasTarget ? target : null,
    onChange: (v, d) => {
      autoStep(s, p); save(); refresh();
      if (d > 0 && hasTarget && v >= target && !s.isComplete) finishedPart(p, s, target);
    },
    onFull: () => finishedPart(p, s, target),
  });
  // Every row counted but the part isn't finished yet (e.g. after a refresh): make the way on obvious.
  const finishBar = hasTarget && (s.currentProgress || 0) >= target && !s.isComplete
    ? h('button', { class: 'btn primary finish-part', onclick: () => finishedPart(p, s, target) }, `All ${target} ${unit} done · finish this part →`)
    : null;
  knitControls = { inc: () => counter.change(1), dec: () => counter.change(-1), next: () => move(1), prev: () => move(-1) };

  if (ui.focus) return h('div', { class: 'wrap knit focus-wrap' },
    focusBar(`${p.name} · Part ${idx + 1} of ${secs.length}`, s.title, p),
    parts,
    modBoxes(p, s),
    instrBox,
    nextBox,
    s.counters.length ? h('div', { class: 'minis' }, s.counters.map(c => miniCounter(c, s.counters, s))) : null,
    finishBar,
    counter);

  const tool = (label, onclick, on) => h('button', { class: `tool${on ? ' on' : ''}`, onclick }, label);
  const noteCount = (s.notes || []).length;

  return h('div', { class: 'wrap knit' },
    parts,
    h('div', { class: 'part-head' },
      h('span', { class: 'part-of' }, `Part ${idx + 1} of ${secs.length}${s.isComplete ? ' · done' : ''}`, modsFor(p, s).length ? h('span', { class: 'mod-tag' }, 'Modified') : null),
      h('h2', {}, s.title), timeChip(p)),
    modBoxes(p, s),
    s.plan || plan ? h('p', { class: 'part-plan' }, s.plan ? sized(p, s.plan) : planText(plan, unit)) : null,
    s.description || s.endStitchCount ? h('p', { class: 'part-desc' }, sized(p, s.description || ''),
      s.endStitchCount ? [s.description ? ' ' : '', 'Ends with ', countFor(p, s.endStitchCount), '.'] : null) : null,
    (s.warnings || []).map(w => h('p', { class: 'watch' }, w)),
    instrBox,
    nextBox,
    h('div', { class: 'tools' },
      tool('Focus', () => setFocus(true)),
      tool('Overview', () => overview(p)),
      tool((p.mods || []).length ? `Changes (${p.mods.length})` : 'Change', () => modsSheet(p)),
      tool('Videos', () => videosSheet(p, s, (s.instructions || [])[Math.min(s.currentStep || 0, Math.max(0, (s.instructions || []).length - 1))])),
      hasPattern(p) ? tool('Pattern', () => viewPattern(p, { sectionId: s.id, step: Math.min(s.currentStep || 0, Math.max(0, (s.instructions || []).length - 1)) })) : null,
      tool(noteCount ? `Notes (${noteCount})` : 'Notes', () => { ui.notesOpen = !ui.notesOpen; render(); }, ui.notesOpen),
      tool('Ask', () => { ui.askProject = p.id; ui.askSection = s.id; ui.draft = `I'm on “${s.title}”. `; go('ask'); }),
      SR ? tool(voice.on ? 'Listening' : 'Voice', () => (voice.on ? stopVoice() : startVoice()), voice.on) : null),
    voice.on ? h('p', { class: 'hint small', style: 'margin:0' }, 'Say “next” or “weiter” for a row, “back” or “zurück” to undo, “next step”, or “stop”.') : null,
    ui.notesOpen ? notesBlock(p, s) : null,
    s.counters.length ? h('div', { class: 'minis' }, s.counters.map(c => miniCounter(c, s.counters, s))) : null,
    h('div', { class: 'row-btns' },
      h('button', { class: 'tool', onclick: () => counterForm(s.counters, s) }, '+ Extra counter'),
      h('button', { class: 'nav-btn', style: 'margin-left:auto;padding:10px 14px', onclick: () => {
        s.isComplete = !s.isComplete;
        if (s.isComplete) { const next = secs.slice(idx + 1).find(x => !x.isComplete); if (next) g.currentId = next.id; }
        save(); render();
      } }, s.isComplete ? 'Mark not done' : 'Mark part done')),
    awake,
    finishBar,
    counter);
}

// Slim counter that stays at the bottom of the screen, where the thumb is.
function counterBar({ label, get, set, target, onChange, onFull }) {
  const num = h('b', { class: 'cb-num', 'aria-live': 'polite' });
  const fill = h('i');
  const paint = () => {
    num.replaceChildren(String(get()), target ? h('small', {}, ` / ${target}`) : '');
    fill.style.width = target ? `${Math.min(100, Math.round(get() / target * 100))}%` : '0';
  };
  const change = d => {
    const v = Math.max(0, Math.min(target || Infinity, get() + d));
    // Already at the last row: +1 means "I'm done", so offer to finish instead of doing nothing.
    if (v === get()) { if (d > 0 && target && v >= target) onFull?.(); return; }
    set(v); save(); paint();
    num.classList.remove('bump'); void num.offsetWidth; num.classList.add('bump');
    navigator.vibrate?.(8);
    onChange?.(v, d);
  };
  paint();
  const el = h('div', { class: 'counterbar' },
    h('button', { class: 'cb-minus', 'aria-label': 'Undo one', onclick: e => { e.currentTarget.blur(); change(-1); } }, '−'),
    h('div', { class: 'cb-mid' }, h('span', { class: 'cb-lab' }, label), num, target ? h('div', { class: 'bar' }, fill) : null),
    h('button', { class: 'cb-plus', 'aria-label': 'Add one', onclick: e => { e.currentTarget.blur(); change(1); } }, '+1'));
  el.change = change;
  return el;
}

function nextPreview(p, s) {
  const list = s.instructions || [];
  const { groups } = stepGroups(p, s);
  const g = groups[currentGroup(groups, s) + 1];
  const nxt = g ? list[g.idxs[0]] : null;
  if (nxt) return h('p', { class: 'next-up' }, h('b', {}, 'Next: '), sized(p, nxt.original || nxt.highlight || nxt.plain));
  const secs = p.guide.sections, after = secs[secs.indexOf(s) + 1];
  return after ? h('p', { class: 'next-up' }, h('b', {}, 'Next part: '), after.title) : null;
}

async function finishedPart(p, s, target = partTarget(p, s)) {
  const unit = s.progress?.label || 'rows';
  const secs = p.guide.sections;
  const next = secs.slice(secs.indexOf(s) + 1).find(x => !x.isComplete);
  const ok = await choose(`That’s all ${target} ${unit}`,
    s.endStitchCount
      ? [`You’ve reached the end of “${s.title}”. Count your stitches before moving on. You should have:`,
        h('span', { class: 'end-count' }, stsForSize(p, s.endStitchCount) || sized(p, s.endStitchCount)),
        stsForSize(p, s.endStitchCount) && runNums(String(s.endStitchCount)).length > 1
          ? h('span', { class: 'all-sizes block' }, 'All sizes: ', sized(p, s.endStitchCount)) : null]
      : `You’ve reached the end of “${s.title}”. If the pattern gives a stitch count, check it now.`,
    [{ label: next ? `Done, go to ${next.title}` : 'Done, that was the last part', value: true, cls: 'primary' },
      { label: 'Not yet', value: false }]);
  if (!ok) return;
  s.isComplete = true;
  if (next) p.guide.currentId = next.id;
  else toast('Every part is done. Time to block it!');
  save(); render();
}

// ── Pattern viewer ──────────────────────────────────────────────────────────
const hasPattern = p => !!(p.pdfId || p.patternPages?.length || p.patternText);

// Find where each guide step sits in the PDF. Steps are matched in order, so a line that
// appears many times ("Row 1 (WS): P all sts.") is found after the previous step, not at the first match.
const compactText = t => String(t || '').toLowerCase().replace(/[^a-z0-9]/g, '');

async function locateSteps(pdf, sections) {
  const pages = [], starts = [], owner = [];
  let text = '';
  for (let n = 1; n <= Math.min(pdf.numPages, 40); n++) {
    const items = (await (await pdf.getPage(n)).getTextContent()).items;
    pages[n] = items; starts[n] = [];
    items.forEach((it, i) => {
      starts[n][i] = text.length;
      const c = compactText(it.str); text += c;
      for (let k = 0; k < c.length; k++) owner.push([n, i]);
    });
  }
  const steps = [];
  sections.forEach(s => (s.instructions || []).forEach((it, k) => steps.push({
    key: `${s.id}:${k}`, it, needle: [it.original, it.highlight].map(compactText).find(x => x.length >= 6) || '',
  })));
  const near = (nd, from, to) => !!nd && text.slice(Math.max(0, from), Math.max(0, to)).includes(nd.slice(0, 24));
  const marksAt = (at, len) => {
    const marks = new Map();
    for (let c = at; c < at + len; c++) {
      const [pg, i] = owner[c];
      if (!marks.has(pg)) marks.set(pg, new Set());
      marks.get(pg).add(i);
    }
    return marks;
  };
  const found = new Map();
  let cursor = 0;
  steps.forEach((st, j) => {
    // A line the knitter picked by hand always wins, and later steps are searched after it.
    const pin = st.it.pdfAt;
    const pinned = pin && pages[pin.page] ? pin.items.filter(i => pages[pin.page][i]) : [];
    if (pinned.length) {
      found.set(st.key, { marks: new Map([[pin.page, new Set(pinned)]]), how: 'pinned' });
      cursor = Math.max(cursor, starts[pin.page][Math.max(...pinned)] + 1);
      return;
    }
    // Only look forward from the previous step; among repeats, prefer the one whose neighbours match too.
    let best = null;
    for (const L of [st.needle.length, 80, 40, 20].filter(L => L >= 6 && L <= st.needle.length)) {
      const piece = st.needle.slice(0, L);
      for (let at = text.indexOf(piece, cursor); at !== -1; at = text.indexOf(piece, at + 1)) {
        const score = (near(steps[j - 1]?.needle, at - 600, at) ? 1 : 0) + (near(steps[j + 1]?.needle, at + L, at + L + 600) ? 1 : 0);
        if (!best || score > best.score) best = { at, len: L, score };
        if (score === 2) break;
      }
      if (best) break;
    }
    if (best) { found.set(st.key, { marks: marksAt(best.at, best.len), how: 'exact' }); cursor = best.at + best.len; }
    else {
      const prev = [...found.values()].pop();
      if (prev) found.set(st.key, { marks: prev.marks, how: 'near' });
    }
  });
  return { pages, found };
}

// One frame per text line of the step, as percentages of the page so it follows zoom.
function frameRects(items, idxs, vp) {
  const lines = [];
  for (const i of idxs) {
    const it = items[i];
    if (!it?.str?.trim()) continue;
    const t = pdfjsLib.Util.transform(vp.transform, it.transform);
    const fh = Math.hypot(t[2], t[3]);
    const r = { x1: t[4], x2: t[4] + it.width * vp.scale, y1: t[5] - fh, y2: t[5] + fh * 0.25 };
    const line = lines.find(l => Math.abs(l.y1 - r.y1) < fh * 0.6);
    if (line) { line.x1 = Math.min(line.x1, r.x1); line.x2 = Math.max(line.x2, r.x2); line.y2 = Math.max(line.y2, r.y2); }
    else lines.push(r);
  }
  return lines.map(l => ({
    left: (l.x1 - 6) / vp.width * 100, top: (l.y1 - 4) / vp.height * 100,
    width: (l.x2 - l.x1 + 12) / vp.width * 100, height: (l.y2 - l.y1 + 8) / vp.height * 100,
  }));
}

// `target` ({ sectionId, step }) opens the PDF at that step and frames it.
async function viewPattern(p, target) {
  let z = Number(lsGet('ka-zoom')) || 1;
  const pages = h('div', { class: 'pages', style: `width:${z * 100}%` });
  const zoom = d => { z = Math.max(1, Math.min(3, z + d)); pages.style.width = `${z * 100}%`; lsSet('ka-zoom', String(z)); };
  const status = h('p', { class: 'hint small muted', style: 'margin:0' });
  let jump = null;
  const jumpBtn = h('button', { class: 'btn small', hidden: true, onclick: () => jump?.() }, 'Back to my step');
  openSheet(p.guide?.patternName || p.name,
    h('div', { class: 'row-btns' }, h('button', { class: 'btn small', onclick: () => zoom(-0.5) }, 'Smaller'),
      h('button', { class: 'btn small', onclick: () => zoom(0.5) }, 'Bigger'), jumpBtn),
    status,
    h('div', { class: 'viewer' }, pages));
  sheetEl.classList.add('full');
  const note = t => pages.append(h('p', { class: 'hint', style: 'padding:0 18px' }, t));
  const step = target && p.guide?.sections.find(x => x.id === target.sectionId)?.instructions?.[target.step];

  if (p.pdfId) {
    const blob = await getBlob(p.pdfId).catch(() => null);
    if (!blob) { note('The PDF isn’t on this device yet. If you use sync, it arrives shortly.'); return; }
    if (typeof pdfjsLib === 'undefined') { note('Opening PDFs needs an internet connection the first time.'); return; }
    try {
      const pdf = await pdfjsLib.getDocument({ data: new Uint8Array(await blob.arrayBuffer()) }).promise;
      let entry = null, texts = null;
      if (step) {
        status.textContent = 'Finding your step in the pattern…';
        try { const r = await locateSteps(pdf, p.guide.sections); texts = r.pages; entry = r.found.get(`${target.sectionId}:${target.step}`); } catch { /* open without a frame */ }
      }
      const marks = entry?.marks || null;
      const first = marks ? Math.min(...marks.keys()) : 1;
      const fixHint = ' Wrong place? Tap “Fix the place”, then tap the right line.';
      if (step) {
        status.textContent = !entry ? 'Couldn’t find this step in the PDF, so it opens at the start. Tap “Fix the place”, then tap the right line.'
          : entry.how === 'pinned' ? `Your step on page ${first}, where you marked it.`
          : entry.how === 'near' ? `Couldn’t find this exact line, so the step before it is framed, on page ${first}.${fixHint}`
          : `Your step is on page ${first}, framed in blue.${fixHint}`;
      }
      const count = Math.min(pdf.numPages, 40);
      const slots = [], vps = [];
      for (let i = 1; i <= count; i++) {
        const vp = (await pdf.getPage(i)).getViewport({ scale: 1 });
        const slot = h('div', { class: 'pdf-page', style: `aspect-ratio:${vp.width}/${vp.height}` });
        slots[i] = slot; pages.append(slot);
      }
      const drawFrames = (i, idxs) => {
        const frames = frameRects(texts[i], idxs, vps[i]).map(r => h('div', {
          class: 'step-frame', style: `left:${r.left}%;top:${r.top}%;width:${r.width}%;height:${r.height}%`,
        }));
        slots[i].append(...frames);
        return frames;
      };

      // Picking the right line by hand: one tap after "Fix the place" pins it to this step.
      let picking = false;
      if (step && texts) {
        const fixBtn = h('button', { class: 'btn small', onclick: () => {
          picking = !picking;
          fixBtn.textContent = picking ? 'Cancel' : 'Fix the place';
          pages.classList.toggle('picking', picking);
          if (picking) status.textContent = 'Tap the line in the pattern where this step is.';
        } }, 'Fix the place');
        jumpBtn.after(fixBtn);
        slots.forEach((slot, i) => slot?.addEventListener('click', e => {
          if (!picking || !vps[i]) return;
          const r = slot.getBoundingClientRect();
          const vp = vps[i];
          const x = (e.clientX - r.left) / r.width * vp.width, y = (e.clientY - r.top) / r.height * vp.height;
          const boxes = texts[i].map((it, idx) => {
            if (!it.str?.trim()) return null;
            const t = pdfjsLib.Util.transform(vp.transform, it.transform);
            const fh = Math.hypot(t[2], t[3]);
            return { idx, fh, x1: t[4], x2: t[4] + it.width * vp.scale, y1: t[5] - fh, y2: t[5] + fh * 0.3 };
          }).filter(Boolean);
          const dist = b => (x >= b.x1 && x <= b.x2 ? 0 : Math.min(Math.abs(x - b.x1), Math.abs(x - b.x2))) + (y >= b.y1 && y <= b.y2 ? 0 : Math.min(Math.abs(y - b.y1), Math.abs(y - b.y2)) * 3);
          const hit = boxes.sort((a, b) => dist(a) - dist(b))[0];
          if (!hit || dist(hit) > 80) { status.textContent = 'Tap directly on a line of text.'; return; }
          // The whole line, but only this column: neighbours on the same baseline with small gaps.
          const row = boxes.filter(b => Math.abs(b.y1 - hit.y1) < hit.fh * 0.6).sort((a, b) => a.x1 - b.x1);
          let lo = row.indexOf(hit), hi = lo;
          while (lo > 0 && row[lo].x1 - row[lo - 1].x2 < hit.fh * 2.5) lo--;
          while (hi < row.length - 1 && row[hi + 1].x1 - row[hi].x2 < hit.fh * 2.5) hi++;
          const idxs = row.slice(lo, hi + 1).map(b => b.idx);
          step.pdfAt = { page: i, items: idxs };
          p.updatedAt = now(); save();
          pages.querySelectorAll('.step-frame').forEach(el => el.remove());
          if (!slots[i].querySelector('img')) return;
          const frames = drawFrames(i, new Set(idxs));
          jump = () => frames[0]?.scrollIntoView({ block: 'center', inline: 'nearest' });
          jumpBtn.hidden = false;
          picking = false; fixBtn.textContent = 'Fix the place'; pages.classList.remove('picking');
          status.textContent = `Saved. This step now opens on page ${i}, here.`;
        }));
      }

      const order = [first, ...Array.from({ length: count }, (_, k) => k + 1).filter(n => n !== first)];
      for (const i of order) {
        if (!pages.isConnected) return;
        const page = await pdf.getPage(i);
        const vp = page.getViewport({ scale: 1400 / page.getViewport({ scale: 1 }).width });
        vps[i] = vp;
        const c = h('canvas', { width: Math.round(vp.width), height: Math.round(vp.height) });
        await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
        const img = await new Promise(res => c.toBlob(b => res(h('img', { src: URL.createObjectURL(b), alt: `Page ${i}` })), 'image/jpeg', 0.85));
        slots[i].prepend(img);
        if (marks?.has(i)) {
          const frames = drawFrames(i, marks.get(i));
          if (i === first && frames[0]) {
            jump = () => frames[0].scrollIntoView({ block: 'center', inline: 'nearest' });
            jumpBtn.hidden = false;
            requestAnimationFrame(jump);
          }
        }
      }
    } catch { note('This PDF couldn’t be opened.'); }
  } else if (p.patternPages?.length) {
    if (step) status.textContent = 'Framing your step works for PDF patterns. Here are your page photos.';
    for (const id of p.patternPages) {
      const u = await blobUrl(id);
      pages.append(u ? h('img', { src: u, alt: '' }) : h('p', { class: 'hint' }, 'A page photo hasn’t arrived on this device yet.'));
    }
  } else {
    const text = p.patternText || 'No pattern saved for this project.';
    const needle = (step?.original || '').slice(0, 40).toLowerCase();
    const at = needle ? text.toLowerCase().indexOf(needle) : -1;
    const pre = h('pre', { class: 'pattern-text' });
    if (at === -1) pre.textContent = text;
    else {
      const end = text.indexOf('\n', at + needle.length);
      const stop = end === -1 ? text.length : end;
      const mark = h('mark', { class: 'step-mark' }, text.slice(at, stop));
      pre.append(text.slice(0, at), mark, text.slice(stop));
      jump = () => mark.scrollIntoView({ block: 'center' }); jumpBtn.hidden = false;
      requestAnimationFrame(jump);
    }
    pages.append(pre);
  }
}

// ── Tutorial videos ─────────────────────────────────────────────────────────
// The knitter's own videos are saved per move and shared by every project; the designer's
// come from links in the pattern text ("K2tog and ssk: https://youtube…").
const VIDEO_HOST = /(youtube\.com|youtu\.be|tiktok\.com|vimeo\.com|instagram\.com)/i;
const moveKey = a => String(a || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const videoCache = new Map();

function designerVideos(p) {
  const text = p?.patternText || '';
  if (!text) return [];
  if (videoCache.get(p.id)?.text === text) return videoCache.get(p.id).list;
  const list = [];
  for (const m of text.matchAll(/([^:\n]{3,120}):\s*(https?:\/\/[^\s)<>]+)/g)) {
    const url = m[2].replace(/[.,;]+$/, '');
    if (!VIDEO_HOST.test(url) || list.some(v => v.url === url)) continue;
    // Keep only the label right before the link: from its last capitalised word.
    const words = m[1].trim().split(/\s+/);
    let start = 0;
    for (let i = words.length - 1; i >= 0; i--) if (/^[A-Z]/.test(words[i])) { start = i; break; }
    list.push({ title: words.slice(start).join(' '), url, designer: true });
  }
  videoCache.set(p.id, { text, list });
  return list;
}

// Words that say nothing about which part of a pattern a designer video is about.
const VIDEO_FILLER = new Set(['video', 'videos', 'tutorial', 'tutorials', 'entire', 'whole', 'full', 'process', 'knitting', 'stitch', 'stitches', 'with', 'your', 'part']);
const titleWords = t => String(t || '').toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length >= 4 && !VIDEO_FILLER.has(w));
const isTutorial = v => /tutorial|process/i.test(v.title);

// Designer videos about a part of the pattern, e.g. "Seaming tutorial" for "Seaming the slippers".
function partVideos(p, s) {
  if (!s) return [];
  const sec = `${s.title} ${s.description || ''}`.toLowerCase();
  return designerVideos(p).filter(v => titleWords(v.title).some(w => sec.includes(w)));
}

function videosFor(p, m, s) {
  const key = moveKey(m.abbr);
  const t = state.tutorials.find(x => x.id === key);
  const mine = t?.links || [];
  const all = designerVideos(p);
  // The knitter's own choice for this move in this pattern wins over matching.
  const picked = p && t?.pick?.[p.id];
  if (picked) return { mine, designer: all.filter(v => picked.includes(v.url)) };
  const words = String(m.name || '').toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length >= 3);
  const byName = all.filter(v => {
    const toks = v.title.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    const hitAbbr = key.length >= 4 ? moveKey(v.title).includes(key) : toks.includes(key);
    return hitAbbr || (words.length > 0 && words.every(w => toks.includes(w)));
  });
  // The designer's own tutorial for this part of the pattern comes before general demos.
  const forPart = m.kind === 'Technique' ? partVideos(p, s).filter(isTutorial) : [];
  return { mine, designer: [...forPart, ...byName.filter(v => !forPart.includes(v))] };
}

function videoLinks(p, m, s) {
  const { mine, designer } = videosFor(p, m, s);
  const term = m.name && m.name.toLowerCase().startsWith(m.abbr.toLowerCase()) ? m.name : m.abbr;
  const q = encodeURIComponent(`${term} knitting`);
  return h('div', { class: 'vids' },
    designer.map(v => h('button', { class: 'link-btn', onclick: () => watchVideo(v, m) }, `Designer: ${v.title}`)),
    shortFirst(mine).map((v, i) => h('button', { class: 'link-btn', onclick: () => watchVideo(v, m) }, (v.title || (mine.length > 1 ? `My video ${i + 1}` : 'My video')) + (isShort(v) ? ' · short' : ''))),
    p && designerVideos(p).length ? h('button', { class: 'link-btn muted', onclick: () => chooseVideos(p, m, s) }, 'Choose videos') : null,
    h('button', { class: 'link-btn muted', onclick: () => addVideo(m) }, mine.length ? 'Add another' : 'Add a video'),
    h('a', { class: 'link-btn muted', href: `https://www.youtube.com/results?search_query=${q}%20%23shorts&sp=EgIYAQ%3D%3D`, target: '_blank', rel: 'noopener' }, 'Find a Short'),
    h('a', { class: 'link-btn muted', href: `https://www.tiktok.com/search?q=${q}`, target: '_blank', rel: 'noopener' }, 'Find on TikTok'));
}

function chooseVideos(p, m, s) {
  const key = moveKey(m.abbr);
  const shown = new Set(videosFor(p, m, s).designer.map(v => v.url));
  const rows = designerVideos(p).map(v => {
    const cb = h('input', { type: 'checkbox', checked: shown.has(v.url) });
    return { v, cb, el: h('label', { class: 'pick-row' }, cb, h('span', {}, h('b', {}, v.title), h('small', {}, isTutorial(v) ? 'The designer’s own tutorial' : 'Linked in the pattern'))) };
  });
  const entry = () => {
    let t = state.tutorials.find(x => x.id === key);
    if (!t) { t = { id: key, abbr: m.abbr, links: [] }; state.tutorials.push(t); }
    return t;
  };
  openSheet(`Videos for ${m.name || m.abbr}`,
    h('p', { class: 'hint muted', style: 'margin:0' }, 'Tick the pattern’s videos to show for this move in this project.'),
    h('div', { class: 'pick-list' }, rows.map(r => r.el)),
    h('div', { class: 'row-btns' },
      h('button', { class: 'btn primary', onclick: () => {
        const t = entry();
        t.pick = { ...(t.pick || {}), [p.id]: rows.filter(r => r.cb.checked).map(r => r.v.url) };
        save(); closeSheet(); render(); toast('Videos saved');
      } }, 'Save'),
      h('button', { class: 'btn', onclick: () => {
        const t = state.tutorials.find(x => x.id === key);
        if (t?.pick) { delete t.pick[p.id]; if (!Object.keys(t.pick).length) delete t.pick; }
        if (t && !t.links.length && !t.pick) state.tutorials = state.tutorials.filter(x => x !== t);
        save(); closeSheet(); render();
      } }, 'Back to automatic'),
      h('button', { class: 'btn', onclick: () => addVideo(m) }, 'Add my own')));
}

// Several videos: a short list to choose from; one video: play it straight away.
function playVideos(title, vids, m) {
  vids = shortFirst(vids);
  if (vids.length === 1) { watchVideo(vids[0], m); return; }
  openSheet(title, h('div', { class: 'vid-list' }, vids.map(v =>
    h('button', { class: 'vid-row', onclick: () => watchVideo(v, m) }, h('b', {}, v.title || 'My video'),
      h('small', {}, [v.designer ? (isTutorial(v) ? 'The designer’s own tutorial' : 'Linked in the pattern') : 'Your video', isShort(v) ? 'short' : ''].filter(Boolean).join(' · '))))));
}

function videosSheet(p, s, it) {
  const moves = it ? movesIn(it) : [];
  openSheet('Videos',
    moves.length ? h('div', { class: 'moves' }, h('span', { class: 'step-label' }, 'For this step'),
      moves.map(m => h('div', { class: 'move' }, h('div', { class: 'move-head' }, ...moveTitle(m)), videoLinks(p, m, s)))) : null,
    designerVideos(p).length ? h('div', {}, h('span', { class: 'step-label' }, 'All the designer’s videos'),
      h('div', { class: 'vid-list' }, designerVideos(p).map(v => h('button', { class: 'vid-row', onclick: () => watchVideo(v) }, h('b', {}, v.title),
        h('small', {}, isTutorial(v) ? 'The designer’s own tutorial' : 'Linked in the pattern'))))) : null,
    !moves.length && !designerVideos(p).length ? h('p', { class: 'hint muted', style: 'margin:0' }, 'This step has no special moves, and the pattern has no video links. Look up any move in the Glossary to add a video.') : null);
}

function embedFor(url) {
  const yt = url.match(/(?:youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|embed\/|live\/)|youtu\.be\/)([\w-]{11})/i);
  if (yt) return { src: `https://www.youtube-nocookie.com/embed/${yt[1]}?playsinline=1&rel=0`, tall: /shorts\//i.test(url) };
  const tt = url.match(/tiktok\.com\/.*\/video\/(\d+)/i);
  if (tt) return { src: `https://www.tiktok.com/embed/v2/${tt[1]}`, tall: true };
  return null;
}

function watchVideo(v, m) {
  const e = embedFor(v.url);
  const isMine = !v.designer && m;
  openSheet(v.title || m?.name || 'Video',
    e ? h('div', { class: `video${e.tall ? ' tall' : ''}` }, h('iframe', {
      src: e.src, title: v.title || 'Tutorial video', allow: 'autoplay; encrypted-media; picture-in-picture; fullscreen',
      allowfullscreen: true, referrerpolicy: 'strict-origin-when-cross-origin',
    })) : h('p', { class: 'hint', style: 'margin:0' }, 'This video can’t play inside the app. Open it below.'),
    h('div', { class: 'row-btns' },
      h('a', { class: 'btn small', href: v.url, target: '_blank', rel: 'noopener' }, /tiktok/i.test(v.url) ? 'Open in TikTok' : /youtu/i.test(v.url) ? 'Open in YouTube' : 'Open video'),
      isMine ? dangerBtn('Remove this video', () => {
        const t = state.tutorials.find(x => x.id === moveKey(m.abbr));
        if (t) { t.links = t.links.filter(l => l.url !== v.url); if (!t.links.length) state.tutorials = state.tutorials.filter(x => x !== t); }
        save(); closeSheet(); render();
      }) : null),
    v.designer ? h('p', { class: 'hint small muted', style: 'margin:0' }, 'From the links in your pattern.') : null);
}

const isShort = v => /tiktok\.com|youtube\.com\/shorts\//i.test(v.url);
const shortFirst = list => [...list].sort((a, b) => isShort(b) - isShort(a));

// Ask the site for the video's title, and for TikTok share links (vm.tiktok.com/…) the real
// video address, which is what lets it play inside the app. Fails quietly when offline.
async function videoInfo(url) {
  const out = { url: '', title: '' };
  try {
    if (/tiktok\.com/i.test(url)) {
      const j = await (await fetchWithin(`https://www.tiktok.com/oembed?url=${encodeURIComponent(url)}`, 10000)).json();
      out.title = j.title || '';
      const id = j.embed_product_id || (j.html || '').match(/data-video-id="(\d+)"/)?.[1];
      if (id && !/\/video\/\d+/.test(url)) out.url = `https://www.tiktok.com/@${j.author_unique_id || 'video'}/video/${id}`;
    } else if (/youtu\.?be/i.test(url)) {
      const j = await (await fetchWithin(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(url)}`, 10000)).json();
      out.title = j.title || '';
    }
  } catch { /* keep the link as it is */ }
  out.title = out.title.replace(/\s*#\S+/g, '').trim().slice(0, 80);
  return out;
}

function addVideo(m) {
  const url = h('input', { type: 'url', inputmode: 'url', placeholder: 'https://www.youtube.com/watch?v=…' });
  const title = h('input', { placeholder: `e.g. ${m.name || m.abbr} slow motion` });
  const msg = h('p', { class: 'hint small', style: 'margin:0' });
  openSheet(`Video for ${m.abbr}`,
    h('p', { class: 'hint muted', style: 'margin:0' }, 'Paste a TikTok, YouTube Short or YouTube link. It’s saved for this move in every project and in the Glossary.'),
    h('div', { class: 'form' }, field('Link', url), field('Name (optional)', title), msg,
      h('button', { class: 'btn primary wide', onclick: async e => {
        let u = (url.value.trim().match(/https?:\/\/\S+/) || [''])[0];
        if (!safeUrl(u)) { msg.textContent = 'Paste a link that starts with https://'; url.focus(); return; }
        e.currentTarget.disabled = true; msg.textContent = 'Saving…';
        const info = await videoInfo(u);
        u = info.url || u;
        const key = moveKey(m.abbr);
        let t = state.tutorials.find(x => x.id === key);
        if (!t) { t = { id: key, abbr: m.abbr, links: [] }; state.tutorials.push(t); }
        if (!t.links.some(l => l.url === u)) t.links.push({ url: u, title: title.value.trim() || info.title || '' });
        save(); closeSheet(); render(); toast('Video saved');
      } }, 'Save video')));
}

function designerVideoList(p) {
  openSheet('Designer’s videos', h('div', { class: 'vid-list' }, designerVideos(p).map(v =>
    h('button', { class: 'vid-row', onclick: () => watchVideo(v) }, h('b', {}, v.title), h('small', {}, v.url.replace(/^https?:\/\/(www\.)?/, ''))))));
}

// ── Hands-free counting ─────────────────────────────────────────────────────
let knitControls = null;
const voice = { on: false, rec: null, idle: null };
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
const words = w => new RegExp(`(?<!\\p{L})(?:${w})(?!\\p{L})`, 'iu');
const CMD = {
  stop: words('stop|stopp|aufhören'),
  next: /(next|nächste[rn]?)\s+(step|schritt)/iu,
  prev: /(previous|last|vorherige[rn]?|letzte[rn]?)\s+(step|schritt)/iu,
  dec: words('back|undo|minus|zurück'),
  inc: words('next|plus|row|round|done|weiter|nächste|reihe|runde|fertig'),
};

function voiceCommand(text) {
  markActive();
  if (CMD.stop.test(text)) { stopVoice(); toast('Voice counting is off'); return; }
  if (!knitControls) return;
  if (CMD.next.test(text)) knitControls.next?.();
  else if (CMD.prev.test(text)) knitControls.prev?.();
  else if (CMD.dec.test(text)) knitControls.dec();
  else if (CMD.inc.test(text)) knitControls.inc();
  else return;
  toast(`Heard “${text.trim()}”`);
  resetVoiceIdle();
}

function resetVoiceIdle() {
  clearTimeout(voice.idle);
  voice.idle = setTimeout(() => { stopVoice(); toast('Voice counting switched off after 30 quiet minutes'); }, 30 * 60 * 1000);
}

function startVoice() {
  if (!SR || voice.on) return;
  const rec = new SR();
  rec.lang = navigator.language || 'en-US';
  rec.continuous = true;
  rec.interimResults = false;
  rec.onresult = e => {
    for (let i = e.resultIndex; i < e.results.length; i++) if (e.results[i].isFinal) voiceCommand(e.results[i][0].transcript);
  };
  rec.onerror = e => {
    if (['not-allowed', 'service-not-allowed', 'audio-capture'].includes(e.error)) {
      stopVoice();
      toast(e.error === 'audio-capture' ? 'No microphone was found.' : 'Microphone access was refused. You can allow it in the iPad’s Settings.');
    }
  };
  // Safari stops listening after a pause; start again for as long as it's switched on.
  rec.onend = () => { if (voice.on && voice.rec === rec) setTimeout(() => { if (voice.on && voice.rec === rec) try { rec.start(); } catch { /* already running */ } }, 300); };
  voice.rec = rec; voice.on = true;
  try { rec.start(); } catch { voice.on = false; voice.rec = null; toast('Voice counting couldn’t start here. Try it in Safari.'); }
  resetVoiceIdle();
  render();
}

function stopVoice() {
  voice.on = false;
  clearTimeout(voice.idle);
  const rec = voice.rec; voice.rec = null;
  try { rec?.abort(); } catch { /* already stopped */ }
  if (ui.tab === 'knitting') render();
}

function handsFreeCard() {
  return h('div', { class: 'card' }, h('h3', {}, 'Hands-free counting'),
    SR ? h('button', { class: `btn ${voice.on ? 'rose' : ''}`, onclick: () => (voice.on ? stopVoice() : startVoice()) },
      voice.on ? 'Listening. Tap to stop' : 'Count by voice') : null,
    h('p', { class: 'hint' }, SR
      ? 'Say “next” or “weiter” to add a row, “back” or “zurück” to undo, “next step” to move to the next instruction, and “stop” to switch off. It only listens while this is on.'
      : 'Voice counting isn’t available in this browser. Try opening the app in Safari.'),
    h('p', { class: 'hint' }, 'A Bluetooth page turner works too: its forward button adds a row, back takes one off.'));
}

document.addEventListener('keydown', e => {
  if (ui.tab !== 'knitting' || !knitControls || sheetEl.open || e.metaKey || e.ctrlKey || e.altKey) return;
  const a = document.activeElement;
  if (a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)) return;
  if (a?.tagName === 'BUTTON' && (e.key === ' ' || e.key === 'Enter')) return;
  if (['ArrowRight', 'ArrowDown', 'PageDown', ' ', 'Enter', 'MediaTrackNext'].includes(e.key)) { e.preventDefault(); knitControls.inc(); }
  else if (['ArrowLeft', 'ArrowUp', 'PageUp', 'MediaTrackPrevious'].includes(e.key)) { e.preventDefault(); knitControls.dec(); }
});


// Special moves worth explaining; plain knit and purl are left out.
const BASIC_MOVE = /^(k|p|k\d+|p\d+|st|sts|rs|ws|rep|knit|purl|k to end|p to end|tog|beg|rem|alt|cont|patt|foll|approx|as set|work even|rnd|rev|lh|rh|mc|cc)$/i;
const NOT_A_MOVE = /^(gauge|swatch|block|frog|tink|dk|worsted|lace|bulky|fingering|aran|yardage|skein|hank|wpi|garter|stockinette|ribbing|seed st|moss st|\* \.\.\. \*|\[ \])$/i;
const MOVE_KIND = [
  [/^kfbf$/i, 'Increase', '+2 sts'],
  [/^(m1|m1l|m1r|m1p|m1lp|m1rp|kfb|pfb|yo|inc)$/i, 'Increase', '+1 st'],
  [/^(k3tog|sssk|sk2p|cdd|p3tog)$/i, 'Decrease', '−2 sts'],
  [/^(k2tog|ssk|ssp|p2tog|p2tog tbl|k2tog tbl|dec|skp)$/i, 'Decrease', '−1 st'],
];
const escRe = t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// "ssk · Slip, Slip, Knit", but just "Kitchener Stitch" when the name already starts with the term.
const moveTitle = m => (m.name && m.name.toLowerCase().startsWith(m.abbr.toLowerCase())
  ? [h('b', {}, m.name)] : [h('b', {}, m.abbr), m.name ? h('span', { class: 'move-name' }, m.name) : null]);

function movesIn(it) {
  const text = `${it.original || ''} ${it.highlight || ''} ${it.plain || ''}`;
  const found = new Map();
  for (const a of it.abbreviations || []) if (a?.abbr) found.set(a.abbr.trim().toLowerCase(), { abbr: a.abbr.trim(), meaning: a.meaning });
  // Fill gaps from the glossary when the AI didn't list a move that the pattern line uses.
  for (const g of GLOSSARY) {
    const k = g.abbr.toLowerCase();
    if (found.has(k) || BASIC_MOVE.test(g.abbr) || NOT_A_MOVE.test(g.abbr)) continue;
    if (new RegExp(`(?<![\\p{L}\\d])${escRe(g.abbr)}(?![\\p{L}\\d])`, 'iu').test(text)) found.set(k, { abbr: g.abbr, meaning: g.desc });
  }
  const low = text.toLowerCase();
  const pos = m => { const i = low.indexOf(m.abbr.toLowerCase()); return i === -1 ? Infinity : i; };
  return [...found.values()].filter(m => !BASIC_MOVE.test(m.abbr) && !NOT_A_MOVE.test(m.abbr)).sort((a, b) => pos(a) - pos(b)).map(m => {
    const kind = MOVE_KIND.find(([re]) => re.test(m.abbr));
    const g = GLOSSARY.find(x => x.abbr.toLowerCase() === m.abbr.toLowerCase());
    return { ...m, name: g && g.name.toLowerCase() !== m.abbr.toLowerCase() ? g.name : '', kind: kind?.[1] || 'Technique', delta: kind?.[2] || '', meaning: m.meaning || g?.desc || '' };
  });
}

// Repeated rows are shown together as one step; everything else is one instruction per step.
function stepGroups(p, s) {
  const list = s.instructions || [];
  const plan = repeatPlan(p, s);
  const grouped = new Set(plan?.idxs?.length ? [...plan.idxs, plan.at] : []);
  const groups = [];
  list.forEach((_, i) => {
    if (!grouped.has(i)) groups.push({ idxs: [i] });
    else if (i === plan.idxs[0]) groups.push({ idxs: plan.idxs, repeatIdx: plan.at });
    else if (i === plan.at && !plan.idxs.length) groups.push({ idxs: [i] });
  });
  return { groups, plan };
}
const currentGroup = (groups, s) => {
  const cur = s.currentStep || 0;
  const gi = groups.findIndex(g => g.idxs.includes(cur) || g.repeatIdx === cur);
  return gi === -1 ? 0 : gi;
};

// ── Stitch maths for a row ──────────────────────────────────────────────────
// Turns "K4, m1r, sl1wyib, k until 5 sts rem, sl1wyib, m1l, k4" into the knitter's real
// numbers. Each move uses up and makes stitches; "k until N sts rem" takes what's left.
const MOVE_STS = [
  [/^kfbf$/, 1, 3], [/^(kfb|pfb)$/, 1, 2],
  [/^(m1|m1l|m1r|m1p|m1lp|m1rp|m1pl|m1pr|yo|yfwd|inc)$/, 0, 1],
  [/^(k3tog|p3tog|sssk|sk2p|s2kp|cdd)$/, 3, 1],
  [/^(k2tog|p2tog|ssk|ssp|skp|k2togtbl|p2togtbl|dec)$/, 2, 1],
  [/^(sl|sl1|s1|sl1k|sl1p|sl1kw|sl1pw|sl1wyib|sl1wyif)$/, 1, 1],
];
function parseMove(t) {
  const low = t.toLowerCase().trim();
  let m = low.match(/^([kp])\s+(?:until|to)\s+(?:the\s+)?(?:last\s+)?(\d+)\s*(?:sts?|stitch(?:es)?)\b/);
  if (m && /until|last|rem/.test(low)) return { rest: Number(m[2]), stitch: m[1] };
  if ((m = low.match(/^([kp])\s+(?:to (?:the )?end|across|all(?: sts| stitches)?)\b/))) return { rest: 0, stitch: m[1] };
  if ((m = low.match(/^([kp])(\d+)\b/))) return { consume: Number(m[2]), produce: Number(m[2]), label: t.trim().split(/\s+/)[0] };
  const word = low.split(/\s+/)[0].replace(/[^a-z0-9]/g, '');
  for (const [re, c, pr] of MOVE_STS) if (re.test(word)) return { consume: c, produce: pr, label: t.trim().split(/\s+/)[0] };
  return null;
}
// Stitches gained or lost in a row, even when the starting count isn't known.
function rowDelta(text) {
  const body = String(text || '').replace(/^[^:]*:\s*/, '').replace(/[.\s]+$/, '');
  const toks = body.split(/,\s*/).filter(Boolean).map(parseMove);
  if (!toks.length || toks.some(x => !x)) return null;
  return toks.reduce((a, x) => a + (x.rest != null ? 0 : x.produce - x.consume), 0);
}

function rowMath(text, before) {
  if (!Number.isFinite(before)) return null;
  const body = String(text || '').replace(/^[^:]*:\s*/, '').replace(/[.\s]+$/, '');
  const toks = body.split(/,\s*/).filter(Boolean).map(parseMove);
  if (!toks.length || toks.some(x => !x) || toks.filter(x => x.rest != null).length > 1) return null;
  const ri = toks.findIndex(x => x.rest != null);
  const used = list => list.reduce((a, x) => a + (x.consume || 0), 0);
  if (ri !== -1) {
    const rest = toks[ri];
    if (rest.rest !== used(toks.slice(ri + 1))) return null; // "until 5 sts rem" must match what follows
    const middle = before - used(toks.slice(0, ri)) - rest.rest;
    if (middle < 0) return null;
    Object.assign(rest, { consume: middle, produce: middle, label: `${rest.stitch}${middle}` });
  } else if (used(toks) !== before) return null;
  return { parts: toks.map(x => x.label), toks, before, after: toks.reduce((a, x) => a + x.produce, 0) };
}

// Stitches at the start of the part: the previous part's end count, or this part's cast-on.
// The part opens with a fresh cast-on or pick-up (a new piece), rather than carrying on from the last part.
function startsNew(p, s) {
  const first = (s.instructions || [])[0];
  if (!first || rowLabelOf(first)) return null;
  const t = first.original || '';
  if (!/cast on|\bco\b|pick(?:ing)? up/i.test(t) || /until|\brem\b|m1|\bk2tog|\bssk/i.test(t)) return null;
  const run = [...(t.match(SIZE_RUN) || [])].find(r => isSizeRun(r)) || t.match(/(?:cast on|pick up(?: and knit)?)\s+(\d+)/i)?.[1];
  return run ? pickForSize(p, String(run)) : null;
}

function stitchStart(p, s, depth = 0) {
  const secs = p.guide.sections, prev = secs[secs.indexOf(s) - 1];
  const fresh = startsNew(p, s);
  if (fresh) return fresh;
  if (prev?.endStitchCount) { const v = pickForSize(p, String(prev.endStitchCount).match(SIZE_RUN)?.[0] || prev.endStitchCount); if (v) return v; }
  // Otherwise carry the count on from the end of the previous part, if it can be worked out.
  if (prev && depth < 30) {
    const end = partTarget(p, prev);
    const v = end ? stitchesBefore(p, prev, end + 1, depth + 1) : null;
    if (Number.isFinite(v)) return v;
  }
  for (const it of s.instructions || []) {
    if (rowLabelOf(it) || !/cast on|\bco\b/i.test(it.original || '')) continue;
    const run = [...(it.original.match(SIZE_RUN) || [])].find(r => isSizeRun(r)) || it.original.match(/cast on\s+(\d+)/i)?.[1];
    const v = run ? pickForSize(p, String(run)) : null;
    if (v) return v;
  }
  return null;
}
// A pattern row's text as it applies to row n of the part, with grown edge numbers.
function rowTextFor(plan, it, n) {
  const text = it.original || it.highlight || '';
  const label = rowLabelOf(it);
  const shift = plan?.grow && label ? n - label : 0;
  if (!shift) return text;
  return text
    .replace(/^(\s*(?:rows?|rnds?|rounds?)\s*)\d+/i, `$1${n}`)
    .replace(/(:\s*[kp])(\d+)/i, (_, a, d) => a + (Number(d) + shift))
    .replace(/((?:until|last)\s+)(\d+)/i, (_, a, d) => a + (Number(d) + shift))
    .replace(/([kp])(\d+)(\.?\s*)$/i, (_, a, d, e) => a + (Number(d) + shift) + e);
}

function stitchesBefore(p, s, n, depth = 0) {
  let st = stitchStart(p, s, depth), r0 = 1;
  if (s.stitchFix && s.stitchFix.row <= n) { st = s.stitchFix.count; r0 = s.stitchFix.row; }
  if (!Number.isFinite(st)) return null;
  const plan = repeatPlan(p, s), list = s.instructions || [];
  for (let r = r0; r < n; r++) {
    const label = rowPosition(plan, r).label;
    const i = plan?.idxs?.find(x => plan.labels[x] === label) ?? list.findIndex(it => rowLabelOf(it) === label);
    const m = i >= 0 ? rowMath(rowTextFor(plan, list[i], r), st) : null;
    if (!m) return null;
    st = m.after;
  }
  return st;
}
function fixCount(p, s, n) {
  const input = h('input', { type: 'number', inputmode: 'numeric', min: '1', placeholder: 'e.g. 45' });
  openSheet('How many stitches do you have?', h('p', { class: 'hint muted', style: 'margin:0' }, `Count the stitches on your needle now, before row ${n}. The app will carry on from your number.`),
    h('div', { class: 'form' }, field('Stitches now', input), h('button', { class: 'btn primary wide', onclick: () => {
      const v = Number(input.value);
      if (!(v > 0)) { input.focus(); return; }
      s.stitchFix = { row: n, count: v }; p.updatedAt = now(); save(); closeSheet(); render();
    } }, 'Use my count')));
}
// ── Marker view ─────────────────────────────────────────────────────────────
// Shaping worked at both edges reads more simply with a marker on each side of the middle:
// "purl to marker, m1lp, slip marker, purl 33, slip marker, m1rp, purl to end".
const isIncrease = x => x.rest == null && x.produce > x.consume;
const isEdgeCount = x => x && x.rest == null && /^[kp]\d+$/i.test(x.label || '');
function markerize(m) {
  const t = m?.toks;
  if (!t || t.length < 3 || !isEdgeCount(t[0]) || !isEdgeCount(t[t.length - 1])) return null;
  let a = 1, b = t.length - 1;
  while (a < b && isIncrease(t[a])) a++;
  while (b - 1 >= a && isIncrease(t[b - 1])) b--;
  const lead = t.slice(1, a), trail = t.slice(b, t.length - 1), middle = t.slice(a, b);
  if (!lead.length && !trail.length) return null;
  const verb = /^k/i.test(t[0].label) ? 'knit' : 'purl';
  const say = x => (x.rest != null || /^[kp]\d+$/i.test(x.label) ? `${/^k/i.test(x.label) ? 'knit' : 'purl'} ${x.label.slice(1)}` : x.label);
  const parts = [`${verb} to marker`, ...lead.map(say), 'slip marker', ...middle.map(say), 'slip marker', ...trail.map(say), `${verb} to end`];
  return { text: parts.join(', ').replace(/^./, c => c.toUpperCase()) + '.', middle: middle.reduce((s2, x) => s2 + x.consume, 0) };
}
const sideOf = it => (/\(\s*RS\s*\)/i.test(it?.original || '') ? 'RS' : /\(\s*WS\s*\)/i.test(it?.original || '') ? 'WS' : null);

function markerView(p, s, plan, g, n, pos) {
  const list = s.instructions || [];
  const blockEnd = plan.times ? plan.from + plan.block * plan.times - 1 : null;
  // One recipe per side, taken from the first row of that side in the repeat, at its own stitch count.
  const recipes = {};
  for (const i of g.idxs) {
    const side = sideOf(list[i]);
    if (!side || recipes[side]) continue;
    const label = rowLabelOf(list[i]);
    const r = markerize(rowMath(rowTextFor(plan, list[i], label), stitchesBefore(p, s, label)));
    if (r) recipes[side] = r;
  }
  if (!Object.keys(recipes).length) return null;
  const inBlock = pos.repeat != null;
  const curSide = inBlock ? sideOf(list[g.idxs.find(i => rowLabelOf(list[i]) === pos.label)]) : null;
  const middle = Object.values(recipes)[0].middle;
  const after = r => stitchesBefore(p, s, r + 1);
  const left = inBlock && blockEnd ? blockEnd - n + 1 : null;
  const nowAfter = inBlock ? after(n) : null;
  const split = total => (Number.isFinite(total) && (total - middle) % 2 === 0 ? ` (${(total - middle) / 2} · ${middle} · ${(total - middle) / 2})` : '');
  return h('div', { class: 'marker-view' },
    h('p', { class: 'hint small', style: 'margin:0' }, `A marker on each side of the middle ${middle} stitches. Increases go on the outside of the markers, so the markers never move.`),
    ['RS', 'WS'].filter(x => recipes[x]).map(side => h('div', { class: `recipe${side === curSide ? ' now' : ''}` },
      h('span', { class: 'step-label' }, side === 'RS' ? 'Right-side rows' : 'Wrong-side rows', side === curSide ? ' · this row' : ''),
      h('p', {}, recipes[side].text))),
    inBlock ? h('div', { class: 'recipe-status' },
      h('p', {}, `Row ${n}`, left != null ? (left === 1 ? ' · the last row of this shaping' : ` · ${left} rows to go, counting this one`) : ''),
      Number.isFinite(nowAfter) ? h('p', {}, 'After this row: ', h('b', {}, `${nowAfter} sts`), split(nowAfter),
        h('button', { class: 'link-btn muted', style: 'margin-left:10px', onclick: () => fixCount(p, s, n) }, 'My count is different')) : null) : null,
    null);
}

// ── Row by row ──────────────────────────────────────────────────────────────
// Every row of a shaping part with what to do in the knitter's numbers and the stitch count
// after it. Parts where nothing changes (plain stockinette) don't get one.
// ── Shape of the knitting ───────────────────────────────────────────────────
// Drawn only from the row instructions and stitch counts, never guessed: if any row can't be
// worked out exactly, nothing is drawn.
function gaugeOf(p) {
  const t = `${p.pattern?.gauge || ''} ${p.patternText || ''}`;
  const m = t.match(/(\d+(?:[.,]\d+)?)\s*(?:sts?|stitches)\s*(?:x|×|and|&|,|by)\s*(\d+(?:[.,]\d+)?)\s*(?:rows|rnds|rounds)[^.]{0,40}?10\s*(?:x\s*10\s*)?cm/i)
    || t.match(/10\s*(?:x\s*10\s*)?cm[^.]{0,30}?(\d+(?:[.,]\d+)?)\s*(?:sts?|stitches)\s*(?:x|×|and|&|,|by)\s*(\d+(?:[.,]\d+)?)\s*(?:rows|rnds|rounds)/i);
  if (!m) return null;
  const sts = parseFloat(m[1].replace(',', '.')), rows = parseFloat(m[2].replace(',', '.'));
  return sts > 0 && rows > 0 ? { sts, rows } : null;
}

function partShape(p, s) {
  const list = s.instructions || [];
  const plan = repeatPlan(p, s);
  const total = partTarget(p, s) || Math.max(0, ...list.map(rowLabelOf).filter(Boolean));
  let st = stitchStart(p, s);
  if (!total || total > 400 || !Number.isFinite(st)) return null;
  const round = /round|rnd/i.test(s.progress?.label || '');
  const start = st;
  let L = 0, R = st;
  const rows = [];
  for (let r = 1; r <= total; r++) {
    if (s.stitchFix?.row === r) { const d = s.stitchFix.count - st; R += d; st = s.stitchFix.count; }
    const label = rowPosition(plan, r).label;
    const idx = plan?.idxs?.find(x => plan.labels[x] === label) ?? list.findIndex(it => rowLabelOf(it) === label);
    const it = list[idx];
    if (!it) return null;
    const m = rowMath(rowTextFor(plan, it, r), st);
    if (!m) return null;
    // Where along the row each increase or decrease sits decides which edge moves.
    const side = round ? null : sideOf(it);
    let pos = 0, first = 0, last = 0;
    m.toks.forEach(x => {
      const d = (x.produce || 0) - (x.consume || 0);
      const f = st ? (pos + (x.consume || 0) / 2) / st : 0.5;
      pos += x.consume || 0;
      if (!d) return;
      if (!side || (f > 0.34 && f < 0.66)) { first += d / 2; last += d / 2; } else if (f <= 0.34) first += d; else last += d;
    });
    // Seen from the right side: a RS row starts at the right edge, a WS row at the left.
    if (side === 'WS') { L -= first; R += last; } else { R += first; L -= last; }
    st = m.after;
    rows.push({ L, R, n: st });
  }
  return { start, rows, end: st, total };
}

// The piece this part belongs to: earlier parts that flow straight into it, then this one.
function pieceShape(p, s) {
  const secs = p.guide.sections;
  const parts = [];
  let cur = s;
  for (let k = 0; cur && k < 8; k++) {
    const sh = partShape(p, cur);
    if (!sh) { if (cur === s) return null; break; }
    parts.unshift({ s: cur, sh });
    if (startsNew(p, cur)) break;
    const prev = secs[secs.indexOf(cur) - 1];
    const prevSh = prev && partShape(p, prev);
    if (!prevSh || prevSh.end !== sh.start) break;
    cur = prev;
  }
  let off = 0;
  parts.forEach((x, i) => {
    if (i) { const pr = parts[i - 1].sh.rows; off = pr[pr.length - 1].L; }
    x.off = off;
  });
  return parts;
}

function shapeView(p, s) {
  const parts = pieceShape(p, s);
  if (!parts) return null;
  const g = gaugeOf(p);
  const stW = 10 / (g?.sts || 20), rowH = 10 / (g?.rows || 28);
  const flip = !!p.shapeFlip; // false: as it hangs from your needle (first row at the bottom)
  const allRows = parts.reduce((a, x) => a + x.sh.total, 0);
  const xs = parts.flatMap(x => [x.off, x.off + x.sh.start, ...x.sh.rows.flatMap(r => [x.off + r.L, x.off + r.R])]);
  const minX = Math.min(...xs), maxX = Math.max(...xs);
  const W = (maxX - minX) * stW, H = allRows * rowH;
  const pad = Math.max(W, H) * 0.08, fs = Math.max(W, H) / 26;
  const X = v => (v - minX) * stW;
  const Y = r => (flip ? r * rowH : H - r * rowH);
  const n = Math.min(s.currentProgress || 0, parts[parts.length - 1].sh.total);
  const NS = 'http://www.w3.org/2000/svg';
  const el = (tag, attrs, text) => { const e = document.createElementNS(NS, tag); Object.entries(attrs).forEach(([k, v]) => e.setAttribute(k, v)); if (text != null) e.textContent = text; return e; };
  const svg = el('svg', { viewBox: `${-pad * 2.2} ${-pad} ${W + pad * 4.4} ${H + pad * 2}`, class: 'shape-svg', role: 'img' });
  let r0 = 0;
  const outline = (x, upto) => {
    const pts = [[x.off, r0], ...x.sh.rows.slice(0, upto).map((r, i) => [x.off + r.L, r0 + i + 1])];
    const right = [[x.off + x.sh.start, r0], ...x.sh.rows.slice(0, upto).map((r, i) => [x.off + r.R, r0 + i + 1])];
    return [...pts, ...right.reverse()].map(([a, b]) => `${X(a).toFixed(2)},${Y(b).toFixed(2)}`).join(' ');
  };
  parts.forEach(x => {
    const now = x.s === s;
    svg.append(el('polygon', { points: outline(x, x.sh.total), class: now ? 'sh-now' : 'sh-before' }));
    if (now && n) svg.append(el('polygon', { points: outline(x, n), class: 'sh-done' }));
    if (now) {
      const rr = Math.min(n, x.sh.total - 1), row = x.sh.rows[rr] || x.sh.rows[0];
      const prevRow = rr ? x.sh.rows[rr - 1] : { L: 0, R: x.sh.start };
      const y = Y(r0 + rr + 0.5);
      svg.append(el('line', { x1: X(x.off + Math.min(row.L, prevRow.L)) - pad * 0.3, x2: X(x.off + Math.max(row.R, prevRow.R)) + pad * 0.3, y1: y, y2: y, class: 'sh-row' }));
      // Stitch counts at the start and end of this part, in the margin.
      const yS = Y(r0), yE = Y(r0 + x.sh.total);
      svg.append(el('text', { x: X(x.off + x.sh.start) + pad * 0.4, y: yS + (flip ? -fs * 0.3 : fs * 1.1), 'font-size': fs, class: 'sh-lab' }, `${x.sh.start} sts`));
      svg.append(el('text', { x: X(x.off + x.sh.rows[x.sh.rows.length - 1].R) + pad * 0.4, y: yE + (flip ? fs * 1.1 : -fs * 0.3), 'font-size': fs, class: 'sh-lab' }, `${x.sh.end} sts`));
    }
    r0 += x.sh.total;
  });
  const me = parts[parts.length - 1];
  const widest = Math.max(me.sh.start, ...me.sh.rows.map(r => r.R - r.L));
  const endWant = s.endStitchCount ? stsForSize(p, s.endStitchCount) : null;
  const gap = endWant && parseInt(endWant, 10) !== me.sh.end;
  const box = h('details', { class: 'count-table shape-view', open: !!ui.shapeOpen },
    h('summary', {}, 'Shape of this piece'),
    h('div', { class: 'shape-wrap' }, svg),
    h('p', { class: 'small muted', style: 'margin:4px 0 0' },
      `${flip ? 'As it’s worn: first row at the top.' : 'As it hangs from your needle: first row at the bottom, right side facing you.'} `,
      'Blue: this part, shaded up to your row. Grey: the parts before it. ',
      g ? `About ${(widest * stW).toFixed(0)} cm wide and ${(me.sh.total * rowH).toFixed(1)} cm long at ${g.sts} sts × ${g.rows} rows per 10 cm.` : 'Proportions are approximate: no gauge found in the pattern.'),
    gap ? h('p', { class: 'small', style: 'margin:4px 0 0' }, `The pattern says this part ends with ${endWant}; the drawing stops at ${me.sh.end} sts after the counted rows. The steps after them (such as a cast-on) aren’t drawn.`) : null,
    h('button', { class: 'link-btn', onclick: () => { p.shapeFlip = !p.shapeFlip; save(); render(); } }, flip ? 'Show as it hangs from the needle' : 'Show as it’s worn (turn upside down)'));
  box.addEventListener('toggle', () => { ui.shapeOpen = box.open; });
  return box;
}

function rowTable(p, s) {
  const list = s.instructions || [];
  const plan = repeatPlan(p, s);
  const total = partTarget(p, s) || Math.max(0, ...list.map(rowLabelOf).filter(Boolean));
  if (!total || total > 400) return null;
  const n = (s.currentProgress || 0) + 1;
  let st = stitchStart(p, s);
  const rows = [];
  for (let r = 1; r <= total; r++) {
    if (s.stitchFix?.row === r) st = s.stitchFix.count;
    const label = rowPosition(plan, r).label;
    const idx = plan?.idxs?.find(x => plan.labels[x] === label) ?? list.findIndex(it => rowLabelOf(it) === label);
    const it = list[idx];
    if (!it) { rows.push({ r }); st = NaN; continue; }
    const text = rowTextFor(plan, it, r);
    const m = rowMath(text, st);
    rows.push({ r, side: sideOf(it), what: m ? m.parts.join(' · ') : text.replace(/^[^:]*:\s*/, ''), change: m ? m.after - m.before : rowDelta(text), after: m?.after });
    st = m ? m.after : NaN;
  }
  if (!rows.some(x => x.change)) return null;
  const sign = c => (c > 0 ? `+${c}` : c < 0 ? `−${-c}` : '');
  const table = h('details', { class: 'count-table row-table', open: !!ui.rowTableOpen },
    h('summary', {}, `Row by row (${total} rows)`),
    h('div', { class: 'scroll' }, h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, 'Row'), h('th', {}, 'Side'), h('th', {}, 'What to do'), h('th', {}, 'Change'), h('th', {}, 'After'))),
      h('tbody', {}, rows.map(x => h('tr', { class: `${x.r === n ? 'now' : ''}${x.r < n ? ' done' : ''}` },
        h('td', {}, String(x.r)), h('td', {}, x.side || ''), h('td', { class: 'what' }, x.what || '–'),
        h('td', { class: x.change > 0 ? 'up' : x.change < 0 ? 'down' : '' }, sign(x.change)),
        h('td', {}, Number.isFinite(x.after) ? `${x.after} sts` : '–')))))));
  table.addEventListener('toggle', () => {
    ui.rowTableOpen = table.open;
    if (table.open) requestAnimationFrame(() => table.querySelector('tr.now')?.scrollIntoView({ block: 'nearest' }));
  });
  return table;
}

function stitchLine(p, s, it, n) {
  const before = stitchesBefore(p, s, n);
  const m = rowMath(rowTextFor(repeatPlan(p, s), it, n), before);
  if (!m) return null;
  return h('div', { class: 'sts-line' },
    h('p', { class: 'sts-parts' }, m.parts.map((x, k) => [k ? h('span', { class: 'sts-dot' }, ' · ') : null, /^[kp]\d+$/i.test(x) ? h('b', {}, x) : x])),
    h('p', { class: 'sts-count' }, `${m.before} sts before this row → ${m.after} after`,
      h('button', { class: 'link-btn muted', onclick: () => fixCount(p, s, n) }, 'My count is different')));
}

function watchRowFor(p, s, moves) {
  const withVids = moves.map(m => ({ m, v: videosFor(p, m, s) })).map(x => ({ m: x.m, vids: [...x.v.designer, ...x.v.mine] })).filter(x => x.vids.length);
  const partOnly = partVideos(p, s).filter(isTutorial).filter(v => !withVids.some(x => x.vids.includes(v)));
  return withVids.length || partOnly.length ? h('div', { class: 'watch-row' }, h('span', { class: 'step-label' }, 'Watch how'),
    h('div', { class: 'watch-btns' },
      withVids.map(x => h('button', { class: 'watch-btn', onclick: () => playVideos(`Videos for ${x.m.name || x.m.abbr}`, x.vids, x.m) }, icon('play'), x.m.name || x.m.abbr)),
      partOnly.map(v => h('button', { class: 'watch-btn', onclick: () => watchVideo(v) }, icon('play'), v.title)))) : null;
}
function movesFor(p, s, moves) {
  return moves.length ? h('div', { class: 'moves' }, h('span', { class: 'step-label' }, 'How to work the moves'),
    moves.map(m => h('div', { class: 'move' },
      h('div', { class: 'move-head' }, ...moveTitle(m),
        h('span', { class: `move-kind k-${m.kind.toLowerCase()}` }, m.delta ? `${m.kind.toLowerCase()} ${m.delta}` : m.kind.toLowerCase())),
      m.meaning ? h('p', {}, m.meaning) : null,
      videoLinks(p, m, s)))) : null;
}
function patternLabelRow(p, s, i) {
  return h('div', { class: 'step-label-row' }, h('span', { class: 'step-label' }, 'Pattern'),
    h('span', { class: 'label-btns' },
      sizeCountOf(p) ? h('button', { class: 'link-btn muted', onclick: () => sizePicker(p) }, sizeLabel(p)) : null,
      hasPattern(p) ? h('button', { class: 'link-btn', onclick: () => viewPattern(p, { sectionId: s.id, step: i }) }, 'Show in pattern') : null));
}

function instrCard(p, s, move) {
  const list = s.instructions || [];
  if (s._loading) return h('div', { class: 'step' }, h('div', { class: 'spinner' }), h('p', { class: 'hint', style: 'text-align:center' }, 'Writing out this part…'));
  if (!list.length) return h('div', { class: 'step' },
    h('p', { style: 'margin:0' }, s.loadError ? `The instructions for this part didn’t load: ${s.loadError}` : 'The instructions for this part didn’t load.'),
    h('button', { class: 'btn primary', onclick: () => retrySection(p, s) }, 'Try again'));
  const unit = s.progress?.label || 'rows';
  const { groups, plan } = stepGroups(p, s);
  const gi = currentGroup(groups, s), g = groups[gi];
  const n = (s.currentProgress || 0) + 1;
  const pos = rowPosition(plan, n);
  const grouped = g.repeatIdx != null;
  const unitCap = `${unit[0].toUpperCase()}${unit.slice(1)}`;
  let body;
  if (grouped) {
    // All the repeated rows on one screen; the one being worked is highlighted.
    const inBlock = pos.repeat != null;
    const curIdx = inBlock ? g.idxs.find(i => rowLabelOf(list[i]) === pos.label) : null;
    const moves = [];
    g.idxs.forEach(i => movesIn(list[i]).forEach(m => { if (!moves.some(x => x.abbr.toLowerCase() === m.abbr.toLowerCase())) moves.push(m); }));
    const markers = ui.patternRows ? null : markerView(p, s, plan, g, n, pos);
    body = [
      h('p', { class: 'group-title' }, `${unitCap} ${plan.from}–${plan.to}`, plan.times ? ` · ${plan.times} times` : ' · repeat', plan.grow ? ' · edges grow 1 each row' : '',
        inBlock ? h('span', { class: 'group-rep' }, ` · now repeat ${pos.repeat}${plan.times ? ` of ${plan.times}` : ''}`) : null),
      markers || ui.patternRows ? h('div', { class: 'row-btns' }, h('button', { class: 'link-btn', onclick: () => { ui.patternRows = !ui.patternRows; render(); } },
        ui.patternRows ? 'Show with markers' : 'Show the pattern’s rows')) : null,
      markers || h('div', { class: 'step-pattern' }, patternLabelRow(p, s, g.idxs[0]),
        g.idxs.map(i => {
          const it = list[i], now = i === curIdx;
          // With growing edges, show each row as it is in this repeat (Row 9: K10 …), not the first one.
          const rowN = inBlock && plan.grow ? n - (pos.label - rowLabelOf(it)) : null;
          return h('div', { class: `g-row${now ? ' now' : ''}` },
            h('p', {}, sized(p, rowN ? rowTextFor(plan, it, rowN) : (it.original || it.highlight || it.plain))),
            now && it.plain && it.plain !== it.original ? h('p', { class: 'step-summary' }, sized(p, it.plain)) : null,
            now ? stitchLine(p, s, it, n) : null,
            now && it.stitchCount ? h('p', { class: 'count-line' }, 'Stitch count after this row: ', countFor(p, it.stitchCount)) : null);
        }),
        h('p', { class: 'g-repeat' }, sized(p, list[g.repeatIdx].original || ''))),
      watchRowFor(p, s, moves),
      movesFor(p, s, moves),
    ];
  } else {
    const i = g.idxs[0], it = list[i];
    const pat = it.original || it.highlight || '';
    const moves = movesIn(it);
    const isNow = rowLabelOf(it) != null && rowLabelOf(it) === pos.label;
    body = [
      it.plain && it.plain !== pat ? h('p', { class: 'step-summary' }, sized(p, it.plain)) : null,
      pat ? h('div', { class: 'step-pattern' }, patternLabelRow(p, s, i), h('p', {}, sized(p, pat))) : null,
      isNow ? stitchLine(p, s, it, n) : null,
      watchRowFor(p, s, moves),
      it.stitchCount ? h('p', { class: 'count-line' }, 'Stitch count after this row: ', countFor(p, it.stitchCount)) : null,
      movesFor(p, s, moves),
    ];
  }
  const card = h('div', { class: 'step' },
    h('div', { class: 'step-top' }, h('span', {}, `Step ${gi + 1} of ${groups.length}`),
      s.progress?.type !== 'none' ? h('span', {}, stepPosition(p, s, unit)) : null),
    stepMods(p, s, g.idxs),
    ...body,
    rowTable(p, s),
    shapeView(p, s),
    groups.length > 1 ? h('div', { class: 'stepnav' },
      h('button', { class: 'nav-btn', disabled: gi === 0, onclick: () => move(-1) }, '← Previous'),
      h('button', { class: 'nav-btn primary', disabled: gi === groups.length - 1, onclick: () => move(1) }, 'Next step →')) : null);
  // Swipe the card sideways to change step.
  let x0 = null, y0 = 0;
  card.addEventListener('touchstart', e => { x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; }, { passive: true });
  card.addEventListener('touchend', e => {
    if (x0 == null) return;
    const dx = e.changedTouches[0].clientX - x0, dy = e.changedTouches[0].clientY - y0;
    x0 = null;
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) move(dx < 0 ? 1 : -1);
  }, { passive: true });
  return card;
}

// ── Modifications ───────────────────────────────────────────────────────────
// Changes the knitter makes to the pattern. They're shown on top of the pattern, never instead of it,
// and always tagged so it's clear what is the designer's and what is yours.
const modsFor = (p, s) => (p.mods || []).flatMap(m => (m.parts || []).filter(x => x.sectionId === s.id).map(part => ({ mod: m, part })));

function modBoxes(p, s) {
  const list = modsFor(p, s).filter(({ part }) => part.change);
  if (!list.length) return null;
  return h('div', { class: 'mods' }, list.map(({ mod, part }) => h('div', { class: 'mod-box' },
    h('span', { class: 'mod-label' }, 'Your modification · ', mod.title),
    h('p', {}, sized(p, part.change)))));
}

function stepMods(p, s, idxs) {
  const list = modsFor(p, s).flatMap(({ mod, part }) => (part.steps || []).filter(x => idxs.includes(x.step)).map(x => ({ mod, x })));
  if (!list.length) return null;
  return h('div', { class: 'mods' }, list.map(({ mod, x }) => h('div', { class: 'mod-box' },
    h('span', { class: 'mod-label' }, 'Modification · instead of this step'),
    h('p', {}, sized(p, x.instead)),
    h('p', { class: 'mod-from' }, 'From “', mod.title, '”. The pattern’s own wording is below.'))));
}

function modCard(p, m, { preview = false } = {}) {
  const secs = p.guide?.sections || [];
  return h('div', { class: 'card mod-card' },
    h('span', { class: 'mod-tag' }, preview ? 'Suggested modification' : 'Modification'),
    h('h3', {}, m.title),
    m.wish ? h('p', { class: 'muted small' }, 'You asked: “', m.wish, '”') : null,
    m.summary ? h('p', {}, m.summary) : null,
    m.now ? h('div', { class: 'note v-safe' }, h('span', { class: 'nl' }, 'Where you are now'), h('p', {}, m.now)) : null,
    m.materials ? h('div', { class: 'note' }, h('span', { class: 'nl' }, 'You’ll need'), h('p', {}, m.materials)) : null,
    m.questions?.length ? h('div', { class: 'note v-caution' }, h('span', { class: 'nl' }, 'To decide'), h('ul', {}, m.questions.map(q => h('li', {}, q)))) : null,
    (m.parts || []).map(x => {
      const sec = secs.find(y => y.id === x.sectionId);
      if (!sec) return null;
      return h('div', { class: 'mod-part' },
        h('b', {}, `Part ${secs.indexOf(sec) + 1}: ${sec.title}`),
        x.change ? h('p', {}, sized(p, x.change)) : null,
        (x.steps || []).map(y => h('p', { class: 'small' }, h('span', { class: 'muted' }, `Step ${y.step + 1}: `), sized(p, y.instead))));
    }));
}

function modsSheet(p) {
  const secs = p.guide?.sections || [];
  const cur = secs.find(x => x.id === p.guide.currentId) || secs[0];
  const ta = h('textarea', { class: 'notes', style: 'min-height:90px', placeholder: 'What do you want to do differently? E.g. “Zip only down to the chest, then knit the body in the round.”' });
  const out = h('div', {});
  const pick = h('select', {}, secs.map((x, i) => h('option', { value: x.id, selected: x === cur }, `Part ${i + 1}: ${x.title}`)));
  const paint = () => {
    out.replaceChildren(...(p.mods || []).map(m => h('div', {}, modCard(p, m),
      h('div', { class: 'row-btns' }, h('button', { class: 'btn small', onclick: () => {
        if (!confirm(`Remove the modification “${m.title}”? The pattern itself isn’t changed.`)) return;
        p.mods = p.mods.filter(x => x !== m); save(); paint(); render();
      } }, 'Remove')))));
  };
  const planIt = async btn => {
    const wish = ta.value.trim(); if (!wish) { ta.focus(); return; }
    btn.disabled = true; btn.textContent = 'Working it out…';
    try {
      const m = { id: uid(), wish, ts: Date.now(), ...(await AI.planModification(p, wish)) };
      const keep = h('button', { class: 'btn primary', onclick: () => { (p.mods ||= []).push(m); save(); ta.value = ''; paint(); render(); toast('Added. Changed parts are tagged “Modified”.'); } }, 'Add to my pattern');
      out.prepend(h('div', {}, modCard(p, m, { preview: true }), h('div', { class: 'row-btns' }, keep,
        h('button', { class: 'btn', onclick: e => e.target.closest('div').parentElement.remove() }, 'Discard'))));
    } catch (e) { toast(e.message); }
    btn.disabled = false; btn.textContent = 'Plan it with AI';
  };
  const ownNote = () => {
    const wish = ta.value.trim(); if (!wish) { ta.focus(); return; }
    (p.mods ||= []).push({ id: uid(), title: wish.length > 60 ? wish.slice(0, 57) + '…' : wish, ts: Date.now(), parts: [{ sectionId: pick.value, change: wish, steps: [] }] });
    save(); ta.value = ''; paint(); render();
  };
  paint();
  openSheet('Changes to the pattern',
    h('p', { class: 'hint muted', style: 'margin:0' }, 'Anything you do differently from the designer. It’s shown in orange on the parts and steps it touches; the pattern’s own text stays as it is.'),
    ta,
    h('div', { class: 'row-btns' },
      h('button', { class: 'btn primary', onclick: e => planIt(e.target) }, 'Plan it with AI'),
      h('span', { class: 'muted small' }, 'or add it yourself to'), pick,
      h('button', { class: 'btn small', onclick: ownNote }, 'Add')),
    out);
}

const VERDICT = { safe: 'Fine to keep', caution: 'Your call', avoid: 'Better to fix' };
function notesBlock(p, s) {
  const notes = s.notes || [];
  const ta = h('textarea', { class: 'notes', style: 'min-height:70px', placeholder: 'A note, or a change you made: “I have 73 stitches instead of 71”' });
  const add = role => {
    const text = ta.value.trim(); if (!text) { ta.focus(); return; }
    if (role === 'ask') askAdvice(p, s, text);
    else { (s.notes ||= []).push({ id: uid(), role: 'user', text, ts: Date.now() }); save(); render(); }
  };
  return h('div', { class: 'card' }, h('h3', {}, 'Notes for this part'),
    notes.map(n => n.role === 'user'
      ? h('div', { class: 'note' }, h('span', { class: 'nl' }, 'Your note'), h('p', {}, n.text))
      : h('div', { class: `note v-${n.verdict || 'caution'}` }, h('span', { class: 'nl' }, VERDICT[n.verdict] || 'Advice'), h('p', {}, n.text),
        n.adjusted ? h('code', {}, n.adjusted) : null)),
    s._adjustLoading ? h('div', { class: 'note' }, h('p', {}, 'Thinking about your change…')) : null,
    ta,
    h('div', { class: 'row-btns' },
      h('button', { class: 'btn small', onclick: () => add('note') }, 'Save note'),
      h('button', { class: 'btn small primary', onclick: () => add('ask') }, 'Ask if it’s OK')));
}

async function askAdvice(p, s, text) {
  (s.notes ||= []).push({ id: uid(), role: 'user', text, ts: Date.now() });
  s._adjustLoading = true; save(); render();
  try {
    const r = await AI.adviseDeviation(p, s, text);
    s.notes.push({ id: uid(), role: 'ai', verdict: r.verdict, text: r.advice, adjusted: r.adjusted, ts: Date.now() });
  } catch (e) {
    s.notes.push({ id: uid(), role: 'ai', verdict: 'caution', text: `Couldn’t get advice: ${e.message}`, ts: Date.now() });
  }
  s._adjustLoading = false; save(); render();
}

async function retrySection(p, s) {
  const text = p.patternText || '';
  if (!text) { toast('No pattern text is saved for this project. Replace the pattern to read it again.'); return; }
  s._loading = true; render();
  try {
    const r = await AI.sectionInstructions(text, p.guide.sections, p.guide.sections.indexOf(s), p.guide.sizeChosen);
    Object.assign(s, { instructions: r.instructions, warnings: r.warnings, endStitchCount: r.endStitchCount, plan: r.plan, totalRows: r.totalRows }); delete s.loadError;
  } catch (e) { s.loadError = e.message; toast(e.message); }
  s._loading = false; save(); render();
}

// ── Pattern import wizard ───────────────────────────────────────────────────
function progressView(title) {
  const status = h('p', { style: 'margin:0;text-align:center;font-weight:600' }, 'Starting…');
  const sub = h('p', { class: 'hint muted', style: 'margin:0;text-align:center' });
  const fill = h('i');
  openSheet(title, h('div', { class: 'spinner' }), status, h('div', { class: 'progress' }, fill), sub,
    h('p', { class: 'hint muted small', style: 'margin:0;text-align:center' }, 'Keep the app open while this runs. It can take a few minutes for a long pattern.'));
  lockSheet(true);
  return {
    set(msg, pct, detail) { status.textContent = msg; if (pct != null) fill.style.width = `${pct}%`; sub.textContent = detail || ''; },
  };
}

function wizardError(p, msg) {
  lockSheet(false);
  openSheet('Something went wrong', h('div', { class: 'error' }, msg),
    h('button', { class: 'btn primary', onclick: () => openWizard(p) }, 'Start again'));
}

function openWizard(p) {
  if (!AI.getKey()) {
    openSheet('Add your AI key first', h('p', { style: 'margin:0' }, 'Reading patterns uses AI through OpenRouter with your own key. Add it in Settings, then try again.'),
      h('button', { class: 'btn primary', onclick: openSettings }, 'Open settings'));
    return;
  }
  const pdf = h('input', { type: 'file', accept: 'application/pdf' });
  const photos = h('input', { type: 'file', accept: 'image/*', multiple: true });
  pdf.addEventListener('change', () => pdf.files[0] && readPattern(p, async ui2 => {
    const blob = pdf.files[0];
    clearPatternFiles(p);
    p.pdfId = await putBlob(`pdf-${p.id}-${uid()}`, blob).catch(() => null);
    ui2.set('Reading the PDF…', 10);
    let text = await AI.pdfText(blob).catch(() => '');
    if (text.length < 200) {
      ui2.set('This PDF is a scan. Reading the pages as pictures…', 15);
      const imgs = await AI.pdfPageImages(blob);
      text = await AI.transcribeImages(imgs, (i, n) => ui2.set(`Reading page ${i} of ${n}…`, 15 + Math.round(i / n * 20)));
    }
    return text;
  }));
  photos.addEventListener('change', () => photos.files.length && readPattern(p, async ui2 => {
    const files = [...photos.files].slice(0, 10);
    const urls = [];
    clearPatternFiles(p);
    for (const f of files) {
      urls.push(await AI.fileToJpegDataUrl(f));
      try { p.patternPages.push((await storePhoto(f, 2200, `page-${p.id}-${uid()}`)).id); } catch { /* reading still works */ }
    }
    return AI.transcribeImages(urls, (i, n) => ui2.set(`Reading photo ${i} of ${n}…`, 10 + Math.round(i / n * 25)));
  }));
  openSheet('Add your pattern',
    h('p', { style: 'margin:0' }, 'The AI reads the whole pattern, asks which size you’re making, then writes out every part step by step.'),
    h('div', { class: 'choices' },
      h('label', { class: 'choice' }, h('div', {}, h('b', {}, 'PDF file'), h('small', {}, 'Works with scanned PDFs too')), pdf),
      h('label', { class: 'choice' }, h('div', {}, h('b', {}, 'Photos or screenshots'), h('small', {}, 'Up to 10 pages, in order')), photos),
      h('button', { class: 'choice', onclick: () => pasteStep(p) }, h('div', {}, h('b', {}, 'Paste the text'), h('small', {}, 'From a web page or an email')))));
}

function pasteStep(p) {
  const ta = h('textarea', { class: 'notes', style: 'min-height:220px', placeholder: 'Paste the full pattern here…' });
  openSheet('Paste the pattern', ta,
    h('button', { class: 'btn primary wide', onclick: () => {
      const text = ta.value.trim();
      if (text.length < 80) { ta.focus(); return; }
      readPattern(p, async () => { clearPatternFiles(p); p.patternSource = text.slice(0, 24000); return p.patternSource; });
    } }, 'Read pattern'));
}

function clearPatternFiles(p) {
  if (p.pdfId) delBlob(p.pdfId);
  (p.patternPages || []).forEach(id => delBlob(id));
  p.pdfId = null; p.patternPages = []; delete p.patternSource;
}

async function readPattern(p, getText) {
  const prog = progressView('Reading your pattern');
  pauseSync(true);
  try {
    const text = await getText(prog);
    if (!text || text.trim().length < 80) throw new Error('I couldn’t find any pattern text in that. Try photos of the pages instead.');
    p.patternText = text; save();
    prog.set('Looking at sizes and materials…', 45);
    const meta = await AI.analysePattern(text);
    if (meta.patternName && /^(new project|untitled)$/i.test(p.name)) p.name = meta.patternName;
    lockSheet(false);
    questionsStep(p, text, meta);
  } catch (e) { wizardError(p, e.message); } finally { pauseSync(false); }
}

function questionsStep(p, text, meta) {
  const answers = {};
  let sizePick = null;
  const m = meta.materials || {};
  const mats = [['Yarn', m.yarn], ['Needles', m.needles], ['Gauge', m.gauge]].filter(([, v]) => v);
  openSheet(meta.patternName || 'Your pattern',
    meta.description ? h('p', { style: 'margin:0' }, meta.description) : null,
    mats.length ? h('dl', { class: 'kv' }, mats.map(([k, v]) => [h('dt', {}, k), h('dd', {}, v)])) : null,
    (meta.questions || []).map(q => {
      if (q.type === 'choice' && q.options?.length) {
        const opts = h('div', { class: 'row-btns' });
        q.options.forEach(o => opts.append(h('button', { class: 'opt', onclick: e => {
          opts.querySelectorAll('.opt').forEach(b => b.classList.remove('on'));
          e.currentTarget.classList.add('on'); answers[q.id] = o;
          if (/size/i.test(`${q.id} ${q.question}`)) sizePick = { index: q.options.indexOf(o), labels: q.options };
        } }, o)));
        return h('div', { class: 'form' }, h('b', {}, q.question), opts);
      }
      const inp = h('input', { placeholder: 'Your answer' });
      inp.addEventListener('input', () => { answers[q.id] = inp.value; });
      return field(q.question, inp);
    }),
    personOf(p) ? h('button', { class: 'btn small', onclick: async e => {
      const btn = e.currentTarget; btn.disabled = true; btn.textContent = 'Reading the size chart…';
      try {
        const adv = await AI.recommendSize(text, personOf(p));
        p.sizeAdvice = { ...adv, forId: p.forId }; save();
        btn.replaceWith(h('div', { class: 'note v-safe' }, h('span', { class: 'nl' }, `Suggested for ${personOf(p).name}`),
          h('p', {}, h('b', {}, adv.size), adv.finished ? ` · ${adv.finished}` : '', adv.ease ? ` · ease ${adv.ease}` : ''), adv.why ? h('p', {}, adv.why) : null));
      } catch (err) { toast(err.message); btn.disabled = false; btn.textContent = `Suggest a size for ${personOf(p).name}`; }
    } }, `Suggest a size for ${personOf(p).name}`) : null,
    h('button', { class: 'btn primary wide', onclick: () => buildGuide(p, text, answers, sizePick) }, 'Write out my guide'));
}

async function buildGuide(p, text, answers, sizePick) {
  const prog = progressView('Writing your guide');
  pauseSync(true);
  try {
    prog.set('Mapping every part of the pattern…', 5);
    const plan = await AI.planSections(text, answers);
    if (sizePick && sizePick.index >= 0) { plan.sizeIndex = sizePick.index; plan.sizeLabels = sizePick.labels; }
    p.guide = plan; p.guide.currentId = plan.sections[0].id; save();
    const n = plan.sections.length;
    let failed = 0;
    for (let i = 0; i < n; i++) {
      const s = plan.sections[i];
      prog.set(`Part ${i + 1} of ${n}`, 5 + Math.round(i / n * 95), s.title);
      try {
        const r = await AI.sectionInstructions(text, plan.sections, i, plan.sizeChosen);
        Object.assign(s, { instructions: r.instructions, warnings: r.warnings, endStitchCount: r.endStitchCount, plan: r.plan, totalRows: r.totalRows });
      } catch (e) { s.loadError = e.message; failed++; }
      save();
    }
    // Most failures are one-off hiccups: give each failed part a second try before reporting.
    for (let i = 0; i < n && failed; i++) {
      const s = plan.sections[i];
      if (!s.loadError) continue;
      prog.set(`Trying part ${i + 1} again`, 98, s.title);
      try {
        const r = await AI.sectionInstructions(text, plan.sections, i, plan.sizeChosen);
        Object.assign(s, { instructions: r.instructions, warnings: r.warnings, endStitchCount: r.endStitchCount, plan: r.plan, totalRows: r.totalRows });
        delete s.loadError; failed--;
      } catch (e) { s.loadError = e.message; }
      save();
    }
    if (['idea', 'planning', 'buying'].includes(p.status)) p.status = 'knitting';
    if (/^(new project|untitled)$/i.test(p.name) && plan.patternName) p.name = plan.patternName;
    state.activeId = p.id; p.updatedAt = now(); save();
    lockSheet(false);
    openSheet('Your guide is ready',
      h('p', { style: 'margin:0' }, `${plan.patternName || p.name}${plan.sizeChosen ? `, ${plan.sizeChosen}` : ''}: ${n} parts.`),
      failed ? h('div', { class: 'warning' }, `${failed} ${failed === 1 ? 'part' : 'parts'} didn’t load. Open them in Knitting and tap Try again.`) : null,
      h('button', { class: 'btn primary wide', onclick: () => { closeSheet(); knit(p); } }, 'Start knitting'));
    render();
  } catch (e) { wizardError(p, e.message); } finally { pauseSync(false); }
}

async function refixGuide(p) {
  const ok = await choose('Refresh the wording?', 'Every part is written out again from the pattern. Your row counts, notes and finished parts stay as they are.',
    [{ label: 'Refresh wording', value: true, cls: 'primary' }, { label: 'Cancel', value: false }]);
  if (!ok) return;
  if (!AI.getKey()) { openSettings(); return; }
  const prog = progressView('Refreshing your guide');
  pauseSync(true);
  let text = p.patternText || '';
  if (p.pdfId) {
    const blob = await getBlob(p.pdfId).catch(() => null);
    const fresh = blob ? await AI.pdfText(blob).catch(() => '') : '';
    if (fresh.length > 200) { text = fresh; p.patternText = fresh; }
  }
  if (!text) { pauseSync(false); wizardError(p, 'No pattern text is saved for this project. Use Replace pattern instead.'); return; }
  const secs = p.guide.sections;
  let failed = 0;
  for (let i = 0; i < secs.length; i++) {
    prog.set(`Part ${i + 1} of ${secs.length}`, Math.round(i / secs.length * 100), secs[i].title);
    try { const r = await AI.sectionInstructions(text, secs, i, p.guide.sizeChosen); Object.assign(secs[i], { instructions: r.instructions, warnings: r.warnings, endStitchCount: r.endStitchCount, plan: r.plan, totalRows: r.totalRows }); delete secs[i].loadError; }
    catch { failed++; }
    save();
  }
  pauseSync(false);
  lockSheet(false); closeSheet(); render();
  toast(failed ? `Refreshed, but ${failed} parts kept their old wording.` : 'Wording refreshed. Your progress is kept.');
}

// ── Glossary ────────────────────────────────────────────────────────────────
function viewGlossary() {
  setTop(h('h1', {}, 'Glossary'), gearBtn());
  const list = h('div', { class: 'gl' });
  const fill = q => {
    q = q.toLowerCase().trim();
    const items = q ? GLOSSARY.filter(t => [t.abbr, t.name, t.desc].some(x => x.toLowerCase().includes(q))) : GLOSSARY;
    list.replaceChildren(...(items.length ? items.map(t => h('div', { class: 'gl-item' }, h('code', {}, t.abbr), h('div', {}, h('b', {}, t.name), h('p', {}, t.desc),
      videoLinks(project(state.activeId), { abbr: t.abbr, name: t.name }))))
      : [h('p', { class: 'muted' }, 'No match. Try the Ask tab.')]));
  };
  const search = h('input', { class: 'search', type: 'search', placeholder: 'Search: k2tog, yarn over, short rows…', value: ui.q, autocomplete: 'off' });
  search.addEventListener('input', () => { ui.q = search.value; fill(ui.q); });
  fill(ui.q);
  return h('div', { class: 'wrap' }, search, list);
}

// ── Ask ─────────────────────────────────────────────────────────────────────
let chatBusy = false;
function richText(text) {
  const esc = String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return esc.replace(/^#{1,4}\s*(.+)$/gm, '<strong>$1</strong>').replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
}

// Model choice, filled from OpenRouter's live list with a rough cost per pattern.
function modelPicker(onPick) {
  const cur = AI.getModel();
  const sel = h('select', {}, h('option', { value: cur }, cur || 'Loading models…'));
  const note = h('p', { class: 'hint small', style: 'margin:0' }, 'Loading the current models from OpenRouter…');
  const cents = c => (c < 0.01 ? 'under 1 cent' : `about ${Math.round(c * 100)} cents`);
  const label = m => `${m.name.replace(/^[^:]+:\s*/, '')} · ${cents(AI.patternCost(m))} per pattern`;
  (async () => {
    try {
      const [rec, all] = await Promise.all([AI.recommendedModels(), AI.listModels()]);
      const others = all.filter(m => !rec.includes(m)).sort((a, b) => AI.patternCost(a) - AI.patternCost(b)).slice(0, 30);
      const chosen = cur && all.some(m => m.id === cur) ? cur : rec[0]?.id || '';
      sel.replaceChildren(
        h('optgroup', { label: 'Recommended' }, rec.map((m, i) => h('option', { value: m.id, selected: m.id === chosen }, `${i === 0 ? 'Best pick: ' : ''}${label(m)}`))),
        others.length ? h('optgroup', { label: 'Other models that can read photos' }, others.map(m => h('option', { value: m.id, selected: m.id === chosen }, label(m)))) : null);
      if (chosen && chosen !== cur) {
        AI.setModel(chosen);
        note.textContent = cur ? `${cur} isn’t available any more, so I switched to ${chosen}.` : `Using ${chosen}.`;
      } else note.textContent = 'The price is roughly what reading one longer pattern costs. Chat questions cost much less.';
    } catch { note.textContent = 'Couldn’t load the model list. Check your internet connection.'; }
  })();
  sel.addEventListener('change', () => { AI.setModel(sel.value); onPick?.(sel.value); });
  return { sel, note };
}

function keySetup() {
  const key = h('input', { type: 'password', placeholder: 'sk-or-v1-…', autocomplete: 'off' });
  const model = modelPicker();
  const expires = h('input', { type: 'date', value: AI.getKeyExpiry() });
  return h('div', { class: 'wrap' }, h('div', { class: 'card' }, h('h3', {}, 'Ask a knitting expert'),
    h('p', { class: 'hint' }, 'Questions, pattern reading and step-by-step guides use AI through OpenRouter with your own key. It stays on this phone.'),
    field('OpenRouter key', key), field('Key expires on (if you set an end date)', expires), field('AI model', model.sel), model.note,
    h('button', { class: 'btn primary', onclick: () => {
      if (!key.value.trim()) { key.focus(); return; }
      AI.setKey(key.value.trim()); AI.setKeyExpiry(expires.value); if (model.sel.value) AI.setModel(model.sel.value); render();
    } }, 'Save key'),
    h('p', { class: 'hint small' }, 'Get a key at ', h('a', { href: 'https://openrouter.ai/keys', target: '_blank', rel: 'noopener' }, 'openrouter.ai/keys'), '.')));
}

const expiryBanner = () => (AI.keyExpiryNote() ? h('div', { class: 'warning' }, AI.keyExpiryNote()) : null);

function viewAsk() {
  setTop(h('h1', {}, 'Ask'), gearBtn());
  if (!AI.getKey()) return keySetup();
  if (ui.askProject === undefined) ui.askProject = state.activeId || '';
  const p = project(ui.askProject);
  if (!p) ui.askProject = '';
  const history = p ? (p.chatHistory ||= []) : state.chat;
  const section = p?.guide ? (p.guide.sections.find(s => s.id === ui.askSection) || currentSection(p)) : null;

  const picker = h('select', { class: 'search', style: 'padding:10px 12px', 'aria-label': 'About' },
    h('option', { value: '' }, 'General question'),
    state.projects.map(x => h('option', { value: x.id, selected: x.id === ui.askProject }, `About: ${x.name}`)));
  picker.addEventListener('change', () => { ui.askProject = picker.value; ui.askSection = null; render(); });

  const input = h('textarea', { rows: 1, placeholder: 'Ask anything…' }, ui.draft);
  input.addEventListener('input', () => { ui.draft = input.value; input.style.height = ''; input.style.height = `${Math.min(input.scrollHeight, 140)}px`; });
  const send = async text => {
    text = (text ?? input.value).trim();
    if (!text || chatBusy) return;
    history.push({ role: 'user', content: text });
    ui.draft = ''; chatBusy = true; save(); render();
    try { history.push({ role: 'assistant', content: await AI.chat(AI.chatSystemPrompt(p, section), history.slice(-20)) }); }
    catch (e) { history.push({ role: 'assistant', content: e.message }); }
    if (history.length > 60) history.splice(0, history.length - 60);
    chatBusy = false; save();
    if (ui.tab === 'ask') render();
  };
  input.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey && !('ontouchstart' in window)) { e.preventDefault(); send(); } });

  const ideas = section ? ['What could go wrong in this part?', 'Explain this step more simply', 'I think I made a mistake', 'How many stitches should I have?']
    : p ? ['Is my yarn a good substitute?', 'How much yarn do I need?', 'Help me choose a size'] : ['What does k2tog mean?', 'How do I fix a dropped stitch?', 'How do I block a sweater?'];

  const node = h('div', { class: 'ask wrap' }, expiryBanner(), picker,
    section ? h('p', { class: 'hint muted small', style: 'margin:0' }, `Knows you’re on “${section.title}”`) : null,
    h('div', { class: 'msgs' },
      history.length ? history.map(m => h('div', { class: `msg ${m.role}`, svg: richText(m.content) }))
        : h('div', { class: 'chips', style: 'flex-wrap:wrap' }, ideas.map(q => chip(q, false, () => send(q)))),
      chatBusy ? h('div', { class: 'msg assistant typing' }, 'Thinking…') : null),
    history.length ? h('button', { class: 'btn ghost small', style: 'align-self:center', onclick: async () => {
      const ok = await choose('Clear this chat?', null, [{ label: 'Clear chat', value: true, cls: 'danger' }, { label: 'Cancel', value: false }]);
      if (ok) { history.length = 0; save(); render(); }
    } }, 'Clear chat') : null,
    h('div', { class: 'composer' }, input, iconBtn('send', 'Send', () => send(), 'primary')));
  requestAnimationFrame(() => { view.scrollTop = view.scrollHeight; });
  return node;
}

// ── Settings ────────────────────────────────────────────────────────────────
// ── People & measurements ───────────────────────────────────────────────────
const personOf = p => (state.people || []).find(x => x.id === p?.forId) || null;
AI.setPersonLookup(personOf);

function personForm(person) {
  const isNew = !person;
  const x = person ? JSON.parse(JSON.stringify(person)) : { id: uid(), name: '', measures: {}, fit: '', notes: '' };
  x.measures ||= {};
  const name = h('input', { value: x.name, placeholder: 'Name' });
  const inputs = AI.MEASURES.map(([k, l]) => {
    const inp = h('input', { type: 'number', inputmode: 'decimal', step: '0.5', min: '0', value: x.measures[k] ?? '', placeholder: 'cm' });
    return [k, field(`${l} (cm)`, inp), inp];
  });
  const fit = h('input', { value: x.fit || '', placeholder: 'e.g. relaxed, about 5–10 cm ease; likes long sleeves' });
  const notes = h('textarea', { class: 'notes', style: 'min-height:60px', placeholder: 'Anything else: broad shoulders, long arms…' });
  notes.value = x.notes || '';
  const saveIt = () => {
    const n = name.value.trim(); if (!n) { name.focus(); return; }
    x.name = n; x.fit = fit.value.trim(); x.notes = notes.value.trim();
    x.measures = {};
    inputs.forEach(([k, , inp]) => { const v = parseFloat(String(inp.value).replace(',', '.')); if (v > 0) x.measures[k] = v; });
    state.people ||= [];
    const i = state.people.findIndex(y => y.id === x.id);
    if (i >= 0) state.people[i] = x; else state.people.push(x);
    save(); peopleSheet(); render();
  };
  openSheet(isNew ? 'Add a person' : x.name,
    field('Name', name),
    h('p', { class: 'hint small', style: 'margin:0' }, 'Measure the body, not a garment. Leave out anything you don’t know.'),
    h('div', { class: 'measure-grid' }, inputs.map(([, f]) => f)),
    field('How they like things to fit', fit),
    field('Notes', notes),
    h('div', { class: 'row-btns' },
      h('button', { class: 'btn primary', onclick: saveIt }, 'Save'),
      h('button', { class: 'btn', onclick: peopleSheet }, 'Cancel'),
      isNew ? null : dangerBtn('Delete', () => {
        state.people = state.people.filter(y => y.id !== x.id);
        state.projects.forEach(p => { if (p.forId === x.id) delete p.forId; });
        save(); peopleSheet(); render();
      })));
}

// Measurements pasted as text, e.g. sent in a chat: { "people": [ { "name", "measures": {...} } ], "for": { "Project": "Name" } }.
function importPeople() {
  const ta = h('textarea', { class: 'notes', style: 'min-height:160px;font-family:ui-monospace,monospace;font-size:13px', placeholder: '{ "people": [ … ] }' });
  const msg = h('p', { class: 'small', style: 'margin:0' });
  const keys = new Set(AI.MEASURES.map(([k]) => k));
  const run = () => {
    let data;
    try { data = JSON.parse(ta.value.trim().replace(/^```\w*|```$/g, '')); } catch { msg.textContent = 'That isn’t the measurements block. Copy the whole block, from { to }.'; return; }
    const list = Array.isArray(data) ? data : data?.people;
    if (!Array.isArray(list) || !list.length) { msg.textContent = 'No people found in that text.'; return; }
    state.people ||= [];
    const done = [];
    for (const x of list) {
      const name = String(x?.name || '').trim(); if (!name) continue;
      const names = [name, ...(x.aliases || [])].map(n => String(n).toLowerCase());
      let person = state.people.find(y => names.includes(String(y.name).toLowerCase()));
      if (!person) { person = { id: uid(), name, measures: {}, fit: '', notes: '' }; state.people.push(person); }
      person.measures ||= {};
      let n = 0;
      for (const [k, v] of Object.entries(x.measures || {})) {
        const num = parseFloat(String(v).replace(',', '.'));
        if (keys.has(k) && num > 0) { person.measures[k] = num; n++; }
      }
      if (x.fit) person.fit = String(x.fit);
      if (x.notes) person.notes = String(x.notes);
      done.push(`${person.name} (${n})`);
    }
    // Who each project is for, matched by project name.
    const linked = [];
    for (const [proj, who] of Object.entries(data.for || {})) {
      const p = state.projects.find(y => String(y.name).toLowerCase().includes(String(proj).toLowerCase()));
      const person = state.people.find(y => String(y.name).toLowerCase() === String(who).toLowerCase());
      if (p && person) { p.forId = person.id; linked.push(`${p.name} → ${person.name}`); }
    }
    save(); render();
    peopleSheet();
    toast(`Saved measurements: ${done.join(', ')}${linked.length ? `. ${linked.join(', ')}` : ''}`);
  };
  openSheet('Paste measurements',
    h('p', { class: 'hint muted', style: 'margin:0' }, 'Paste a measurements block (for example one Claude sent you). People with the same name are updated, not added twice.'),
    ta, msg,
    h('div', { class: 'row-btns' }, h('button', { class: 'btn primary', onclick: run }, 'Save'), h('button', { class: 'btn', onclick: peopleSheet }, 'Cancel')));
}

function peopleSheet() {
  const people = state.people || [];
  openSheet('People & measurements',
    h('p', { class: 'hint muted', style: 'margin:0' }, 'Save the measurements of the people you knit for. Pick who a project is for on its page; the app then suggests a size and fits changes to them.'),
    people.length ? people.map(x => {
      const n = Object.keys(x.measures || {}).length;
      return h('button', { class: 'card person-row', onclick: () => personForm(x) },
        h('b', {}, x.name), h('span', { class: 'muted small' }, n ? `${n} measurement${n === 1 ? '' : 's'}` : 'No measurements yet'));
    }) : h('p', { class: 'muted' }, 'Nobody saved yet.'),
    h('div', { class: 'row-btns' },
      h('button', { class: 'btn primary', onclick: () => personForm(null) }, '+ Add a person'),
      h('button', { class: 'btn', onclick: importPeople }, 'Paste measurements')));
}

function forCard(p) {
  const people = state.people || [];
  const person = personOf(p);
  const sel = h('select', {},
    h('option', { value: '' }, people.length ? 'Choose…' : 'Nobody saved yet'),
    people.map(x => h('option', { value: x.id, selected: x.id === p.forId }, x.name)));
  sel.addEventListener('change', () => { if (sel.value) p.forId = sel.value; else delete p.forId; save(); render(); });
  const adv = p.sizeAdvice && p.sizeAdvice.forId === p.forId ? p.sizeAdvice : null;
  const ask = async btn => {
    const text = p.patternText || '';
    if (!text) { toast('Add the pattern first, so the size chart can be read.'); return; }
    btn.disabled = true; btn.textContent = 'Reading the size chart…';
    try { p.sizeAdvice = { ...(await AI.recommendSize(text, person)), forId: p.forId }; save(); render(); }
    catch (e) { toast(e.message); btn.disabled = false; btn.textContent = 'Suggest a size'; }
  };
  const chosen = p.guide?.sizeChosen;
  return h('div', { class: 'card' }, h('h3', {}, 'Made for'),
    h('div', { class: 'row-btns' }, sel,
      h('button', { class: 'btn small', onclick: () => peopleSheet() }, people.length ? 'Measurements' : '+ Add a person')),
    person ? h('p', { class: 'small muted', style: 'margin:0' }, measureSummary(person)) : null,
    person ? h('button', { class: 'btn small', onclick: e => ask(e.currentTarget) }, adv ? 'Ask again' : 'Suggest a size') : null,
    adv ? h('div', { class: 'note v-safe' },
      h('span', { class: 'nl' }, `Suggested for ${person.name}`),
      h('p', {}, h('b', {}, adv.size), adv.finished ? ` · ${adv.finished}` : '', adv.ease ? ` · ease ${adv.ease}` : ''),
      adv.why ? h('p', {}, adv.why) : null,
      adv.adjust?.length ? h('ul', {}, adv.adjust.map(a => h('li', {}, a))) : null,
      chosen && !String(chosen).toLowerCase().includes(String(adv.size).toLowerCase()) ? h('p', { class: 'small' }, `Your guide is set to ${chosen}.`) : null) : null);
}

function measureSummary(person) {
  const m = person.measures || {};
  const bits = [['bust', 'chest'], ['upperChest', 'upper chest'], ['waist', 'waist'], ['hips', 'hips'], ['shoulders', 'shoulders'], ['shoulderToBust', 'shoulder–bust']]
    .filter(([k]) => m[k]).map(([k, l]) => `${l} ${m[k]}`);
  return bits.length ? `${bits.join(' · ')} cm` : 'No measurements yet: tap Measurements to add them.';
}

function openSettings() {
  const key = AI.getKey();
  const keyInput = h('input', { type: 'password', placeholder: key ? `Saved, ends in ${key.slice(-4)}` : 'sk-or-v1-…', autocomplete: 'off' });
  const expiry = h('input', { type: 'date', value: AI.getKeyExpiry() });
  expiry.addEventListener('change', () => { AI.setKeyExpiry(expiry.value); toast(expiry.value ? 'End date saved. You’ll get a reminder a week before.' : 'End date removed'); });
  const model = modelPicker(() => toast('Model saved'));
  const file = h('input', { type: 'file', accept: '.json,application/json,text/plain' });
  const paste = h('textarea', { placeholder: 'Or paste backup text here (starts with { )', style: 'min-height:80px' });
  const msg = h('p', { class: 'hint small', style: 'margin:0' });

  const doImport = async text => {
    try {
      const incoming = await parseBackup(text);
      const n = incoming.projects.length + incoming.wishlist.length;
      let replace = false;
      if (state.projects.length || state.wishlist.length) {
        const c = await choose('Add or replace?', `The backup has ${incoming.projects.length} projects, ${incoming.wishlist.length} wishlist patterns and ${incoming.stash.length} stash yarns.`,
          [{ label: 'Add to what’s here', value: 'add', cls: 'primary' }, { label: 'Replace everything', value: 'replace', cls: 'danger' }, { label: 'Cancel', value: null }]);
        if (!c) return;
        replace = c === 'replace';
      }
      mergeBackup(incoming, replace);
      closeSheet(); ui.projectId = null; render();
      toast(`Restored ${n} items`);
    } catch { msg.textContent = 'That doesn’t look like a Knit Assistant backup.'; }
  };
  file.addEventListener('change', async () => { if (file.files[0]) doImport(await file.files[0].text()); });

  const themeOpts = h('div', { class: 'row-btns' }, [['auto', 'Automatic'], ['light', 'Light'], ['yellow', 'Yellow'], ['dark', 'Dark']].map(([v, l]) =>
    h('button', { class: `opt${themeChoice() === v ? ' on' : ''}`, onclick: () => { setTheme(v); openSettings(); } }, l)));
  openSheet('Settings',
    h('div', { class: 'card' }, h('h3', {}, 'Appearance'), themeOpts,
      h('p', { class: 'hint small', style: 'margin:0' }, 'Automatic follows your iPad’s light or dark setting.')),
    h('div', { class: 'card' }, h('h3', {}, 'People & measurements'),
      h('p', { class: 'hint small', style: 'margin:0' }, (state.people || []).length ? (state.people || []).map(x => x.name).join(', ') : 'Save measurements for the people you knit for.'),
      h('button', { class: 'btn small', onclick: () => peopleSheet() }, 'Open')),
    syncCard(),
    h('div', { class: 'card' }, h('h3', {}, 'AI'),
      expiryBanner(),
      field('OpenRouter key', keyInput),
      h('div', { class: 'row-btns' },
        h('button', { class: 'btn small primary', onclick: () => { if (keyInput.value.trim()) { AI.setKey(keyInput.value.trim()); toast('Key saved'); closeSheet(); render(); } } }, 'Save key'),
        key ? dangerBtn('Remove key', () => { AI.setKey(''); closeSheet(); render(); }) : null),
      field('Key expires on (if you set an end date)', expiry),
      field('Model', model.sel), model.note),
    usageCard(),
    h('div', { class: 'card' }, h('h3', {}, 'Backup'),
      h('p', { class: 'hint' }, 'Your projects, photos and patterns are saved on this device and stay there when the app updates. A backup file includes all of them, PDFs too, so you never need to upload a pattern again.'),
      storageLine(),
      h('button', { class: 'btn', onclick: async () => {
        const data = await exportBackup();
        const a = h('a', { href: URL.createObjectURL(new Blob([JSON.stringify(data)], { type: 'application/json' })), download: `knit-assistant-backup-${now().slice(0, 10)}.json` });
        document.body.append(a); a.click(); a.remove();
      } }, 'Export backup'),
      h('label', { class: 'upload' }, 'Restore from a backup file', file),
      paste,
      h('button', { class: 'btn small', onclick: () => paste.value.trim() && doImport(paste.value.trim()) }, 'Restore pasted text'),
      msg),
    h('div', { class: 'card' }, h('h3', {}, 'App'),
      h('button', { class: 'btn', onclick: async () => {
        const reg = await navigator.serviceWorker?.getRegistration().catch(() => null);
        await reg?.update().catch(() => {});
        location.reload();
      } }, 'Get the latest version'),
      h('p', { class: 'hint small' }, 'Knit Assistant 2.0')));
}

// Ask the browser to protect our data from automatic clean-up, and say whether it agreed.
function storageLine() {
  const line = h('p', { class: 'hint small', style: 'margin:0' });
  (async () => {
    const kept = await navigator.storage?.persist?.().catch(() => false);
    const est = await navigator.storage?.estimate?.().catch(() => null);
    const mb = est?.usage ? ` Using ${Math.max(1, Math.round(est.usage / 1e6))} MB.` : '';
    line.textContent = (kept ? 'This device has agreed to keep your data safe from automatic clean-up.' : 'Tip: use the app from its home-screen icon, so the iPad keeps your data safely.') + mb;
  })();
  return line;
}

// ── AI costs ────────────────────────────────────────────────────────────────
const euros = v => (v > 0 && v < 0.01 ? 'under 1 cent' : new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' }).format(v));

function usageCard() {
  if (!AI.getKey()) return null;
  const body = h('p', { class: 'hint', style: 'margin:0' }, 'Loading…');
  const card = h('div', { class: 'card' }, h('h3', {}, 'AI costs'), body);
  (async () => {
    const [fx, key, cr] = await Promise.all([AI.usdToEur(), AI.keyInfo().catch(() => null), AI.credits().catch(() => null)]);
    const e = usd => euros(Number(usd) * fx.rate);
    const local = AI.localUsage();
    const rows = [
      ['This month on this device', e(local.month)],
      key?.usage_monthly != null ? ['This month with this key, all devices', e(key.usage_monthly)] : null,
      key?.usage != null ? ['Since you made this key', e(key.usage)] : null,
      cr?.total_credits != null ? ['Credit left on your OpenRouter account', e(cr.total_credits - cr.total_usage)] : null,
      key?.limit_remaining != null ? ['Left on this key’s spending limit', e(key.limit_remaining)] : null,
    ].filter(Boolean);
    body.replaceWith(
      h('dl', { class: 'kv' }, rows.map(([k, v]) => [h('dt', {}, k), h('dd', {}, h('b', {}, v))])),
      h('p', { class: 'hint small', style: 'margin:0' }, `OpenRouter charges in US dollars. Shown in euros at ${fx.rate.toFixed(3)} € per dollar${fx.approx ? ', an approximate rate because today’s couldn’t be loaded' : ', today’s rate'}.`));
  })();
  return card;
}

// ── Sync settings ───────────────────────────────────────────────────────────
let syncLine = null;
function syncText(st) {
  if (st.state === 'syncing') return 'Syncing…';
  if (st.state === 'error') return `Not synced: ${st.error}`;
  if (st.at) return `Last synced at ${new Date(st.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  return 'Not synced yet';
}
onSyncStatus(st => { if (syncLine?.isConnected) syncLine.textContent = syncText(st); });

function syncCard() {
  const cfg = syncCfg();
  if (cfg) {
    syncLine = h('p', { class: 'hint', style: 'margin:0' }, syncText(syncStatus()));
    return h('div', { class: 'card' }, h('h3', {}, 'Sync between devices'),
      h('p', { class: 'hint', style: 'margin:0' }, `Saving to the private repository ${cfg.repo}.`), syncLine,
      h('div', { class: 'row-btns' },
        h('button', { class: 'btn small primary', onclick: () => syncNow() }, 'Sync now'),
        dangerBtn('Stop syncing on this device', () => { setSyncCfg(null); openSettings(); })));
  }
  const repo = h('input', { value: 'ef-erraticpatterns/knit-data', autocapitalize: 'off', autocorrect: 'off' });
  const token = h('input', { type: 'password', placeholder: 'github_pat_…', autocomplete: 'off' });
  const msg = h('p', { class: 'hint small', style: 'margin:0' });
  const link = (href, text) => h('a', { href, target: '_blank', rel: 'noopener' }, text);
  return h('div', { class: 'card' }, h('h3', {}, 'Sync between devices'),
    h('p', { class: 'hint', style: 'margin:0' }, 'Keep your iPhone and iPad in step, photos and PDFs included. Your data is saved in a private GitHub repository that only you can see.'),
    h('details', {}, h('summary', { class: 'small', style: 'cursor:pointer;font-weight:600;color:var(--blue)' }, 'How to set it up (once)'),
      h('ol', { class: 'small', style: 'padding-left:20px;margin:8px 0 0;display:flex;flex-direction:column;gap:6px' },
        h('li', {}, 'Go to ', link('https://github.com/new', 'github.com/new'), '. Name the repository ', h('b', {}, 'knit-data'), ', choose ', h('b', {}, 'Private'), ', and create it.'),
        h('li', {}, 'Go to ', link('https://github.com/settings/personal-access-tokens/new', 'GitHub’s new token page'), '. Under Repository access choose ', h('b', {}, 'Only select repositories'), ' and pick knit-data. Under Permissions, set ', h('b', {}, 'Contents'), ' to ', h('b', {}, 'Read and write'), '. Generate the token and copy it.'),
        h('li', {}, 'Paste it below and tap Connect. Do the same on your other device with the same token.'))),
    field('Repository', repo), field('Token', token), msg,
    h('button', { class: 'btn primary', onclick: async e => {
      const b = e.currentTarget;
      const r = repo.value.trim().replace(/^https:\/\/github\.com\//, '').replace(/\/$/, '');
      if (!/^[\w.-]+\/[\w.-]+$/.test(r)) { msg.textContent = 'Write it as owner/name, like ef-erraticpatterns/knit-data.'; return; }
      if (!token.value.trim()) { token.focus(); return; }
      b.disabled = true; msg.textContent = 'Checking…';
      try {
        await testConnection(r, token.value.trim());
        setSyncCfg({ repo: r, token: token.value.trim() });
        await syncNow();
        toast('Sync is on'); openSettings();
      } catch (err) { msg.textContent = err.message; b.disabled = false; }
    } }, 'Connect'));
}

// ── Time spent knitting ─────────────────────────────────────────────────────
// Counts while a project's Knitting screen or page is on screen. Sleep, other apps and
// 20 minutes without a tap don't count (the Knitting screen keeps the iPad awake).
const IDLE_MS = 20 * 60 * 1000;
let lastTick = Date.now(), lastActive = Date.now(), lastTimeSave = Date.now();
const markActive = () => { lastActive = Date.now(); };
['pointerdown', 'keydown', 'touchstart'].forEach(ev => document.addEventListener(ev, markActive, { passive: true, capture: true }));
const localDay = () => new Date().toLocaleDateString('sv');
function timedProject() {
  if (document.visibilityState !== 'visible') return null;
  if (ui.tab === 'knitting') return project(state.activeId);
  if (ui.tab === 'projects' && ui.projectId) return project(ui.projectId);
  return null;
}
function tickTime(final) {
  const t = Date.now(), dt = Math.min(t - lastTick, 2 * 60 * 1000);
  lastTick = t;
  const p = timedProject();
  if (p && dt > 0 && t - lastActive < IDLE_MS) {
    p.timeSpent = (p.timeSpent || 0) + dt;
    (p.timeLog ||= {})[localDay()] = (p.timeLog[localDay()] || 0) + dt;
    document.querySelectorAll('[data-time]').forEach(el => { if (el.dataset.time === p.id) el.textContent = el.dataset.short ? timeShort(p) : timeText(p); });
  }
  // Save every few minutes rather than every tick, so syncing doesn't run constantly.
  if (p && (final || t - lastTimeSave > 5 * 60 * 1000)) { lastTimeSave = t; save(); }
}
setInterval(() => tickTime(false), 30 * 1000);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') tickTime(true);
  else { lastTick = Date.now(); markActive(); }
});

function fmtDuration(ms) {
  const min = Math.round((ms || 0) / 60000);
  if (min < 1) return 'under a minute';
  const hh = Math.floor(min / 60), mm = min % 60;
  return hh ? `${hh} h${mm ? ` ${mm} min` : ''}` : `${mm} min`;
}
function timeText(p) {
  const today = p.timeLog?.[localDay()] || 0;
  return `Time on this project: ${fmtDuration(p.timeSpent)}${today >= 60000 ? ` · today ${fmtDuration(today)}` : ''}`;
}
function timeShort(p) {
  const today = p.timeLog?.[localDay()] || 0;
  return `⏱ ${fmtDuration(p.timeSpent)}${today >= 60000 && today < (p.timeSpent || 0) - 30000 ? ` · today ${fmtDuration(today)}` : ''}`;
}
const timeChip = p => h('span', { class: 'time-chip', 'data-time': p.id, 'data-short': '1', title: 'Time spent knitting this project (pauses after 20 minutes without a tap)' }, timeShort(p));
const timeLine = p => h('p', { class: 'time-line', 'data-time': p.id }, timeText(p));

// ── Start ───────────────────────────────────────────────────────────────────
setSavedHandler(() => scheduleSync());
AI.setModelSwitchHandler((old, rec) => toast(`${old} isn’t available any more, so I switched to ${rec.name.replace(/^[^:]+:\s*/, '')}.`));
setRemoteHandler(() => {
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '');
  if (sheetEl.open || typing) pendingRender = true; else render();
});
document.addEventListener('focusout', () => setTimeout(() => {
  if (pendingRender && !sheetEl.open && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '')) { pendingRender = false; render(); }
}, 300));
setInterval(() => { if (document.visibilityState === 'visible') syncNow(); }, 60000);
navigator.storage?.persist?.().catch(() => {});
migrateInlinePdfs().catch(() => {});
applyTheme();
render();
syncNow();
if (AI.keyExpiryNote() && lsGet('ka-expiry-shown') !== now().slice(0, 10)) {
  lsSet('ka-expiry-shown', now().slice(0, 10));
  setTimeout(() => openSheet('Your AI key', h('p', { style: 'margin:0' }, AI.keyExpiryNote()),
    h('button', { class: 'btn primary', onclick: openSettings }, 'Open settings')), 600);
}
