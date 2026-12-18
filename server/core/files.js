// File helpers shared by the brain viewer, chat attachments, shared settings and the updaters:
// reading JSON, streaming files out, receiving uploads, and replacing a file safely.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { pipeline } from 'node:stream/promises';

// A JSON file's contents, or null if it's missing or unreadable.
export const readJsonFile = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };

// "1 byte", "12 KB", "3.4 MB": sizes as messages show them.
export const sizeText = (b) => (b < 1024 ? `${b} ${b === 1 ? 'byte' : 'bytes'}` : b < 1048576 ? `${Math.round(b / 1024)} KB` : `${(b / 1048576).toFixed(1)} MB`);

// Content-Disposition with an ASCII fallback name for old clients and the real name in UTF-8.
export const disposition = (name, inline = false) =>
  `${inline ? 'inline' : 'attachment'}; filename="${name.replace(/[^\x20-\x7e]|["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`;

// A response writer that streams a file, or a byte range of it ({ start, end }). It settles
// when the file is sent or the client goes away. pipeline closes the file either way: a plain
// pipe() leaves it open when the client aborts (a video player seeking, an app's frame
// reloading), and on Windows an open file blocks renaming or deleting its folder.
export const streamFile = (file, range) => (res) => pipeline(fs.createReadStream(file, range), res)
  .catch((err) => { if (err.code !== 'ERR_STREAM_PREMATURE_CLOSE') throw err; });

// Windows refuses to rename or replace a file while another program briefly holds it.
export const isLocked = (err) => ['EPERM', 'EBUSY', 'EACCES'].includes(err?.code);

// A temporary name beside `file`. The brain viewer hides names of this shape, so a save or
// upload in progress never shows up in the tree.
export const tempBeside = (file) => path.join(path.dirname(file), `.${path.basename(file)}.nova-${crypto.randomBytes(4).toString('hex')}.tmp`);

// Replaces `file` with `data` all at once: written beside it, then renamed over it, retrying
// a few times while Windows has it locked. Throws the file system's error if that fails.
export async function replaceFile(file, data, { mode } = {}) {
  const temp = tempBeside(file);
  fs.writeFileSync(temp, data, { mode });
  for (let attempt = 0; ; attempt++) {
    try { fs.renameSync(temp, file); return; } catch (err) {
      if (attempt < 5 && isLocked(err)) { await new Promise((r) => setTimeout(r, 150)); continue; }
      try { fs.unlinkSync(temp); } catch {}
      throw err;
    }
  }
}

// Streams a request body into `file`, which must not exist yet, refusing it once it passes
// `limit` bytes with the error tooBig() makes. A partial file is removed. Resolves with the size.
export async function receiveFile(req, file, limit, tooBig) {
  if (Number(req.headers['content-length']) > limit) throw tooBig();
  const out = fs.createWriteStream(file, { flags: 'wx' });
  let size = 0;
  try {
    for await (const chunk of req) {
      size += chunk.length;
      if (size > limit) throw tooBig();
      if (!out.write(chunk)) await once(out, 'drain');
    }
    out.end();
    await once(out, 'finish');
    return size;
  } catch (err) {
    out.destroy();
    try { fs.unlinkSync(file); } catch {}
    throw err;
  }
}

// Video for a player (the brain viewer, chat previews). Browsers fetch video in byte ranges to
// seek (and Safari won't play without them), so one "bytes=start-end" range is honoured with a
// 206. Several ranges, or one past the end, get 416; no Range header gets the whole file.
export function videoResponse(file, type, size, range) {
  const base = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache' };
  if (!range) return { status: 200, headers: { ...base, 'Content-Length': size }, write: streamFile(file) };
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
  let start = m && m[1] !== '' ? Number(m[1]) : null;
  let end = m && m[2] !== '' ? Number(m[2]) : null;
  if (m && start === null && end !== null) { start = Math.max(0, size - end); end = size - 1; } // the last N bytes
  if (!m || start === null || start >= size || (end !== null && end < start)) {
    return { status: 416, headers: { ...base, 'Content-Range': `bytes */${size}`, 'Content-Length': 0 }, write: async (res) => res.end() };
  }
  end = end === null ? size - 1 : Math.min(end, size - 1);
  return { status: 206, headers: { ...base, 'Content-Length': end - start + 1, 'Content-Range': `bytes ${start}-${end}/${size}` },
    write: streamFile(file, { start, end }) };
}
