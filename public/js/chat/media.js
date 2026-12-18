// Pictures and videos a turn made or saved, shown under it with a viewer that zooms. The
// transcript hands over every path-like name in what Nova wrote, the files its tools wrote and
// what they printed (not files it only read or searched); the server says which of them are
// pictures or videos this profile may see in this chat (server/chat/chats.js chatMedia) and
// serves them. Paths go in batches, one request for a whole history.
import { h, svgIcon } from '../lib/dom.js';
import { api } from '../lib/api.js';
import { fileSize } from '../lib/format.js';

const EXT = 'png|jpe?g|gif|webp|avif|mp4|m4v|webm|ogv|mov';
const URLS = /\b[a-z][a-z0-9+.-]*:\/\/[^\s)>\]`'"]+/gi;
// A path in quotes or backticks, or a markdown link's target, may hold spaces; bare ones can't.
const QUOTED = new RegExp(`[\`'"]([^\`'"\\n]{1,400}?\\.(?:${EXT}))[\`'"]`, 'gi');
const LINKED = new RegExp(`\\]\\(<?([^)>\\n]{1,400}?\\.(?:${EXT}))>?\\)`, 'gi');
const BARE = new RegExp(`(?:[A-Za-z]:[\\\\/]|~?/|\\.{1,2}/)?[^\\s\`'"<>|*?()\\[\\]{},;]*\\.(?:${EXT})(?!\\w)`, 'gi');
const MAX_PER_TURN = 12;
// A markdown image: ![alt](target). One of a local file is shown inline instead of in the strip.
const EMBED = new RegExp(`!\\[([^\\]\\n]*)\\]\\(<?([^)>\\n]{1,400}?\\.(?:${EXT}))>?\\)`, 'gi');
const isLocal = (target) => !/^[a-z][a-z0-9+.-]*:\/\//i.test(target) && !/^(data|blob):/i.test(target);

// Tools that only look at files: a picture they read wasn't made in this turn.
export const LOOK_ONLY = new Set(['Read', 'Glob', 'Grep', 'LS', 'NotebookRead', 'WebFetch', 'WebSearch', 'TodoWrite']);

const decode = (s) => { try { return decodeURI(s); } catch { return s; } };

// Every path-like name ending in a picture or video extension, in the order they appear.
export function mediaPaths(text) {
  if (typeof text !== 'string' || !text) return [];
  let rest = text.replace(EMBED, (all, alt, target) => (isLocal(target) ? ' ' : all)).replace(URLS, ' ');
  const found = [];
  for (const re of [LINKED, QUOTED]) {
    rest = rest.replace(re, (_, p) => { found.push(re === LINKED ? decode(p) : p); return ' '; });
  }
  for (const m of rest.matchAll(BARE)) found.push(m[0]);
  return found.map((p) => p.trim()).filter((p) => p.length > 4);
}

// The string values of a tool call's input (a command, a file path, an MCP tool's arguments).
export function inputPaths(name, input) {
  if (LOOK_ONLY.has(name) || !input || typeof input !== 'object') return [];
  return Object.values(input).flatMap((v) => (typeof v === 'string' ? mediaPaths(v) : []));
}

const urlFor = (chatId, path) => `/api/chats/${chatId}/media?path=${encodeURIComponent(path)}`;

// ---- Markdown images of local files ---------------------------------------------------
// The sanitiser drops a src like C:\… (it reads "C:" as a scheme), so a local target is pointed
// at the chat's media route before rendering, which applies the same rules as the strip.
export function embedLocal(text, chatId) {
  if (typeof text !== 'string' || !text.includes('![')) return text;
  return text.replace(EMBED, (all, alt, target) => {
    if (!isLocal(target)) return all;
    if (!chatId) return alt;
    return `![${alt}](${urlFor(chatId, decode(target.trim())).replace(/\(/g, '%28').replace(/\)/g, '%29')})`;
  });
}

// After rendering: an embedded picture opens in the viewer, and one that can't be shown goes.
export function showEmbeds(el) {
  for (const img of el.querySelectorAll('img[src^="/api/chats/"]')) {
    const url = img.getAttribute('src');
    let path = '';
    try { path = new URL(url, location.origin).searchParams.get('path') || ''; } catch {}
    const name = path.split(/[\\/]/).pop() || img.alt || 'Picture';
    img.classList.add('media-embed');
    img.loading = 'lazy';
    img.title = 'Open larger';
    // The box takes the place of a paragraph holding only the picture, else of the picture itself.
    const p = img.parentElement;
    const alone = p?.tagName === 'P' && p.childNodes.length === 1;
    const box = mediaBox(img.alt || name, null);
    (alone ? p : img).replaceWith(box);
    box.querySelector('.body').append(img);
    img.addEventListener('error', () => box.remove(), { once: true });
    img.addEventListener('click', () => openViewer([{ kind: 'image', name, path, url }], 0));
  }
}

// ---- Under each turn ----------------------------------------------------------------

let waiting = [];
let timer = null;

// A turn ended: show what it mentioned that turns out to be a picture or video. body is the
// turn's body element (it may move into another transcript before the answer comes).
export function showTurnMedia(chatId, body, paths) {
  if (!chatId || !paths.length) return;
  waiting.push({ chatId, body, paths: [...new Set(paths)] });
  timer ??= setTimeout(flush, 0);
}

async function flush() {
  timer = null;
  const batch = waiting;
  waiting = [];
  const byChat = new Map();
  for (const w of batch) byChat.set(w.chatId, [...(byChat.get(w.chatId) || []), w]);
  for (const [chatId, items] of byChat) {
    const paths = [...new Set(items.flatMap((w) => w.paths))];
    let files = {};
    try {
      for (let i = 0; i < paths.length; i += 200) Object.assign(files, (await api('POST', `/api/chats/${chatId}/media`, { paths: paths.slice(i, i + 200) })).files);
    } catch (err) { console.error('Checking a chat\'s pictures failed', err); continue; }
    for (const { body, paths: mine } of items) addStrip(chatId, body, mine, files);
  }
}

function addStrip(chatId, body, paths, files) {
  const shown = body.mediaShown ??= new Set();
  const list = [];
  for (const p of paths) {
    const f = files[p];
    // The same file can be named two ways (relative and absolute); show it once.
    const key = f && `${f.name}|${f.size}`;
    if (!f || shown.has(key) || list.length >= MAX_PER_TURN) continue;
    shown.add(key);
    list.push({ ...f, path: p, url: urlFor(chatId, p) });
  }
  if (!list.length) return;
  let strip = body.querySelector(':scope > .media-block .media-strip');
  if (!strip) {
    strip = h('div', { class: 'media-strip' });
    const box = mediaBox('', strip);
    const meta = body.querySelector(':scope > .turn-meta');
    if (meta) body.insertBefore(box, meta); else body.append(box);
  }
  const all = () => [...strip.querySelectorAll('.media-tile')].map((t) => t.media);
  for (const f of list) {
    const tile = f.kind === 'video'
      ? h('figure', { class: 'media-tile video' },
        h('video', { src: f.url, controls: true, preload: 'metadata', playsinline: true }),
        h('figcaption', {}, h('span', { class: 'media-name', title: f.path }, f.name),
          h('button', { type: 'button', class: 'icon-btn', title: 'Open larger', 'aria-label': `Open ${f.name} larger`,
            onclick: () => { tile.querySelector('video').pause(); openViewer(all(), all().indexOf(f)); } }, svgIcon(EXPAND))))
      : h('figure', { class: 'media-tile' },
        h('button', { type: 'button', class: 'media-open', title: 'Open larger', 'aria-label': `Open ${f.name} larger`,
          onclick: () => openViewer(all(), all().indexOf(f)) },
        h('img', { src: f.url, alt: f.name, loading: 'lazy', decoding: 'async' })),
        h('figcaption', {}, h('span', { class: 'media-name', title: f.path }, f.name), h('span', { class: 'media-size' }, fileSize(f.size))));
    tile.media = f;
    tile.querySelector('img, video').addEventListener('error', () => { tile.remove(); labelStrip(strip); }, { once: true });
    strip.append(tile);
  }
  labelStrip(strip);
}

// Pictures and videos sit in a box of their own, like thinking, so they stand apart from the
// text around them. It folds away from its heading.
function mediaBox(label, content) {
  return h('details', { class: 'block media-block', open: true }, h('summary', {}, label), h('div', { class: 'body' }, content));
}

// "Picture", "3 pictures", "2 pictures and a video": what the box holds, kept up to date as
// tiles arrive or one fails to load.
function labelStrip(strip) {
  const box = strip.closest('.media-block');
  const tiles = [...strip.querySelectorAll('.media-tile')];
  if (!tiles.length) { box?.remove(); return; }
  const count = (n, one) => (n === 1 ? (one === 'picture' ? 'Picture' : 'Video') : `${n} ${one}s`);
  const pics = tiles.filter((t) => t.media.kind !== 'video').length, vids = tiles.length - pics;
  const parts = [pics && count(pics, 'picture'), vids && count(vids, 'video')].filter(Boolean);
  const text = parts.length === 2 ? `${parts[0]} and ${parts[1] === 'Video' ? 'a video' : parts[1]}` : parts[0];
  box.querySelector('summary').textContent = text;
}

// ---- The viewer -----------------------------------------------------------------------
// A full-window dialog: one picture or video at a time, arrows between them. Pictures zoom
// with the wheel, a pinch, the buttons or a double-click, and pan by dragging.

const EXPAND = ['M14 4h6v6', 'M20 4l-7 7', 'M10 20H4v-6', 'M4 20l7-7'];
const ICONS = {
  out: ['M5 12h14'], in: ['M5 12h14', 'M12 5v14'], fit: ['M4 9V4h5', 'M20 9V4h-5', 'M4 15v5h5', 'M20 15v5h-5'], close: ['M6 6l12 12', 'M18 6 6 18'],
  prev: ['M15 5l-7 7 7 7'], next: ['M9 5l7 7-7 7']
};
const MIN = 0.05, MAX = 16;

export function openViewer(files, index = 0) {
  const back = document.activeElement;
  const stage = h('div', { class: 'media-stage' });
  const name = h('span', { class: 'media-viewer-name' });
  const level = h('span', { class: 'media-zoom', 'aria-live': 'polite' });
  const btn = (icon, label, onclick) => h('button', { type: 'button', class: 'icon-btn', title: label, 'aria-label': label, onclick }, svgIcon(ICONS[icon]));
  const zoomBtns = [btn('out', 'Zoom out', () => zoomBy(1 / 1.25)), level, btn('in', 'Zoom in', () => zoomBy(1.25)), btn('fit', 'Fit to the window', () => fit())];
  const prev = btn('prev', 'Previous', () => go(-1)), next = btn('next', 'Next', () => go(1));
  prev.classList.add('media-prev');
  next.classList.add('media-next');
  const dialog = h('dialog', { class: 'media-viewer', 'aria-label': 'Picture viewer' },
    h('div', { class: 'media-bar' }, name, h('span', { class: 'media-tools' }, ...zoomBtns, btn('close', 'Close', () => close()))),
    stage, prev, next);

  let i = index, img = null, s = 1, x = 0, y = 0, fitted = true;
  const pointers = new Map();
  let pinch = null;

  const paint = () => {
    if (!img) return;
    img.style.transform = `translate(${x}px, ${y}px) scale(${s})`;
    level.textContent = `${Math.round(s * 100)}%`;
  };
  const fitScale = () => {
    const r = stage.getBoundingClientRect();
    return Math.min(r.width / img.naturalWidth, r.height / img.naturalHeight, 1) || 1;
  };
  function fit() {
    if (!img?.naturalWidth) return;
    const r = stage.getBoundingClientRect();
    s = fitScale();
    x = (r.width - img.naturalWidth * s) / 2;
    y = (r.height - img.naturalHeight * s) / 2;
    fitted = true;
    paint();
  }
  // Zooms keeping the point (px, py) of the stage still: the cursor, the pinch or the centre.
  function zoomTo(next, px, py) {
    if (!img?.naturalWidth) return;
    const r = stage.getBoundingClientRect();
    px ??= r.width / 2; py ??= r.height / 2;
    next = Math.min(MAX, Math.max(MIN, next));
    x = px - (px - x) * (next / s);
    y = py - (py - y) * (next / s);
    s = next;
    fitted = false;
    paint();
  }
  const zoomBy = (f, px, py) => zoomTo(s * f, px, py);
  const local = (e) => { const r = stage.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };

  function show() {
    const f = files[i];
    name.textContent = f.name;
    name.title = f.path;
    prev.hidden = next.hidden = files.length < 2;
    for (const b of zoomBtns) b.hidden = f.kind === 'video';
    img = null;
    if (f.kind === 'video') {
      stage.replaceChildren(h('video', { src: f.url, controls: true, autoplay: true, playsinline: true, class: 'media-video' }));
      return;
    }
    img = h('img', { src: f.url, alt: f.name, draggable: false });
    img.addEventListener('load', fit, { once: true });
    stage.replaceChildren(img);
  }
  const go = (d) => { i = (i + d + files.length) % files.length; show(); };

  stage.addEventListener('wheel', (e) => {
    if (!img) return;
    e.preventDefault();
    zoomBy(Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0015)), ...local(e));
  }, { passive: false });
  stage.addEventListener('dblclick', (e) => {
    if (!img) return;
    if (fitted) zoomTo(Math.max(1, fitScale() * 2), ...local(e)); else fit();
  });
  stage.addEventListener('pointerdown', (e) => {
    if (!img) return;
    stage.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, local(e));
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinch = { d: Math.hypot(a[0] - b[0], a[1] - b[1]), s };
    }
    stage.classList.add('dragging');
  });
  stage.addEventListener('pointermove', (e) => {
    const was = pointers.get(e.pointerId);
    if (!was || !img) return;
    const now = local(e);
    pointers.set(e.pointerId, now);
    if (pointers.size === 2 && pinch) {
      const [a, b] = [...pointers.values()];
      zoomTo(pinch.s * Math.hypot(a[0] - b[0], a[1] - b[1]) / pinch.d, (a[0] + b[0]) / 2, (a[1] + b[1]) / 2);
    } else if (pointers.size === 1) {
      x += now[0] - was[0]; y += now[1] - was[1];
      fitted = false;
      paint();
    }
  });
  const lift = (e) => {
    pointers.delete(e.pointerId);
    if (pointers.size < 2) pinch = null;
    if (!pointers.size) stage.classList.remove('dragging');
  };
  stage.addEventListener('pointerup', lift);
  stage.addEventListener('pointercancel', lift);

  dialog.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft' && files.length > 1) go(-1);
    else if (e.key === 'ArrowRight' && files.length > 1) go(1);
    else if ((e.key === '+' || e.key === '=') && img) zoomBy(1.25);
    else if (e.key === '-' && img) zoomBy(1 / 1.25);
    else if (e.key === '0' && img) fit();
    else return;
    e.preventDefault();
  });
  const resized = new ResizeObserver(() => { if (fitted) fit(); });
  function close() {
    resized.disconnect();
    if (dialog.open) dialog.close();
    dialog.remove();
    if (back?.isConnected) back.focus();
  }
  dialog.addEventListener('close', close);
  document.body.append(dialog);
  dialog.showModal();
  resized.observe(stage);
  show();
}
