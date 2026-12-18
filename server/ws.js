// The WebSocket: one per browser tab, signed in with the same cookie as the HTTP API and
// origin-checked to stop cross-site hijacking. Browsers send chat actions here (new, open,
// older, send, edit, full_history, answer, mode, interrupt, front); the server pushes chat events, meta and notices to every
// tab of the profile through hub.js. See the wiki's websocket-protocol page for each message.
// Proxies such as Cloudflare Tunnel close a socket that's quiet for a minute or two, and a phone
// that sleeps leaves sockets that never close, so both ends keep a heartbeat: browsers send
// 'ping' (answered with 'pong'), and the server pings each socket and drops any that miss one.
import { WebSocketServer } from 'ws';
import { UserError } from './core/errors.js';
import { hub } from './core/hub.js';
import { sameOrigin } from './http/respond.js';
import { profileFrom } from './accounts/auth.js';
import { publicMeta } from './claude/meta.js';
import { existingRunner, PERMISSION_MODES, EFFORTS } from './chat/runner.js';
import { ownedChat, createChat, sendMessage, editMessage, loadFullHistory, changeMode, openChat, olderMessages } from './chat/chats.js';

export function attachSockets(server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });
  const beat = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.missed) { ws.terminate(); continue; }
      ws.missed = true;
      ws.ping();
    }
  }, 30000);
  beat.unref();
  wss.on('close', () => clearInterval(beat));
  server.on('upgrade', (req, socket, head) => {
    const profile = profileFrom(req);
    if (!profile || !sameOrigin(req) || new URL(req.url, 'http://x').pathname !== '/ws') {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      return socket.destroy();
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      hub.add(profile, ws);
      ws.on('pong', () => { ws.missed = false; });
      ws.send(JSON.stringify({ t: 'meta', meta: publicMeta() }));
      ws.on('message', (raw) => handle(profile, ws, raw).catch((err) =>
        ws.send(JSON.stringify({ t: 'error', message: err.message }))));
    });
  });
  return wss;
}

async function handle(profile, ws, raw) {
  const m = JSON.parse(raw);
  const reply = (payload) => ws.send(JSON.stringify(payload));
  const effort = EFFORTS.includes(m.effort) ? m.effort : undefined;
  const model = typeof m.model === 'string' && m.model ? m.model : undefined;
  const mode = PERMISSION_MODES.includes(m.mode) ? m.mode : undefined;
  // A refusal about a chat shows in that chat's transcript.
  const refuse = (message) => reply({ t: 'error', chatId: m.chatId, message });

  switch (m.t) {
    case 'ping':
      return reply({ t: 'pong' });
    case 'front': // whether this tab is open and in front; push notifications wait while one is
      ws.front = m.on === true;
      return;
    case 'new':
      return reply({ t: 'created', chatId: createChat(profile, { model, effort, categoryId: m.categoryId }) });
    case 'open': {
      const chat = await openChat(profile, m.chatId, typeof m.from === 'string' ? m.from : null);
      if (!chat) return reply({ t: 'error', message: 'Chat not found.' });
      reply({ t: 'history', chatId: m.chatId, messages: chat.messages, more: chat.more, state: chat.state, delivered: chat.delivered });
      for (const p of chat.replay) reply(p);
      return;
    }
    // The reader scrolled up a long chat: the chunk before the first message the tab shows.
    case 'older': {
      if (!ownedChat(profile, m.chatId)) return reply({ t: 'error', message: 'Chat not found.' });
      const chunk = await olderMessages(profile, m.chatId, m.before);
      return reply({ t: 'history_older', chatId: m.chatId, before: m.before, ...chunk });
    }
    case 'send':
    case 'edit':
    case 'full_history': {
      const row = ownedChat(profile, m.chatId);
      if (!row) return reply({ t: 'error', message: 'Chat not found.' });
      const text = String(m.text || '').trim();
      try {
        // resume: the user's answer when the composer asked how to reopen a long, cold chat.
        const resume = m.resume === 'fresh' || m.resume === 'full' ? m.resume : undefined;
        // interject: 'now' stops what Nova is doing to read a message sent mid-reply; otherwise it waits for the next step.
        const interject = m.interject === 'now' ? 'now' : 'next';
        if (m.t === 'send') await sendMessage(profile, row, { text, attachments: m.attachments, voice: m.voice === true, model, effort, mode, clientId: m.clientId, resume, interject });
        else if (m.t === 'full_history') await loadFullHistory(profile, row, { voice: m.voice === true, model, effort, mode, clientId: m.clientId });
        else await editMessage(profile, row, { uuid: String(m.uuid || ''), text, voice: m.voice === true, model, effort, mode, clientId: m.clientId });
      } catch (err) {
        if (!(err instanceof UserError)) throw err;
        refuse(err.message);
      }
      return;
    }
    case 'answer':
      existingRunner(profile, m.chatId)?.answer(m.reqId, m.result || { behavior: 'deny' });
      return;
    case 'mode': {
      const row = ownedChat(profile, m.chatId);
      if (!row) return reply({ t: 'error', message: 'Chat not found.' });
      if (!mode) return refuse('That permission mode isn\'t available in Nova.');
      return changeMode(profile, row, mode);
    }
    case 'interrupt':
      await existingRunner(profile, m.chatId)?.interrupt();
  }
}
