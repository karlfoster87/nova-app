// The chat transcript: turns Agent SDK messages (the live stream or saved history) into DOM,
// with tool cards, sub-agent tasks, and permission and question cards. One Transcript per chat;
// chats.js feeds it server events and mounts the open one. It also tracks what Claude is doing
// (activity, running and recently finished agents) for the presence panel.
import { h, svgIcon, copyText, COPY_ICON, COPIED_ICON } from '../lib/dom.js';
import { renderMarkdown } from '../lib/markdown.js';
import { fileChip } from '../lib/widgets.js';
import { confirmDialog } from '../lib/dialog.js';
import { toolLabel } from '../lib/format.js';
import { mediaPaths, inputPaths, showTurnMedia, LOOK_ONLY, embedLocal, showEmbeds } from './media.js';

// The manifest a message with attachments carries (server/chat/uploads.js messageContent),
// turned back into files for capsules: "- name (size, type) [id]: path".
function parseManifest(text) {
  return text.split('\n').map((line) => /^- (.+) \(([^,]+), ([^)]+)\) \[([0-9a-f-]{36})\]: /.exec(line))
    .filter(Boolean).map(([, name, sizeText, type, id]) => ({ id, name, sizeText, type }));
}

export const AGENT_TOOLS = new Set(['Task', 'Agent']);
// File and shell tools. Their cards are hidden from profiles with the User role (chat.css
// .simple-chat), since the commands and file contents mean little to a non-technical reader;
// admins still see them. Permission prompts for them always show.
const TECH_TOOLS = new Set(['Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'NotebookRead', 'Bash', 'BashOutput', 'KillShell', 'KillBash', 'PowerShell', 'Glob', 'Grep', 'LS']);

// Speaker icons for a turn's gutter.
const TURN_ICONS = {
  user: ['M20 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 20 12Z'],
  assistant: ['M12 2.5 20.2 7.2v9.6L12 21.5l-8.2-4.7V7.2Z', 'M12 7v10M7.7 9.5l8.6 5M7.7 14.5l8.6-5']
};
const turnIcon = (kind) => svgIcon(TURN_ICONS[kind], { class: 'turn-icon' });

// Reply text as markdown, with a copy button on each code block. The button sits in a wrapper
// rather than the <pre>, so it stays put when a long line scrolls sideways (copyText, lib/dom.js).
const EDIT_ICON = ['M4 20h4L19 9l-4-4L4 16Z', 'M13.5 6.5l4 4'];
function copyButton(pre) {
  const btn = h('button', { type: 'button', class: 'icon-btn code-copy', title: 'Copy code', 'aria-label': 'Copy code' }, svgIcon(COPY_ICON));
  const reset = () => { btn.replaceChildren(svgIcon(COPY_ICON)); btn.title = 'Copy code'; btn.classList.remove('copied'); };
  btn.addEventListener('click', async () => {
    let ok = true;
    try { await copyText(pre.textContent.replace(/\n$/, '')); } catch { ok = false; }
    btn.replaceChildren(svgIcon(ok ? COPIED_ICON : COPY_ICON));
    btn.title = ok ? 'Copied' : 'Couldn\'t copy. Select the code and copy it instead.';
    btn.classList.toggle('copied', ok);
    clearTimeout(btn.timer);
    btn.timer = setTimeout(reset, 1500);
  });
  return btn;
}
// chatId: markdown images of local files show through the chat's media route (media.js); without
// one (text still streaming in) they show as their alt text until the reply is complete.
function setProse(el, text, chatId = null) {
  el.innerHTML = renderMarkdown(embedLocal(text, chatId));
  if (chatId) showEmbeds(el);
  for (const pre of el.querySelectorAll('pre')) {
    const wrap = h('div', { class: 'code-block' });
    pre.replaceWith(wrap);
    wrap.append(pre, copyButton(pre));
  }
}
// A message's time: saved transcripts may carry an ISO timestamp; live ones are now.
const whenOf = (m) => { const t = Date.parse(m?.timestamp || ''); return Number.isNaN(t) ? null : t; };
const hhmm = (at) => new Date(at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
// An agent that finished stays in the presence panel this long, showing how it ended.
const LINGER_MS = 30 * 1000;

export function toolSummary(name, input = {}) {
  if (name.startsWith('mcp__nova__')) {
    const text = input.title || String(input.text || '').split('\n').find((l) => l.trim()) || '';
    return text || (input.state ? input.state.replace('_', ' ') : input.day || '');
  }
  const pick = input.command || input.file_path || input.path || input.pattern || input.url ||
    input.query || input.description || input.subagent_type || input.notebook_path;
  if (pick) return String(pick).split('\n')[0];
  const first = Object.values(input).find((v) => typeof v === 'string');
  return first ? first.split('\n')[0] : '';
}

function resultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c) => (c.type === 'text' ? c.text : `[${c.type}]`)).join('\n');
  return JSON.stringify(content, null, 2);
}

export class Transcript {
  constructor(chatId, { onAnswer, onEdit, onLoadFull, onOlder, onChange, where, loading }) {
    this.chatId = chatId;
    this.where = where; // category name shown on an empty new chat
    this.onAnswer = onAnswer;
    this.onEdit = onEdit; // (uuid, text): send an edited message again
    this.onLoadFull = onLoadFull; // the chat continued from a summary: load its full history instead
    this.onOlder = onOlder; // (uuid): ask for the history before this message (a long chat opens with its end)
    this.more = null;         // the uuid the shown history starts at, while there's more before it
    this.moreEl = null;       // the "earlier messages" row at the top
    this.onChange = onChange || (() => {});
    this.el = h('div', { class: 'transcript-inner' });
    this.tools = new Map();   // tool_use_id -> { el, status, body, sub, name, input, done, task }
    this.tasks = new Map();   // task_id -> sub-agent task, kept until the SDK reports it finished
    this.asks = new Map();    // reqId -> card element
    this.live = null;         // current streaming assistant message
    this.turn = null;         // the assistant turn being written: { el, body }
    this.queue = null;        // messages sent mid-reply that Nova hasn't read yet, kept at the end
    this.ended = [];          // agents that finished recently, for the presence panel
    this.activity = 'idle';   // idle | thinking | writing | tool
    this.activityLabel = '';
    this.empty = true;
    if (!loading) this.showEmpty(); // a saved chat stays blank until its history arrives
  }

  showEmpty() {
    const mark = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    mark.setAttribute('viewBox', '0 0 32 32');
    mark.setAttribute('class', 'empty-mark');
    mark.setAttribute('aria-hidden', 'true');
    mark.innerHTML = '<path d="M16 2.5 27.7 9.3v13.4L16 29.5 4.3 22.7V9.3Z"/><circle cx="16" cy="16" r="6.5"/><circle cx="16" cy="16" r="2.2"/>';
    this.el.replaceChildren(h('div', { class: 'empty' }, mark,
      h('h2', {}, this.where ? `Start a chat in ${this.where}` : 'Start a chat'), h('p', {}, 'Nova works from your brain folder and this profile\'s notes.')));
  }

  append(node, parent) {
    if (this.empty) { this.el.replaceChildren(); this.empty = false; }
    if (!parent && this.queue?.isConnected) this.el.insertBefore(node, this.queue); // waiting messages stay last
    else (parent || this.el).append(node);
    this.onChange();
  }

  setActivity(activity, label = '') { this.activity = activity; this.activityLabel = label; }

  // ---- Turns -----------------------------------------------------------
  // Each turn is an icon, the speaker and time, then what was said. Everything Claude
  // does between two user messages (text, thinking, tools, prompts) shares one turn.
  startTurn(kind, at, parent) {
    const body = h('div', { class: 'turn-body' });
    const time = at ? h('time', { class: 'turn-time', datetime: new Date(at).toISOString() }, hhmm(at)) : null;
    const head = h('div', { class: 'turn-head' }, h('span', { class: 'turn-name' }, kind === 'user' ? 'You' : 'Nova'), time);
    const el = h('article', { class: `turn turn-${kind}` }, turnIcon(kind), head, body);
    this.append(el, parent);
    return { el, head, body };
  }

  assistantBody(at = Date.now()) {
    if (!this.turn) this.turn = this.startTurn('assistant', at);
    return this.turn.body;
  }

  // The turn Nova was writing is over: the pictures and videos it made show under it (media.js).
  endTurn() {
    if (this.turn?.media?.length) showTurnMedia(this.chatId, this.turn.body, this.turn.media);
    this.turn = null;
  }

  noteMedia(paths) { if (this.turn && paths.length) (this.turn.media ??= []).push(...paths); }

  // Into the current turn if there is one, else on its own.
  appendInTurn(node) {
    if (this.turn) { this.turn.body.append(node); this.onChange(); } else this.append(node);
  }

  // ---- User side -------------------------------------------------------
  // uuid: the message's id in the session, which makes it editable. Slash commands aren't:
  // Claude Code records them as something other than the message sent.
  // queued ('next' | 'now'): sent while Nova was replying and not read yet. It waits at the end,
  // below whatever Nova is still writing, until placeQueued moves it to where Nova read it.
  addUser(text, files = [], at = Date.now(), uuid = null, queued = null) {
    if (queued && this.el.querySelector(`.turn-user[data-uuid="${CSS.escape(uuid)}"]`)) return; // replayed on reopen
    if (!queued) this.endTurn();
    else if (!this.queue?.isConnected) { this.queue = h('div', { class: 'queued-list' }); this.append(this.queue); }
    const { el, head, body } = this.startTurn('user', at, queued ? this.queue : null);
    if (queued) {
      el.classList.add('queued');
      el.dataset.uuid = uuid;
      head.append(h('span', { class: 'turn-queued' }, queued === 'now' ? 'Stopping Nova to read this' : 'Nova reads this at its next step'));
    }
    const chips = files.length ? h('ul', { class: 'file-chips' }, files.map((f) => fileChip(f, { href: `/api/uploads/${f.id}` }))) : null;
    const msg = h('div', { class: 'msg-user' }, text || null, chips);
    body.append(msg);
    if (uuid && this.onEdit && !text.startsWith('/')) {
      el.dataset.uuid = uuid;
      head.append(h('button', { type: 'button', class: 'icon-btn turn-edit', title: 'Edit message', 'aria-label': 'Edit message',
        onclick: () => this.editUser(el, msg, text, chips) }, svgIcon(EDIT_ICON)));
    }
    this.onChange();
  }

  // Swaps a message for a box to rewrite it in. Sending replaces the message and everything
  // after it (chats.js onEdit, then the server's rewound); Esc or Cancel puts it back.
  editUser(el, msg, text, chips) {
    if (el.classList.contains('editing')) return;
    el.classList.add('editing');
    const input = h('textarea', { class: 'edit-input', rows: 1, 'aria-label': 'Edit message' });
    input.value = text;
    const grow = () => { input.style.height = 'auto'; input.style.height = `${Math.min(input.scrollHeight, 320)}px`; };
    const later = el.nextElementSibling !== null;
    const done = () => { form.replaceWith(msg); el.classList.remove('editing'); this.onChange(); };
    const submit = () => {
      const value = input.value.trim();
      if (!value && !chips) return input.focus();
      if (value === text) return done();
      this.onEdit(el.dataset.uuid, value);
    };
    const form = h('form', { class: 'edit-form', onsubmit: (e) => { e.preventDefault(); submit(); } },
      input, chips ? chips.cloneNode(true) : null,
      h('div', { class: 'edit-foot' },
        h('span', { class: 'edit-hint' }, later
          ? 'Sending replaces this message and everything after it. Changes Nova made to files stay.'
          : 'Enter to send, Shift+Enter for a new line, Esc to cancel.'),
        h('div', { class: 'edit-actions' }, h('button', { type: 'button', class: 'text-btn', onclick: done }, 'Cancel'),
          h('button', { type: 'submit', class: 'send-btn' }, 'Send'))));
    input.addEventListener('input', grow);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); done(); }
      else if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); }
    });
    msg.replaceWith(form);
    grow();
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
    this.onChange();
  }

  // Where a long chat carried on in a fresh session from Nova's summary of it (server
  // chat/handoff.js). Only the latest can load the full history instead, so earlier ones lose
  // the link. Everything above stays readable.
  addContinued(canLoad = true) {
    for (const old of this.el.querySelectorAll('.continued-load')) old.remove();
    this.endTurn();
    const load = canLoad && this.onLoadFull ? h('span', { class: 'continued-load' }, '· ',
      h('button', { type: 'button', onclick: () => this.onLoadFull() }, 'Load full history')) : null;
    this.append(h('div', { class: 'continued', role: 'note' }, h('span', {}, 'Continued from summary'), load));
  }

  // An edited message was sent again: it and everything after it leave the transcript, and
  // the new version arrives as an ordinary user_echo. A marker just above it goes too, as the
  // new version brings its own.
  rewind(uuid) {
    const from = [...this.el.querySelectorAll('.turn-user')].find((t) => t.dataset.uuid === uuid);
    if (!from) return false; // not shown: an earlier chunk of a long chat, so chats.js reopens it
    if (from.previousElementSibling?.classList.contains('continued')) from.previousElementSibling.remove();
    while (from.nextSibling) from.nextSibling.remove();
    from.remove();
    for (const [id, t] of this.tools) if (!t.el.isConnected) this.tools.delete(id);
    for (const [id, card] of this.asks) if (!card.isConnected) this.asks.delete(id);
    this.turn = null;
    this.live = null;
    if (!this.el.children.length) { this.empty = true; this.showEmpty(); }
    this.onChange();
  }

  // Nova read a message sent mid-reply (the server's interjected): it moves from the end to here,
  // and what Nova does next starts a turn below it.
  placeQueued(uuid) {
    const el = this.queue?.querySelector(`.turn-user[data-uuid="${CSS.escape(uuid)}"]`);
    if (!el) return;
    el.classList.remove('queued');
    el.querySelector('.turn-queued')?.remove();
    this.live = null;
    this.endTurn();
    this.append(el);
    if (!this.queue.children.length) { this.queue.remove(); this.queue = null; }
  }

  // A waiting message Nova will never read (Stop, or the chat's process ended).
  dropQueued(uuid) {
    this.queue?.querySelector(`.turn-user[data-uuid="${CSS.escape(uuid)}"]`)?.remove();
    if (this.queue && !this.queue.children.length) { this.queue.remove(); this.queue = null; }
    this.onChange();
  }

  // While Nova works, messages can't be edited (the server refuses too).
  setBusy(on) { this.el.classList.toggle('busy', on); }

  addNotice(text, isError = false) {
    this.appendInTurn(h('div', { class: `notice${isError ? ' error' : ''}` }, text));
  }

  // ---- Assistant blocks ------------------------------------------------
  makeThinking(text, open = false) {
    const body = h('div', { class: 'body' }, text || '');
    return { el: h('details', { class: 'block thinking', open }, h('summary', {}, 'Thinking'), body), body };
  }

  makeTool(block) {
    const status = h('span', { class: 'tool-status running' }, 'running');
    const detail = h('span', { class: 'summary-detail' }, toolSummary(block.name, block.input));
    const inputPre = h('pre', {}, JSON.stringify(block.input || {}, null, 2));
    const sub = AGENT_TOOLS.has(block.name) ? h('div', { class: 'subagent' }) : null;
    const body = h('div', { class: 'body' }, inputPre, sub);
    const el = h('details', { class: `block tool${TECH_TOOLS.has(block.name) ? ' tech' : ''}` }, h('summary', {}, h('span', { class: 'tool-name' }, toolLabel(block.name)), detail, status), body);
    const prev = this.tools.get(block.id); // the streamed version of this call, if any
    const entry = { el, status, body, sub, inputPre, detail, name: block.name, input: block.input || {}, done: false,
      startedAt: prev?.startedAt || Date.now() };
    this.tools.set(block.id, entry);
    if (prev?.task) this.syncTaskTool(prev.task);
    return entry;
  }

  renderContent(content, container) {
    for (const block of content || []) {
      if (block.type === 'text' && block.text?.trim()) {
        const div = h('div', { class: 'prose' }); setProse(div, block.text, this.chatId); container.append(div);
      } else if (block.type === 'thinking' && block.thinking) {
        container.append(this.makeThinking(block.thinking).el);
      } else if (block.type === 'redacted_thinking') {
        container.append(this.makeThinking('(Thinking not shown for this turn.)').el);
      } else if (block.type === 'tool_use') {
        container.append(this.makeTool(block).el);
      }
    }
  }

  attachResults(content) {
    for (const block of content || []) {
      if (block.type !== 'tool_result') continue;
      const t = this.tools.get(block.tool_use_id);
      if (!t) continue;
      // A background agent's tool result is only a "launched" placeholder; the task decides when it's done.
      if (t.task?.status !== 'running') {
        if (!t.done && AGENT_TOOLS.has(t.name) && !t.task) this.endAgent(block.tool_use_id, t, block.is_error ? 'failed' : 'done');
        t.done = true;
        t.status.textContent = block.is_error ? 'error' : 'done';
        t.status.className = 'tool-status';
        if (block.is_error) t.el.classList.add('error');
      }
      const text = resultText(block.content);
      if (!LOOK_ONLY.has(t.name)) this.noteMedia(mediaPaths(text));
      if (text) t.body.append(h('pre', {}, text.length > 20000 ? text.slice(0, 20000) + '\n…' : text));
    }
    this.onChange();
  }

  // ---- Live stream -----------------------------------------------------
  handleStream(ev) {
    if (ev.type === 'message_start') {
      this.live = { el: h('div', { class: 'msg-assistant live' }), blocks: [] };
      this.assistantBody().append(this.live.el);
      this.onChange();
      return;
    }
    if (!this.live) return;
    if (ev.type === 'content_block_start') {
      const cb = ev.content_block;
      let b;
      if (cb.type === 'text') {
        b = { type: 'text', buf: '', el: h('div', { class: 'prose' }) };
        this.setActivity('writing');
      } else if (cb.type === 'thinking') {
        const t = this.makeThinking('', true);
        b = { type: 'thinking', el: t.el, body: t.body };
        this.setActivity('thinking');
      } else if (cb.type === 'tool_use') {
        const t = this.makeTool({ ...cb, input: {} });
        b = { type: 'tool_use', el: t.el, entry: t, json: '' };
        this.setActivity('tool', toolLabel(cb.name));
      } else return;
      this.live.blocks[ev.index] = b;
      this.live.el.append(b.el);
      this.onChange();
    } else if (ev.type === 'content_block_delta') {
      const b = this.live.blocks[ev.index];
      if (!b) return;
      const d = ev.delta;
      if (d.type === 'text_delta') { b.buf += d.text; this.scheduleMarkdown(b); }
      else if (d.type === 'thinking_delta') { b.body.textContent += d.thinking; this.onChange(); }
      else if (d.type === 'input_json_delta') { b.json += d.partial_json; b.entry.inputPre.textContent = b.json; }
    }
  }

  scheduleMarkdown(b) {
    if (b.pending) return;
    b.pending = true;
    requestAnimationFrame(() => { b.pending = false; setProse(b.el, b.buf); this.onChange(); });
  }

  // Final assistant message replaces whatever was streamed for it.
  handleAssistant(msg, parentId) {
    const content = msg.message?.content || [];
    // Files it names count for the turn, once there is one (a saved reply starts its turn below).
    const noteFiles = () => {
      for (const b of content) {
        if (b.type === 'text') this.noteMedia(mediaPaths(b.text));
        else if (b.type === 'tool_use') this.noteMedia(inputPaths(b.name, b.input));
      }
    };
    if (parentId) {
      noteFiles();
      const parent = this.tools.get(parentId);
      if (parent?.sub) { this.renderContent(content, parent.sub); this.onChange(); }
      // A sub-agent calling a tool shows as a burst of activity on its presence row.
      if (parent && content.some((b) => b.type === 'tool_use')) {
        parent.activeAt = Date.now();
        for (const task of this.tasks.values()) if (task.toolUseId === parentId) task.activeAt = Date.now();
      }
      return;
    }
    const el = h('div', { class: 'msg-assistant' });
    this.renderContent(content, el);
    if (this.live) { this.live.el.replaceWith(el); this.live = null; this.onChange(); }
    else { this.assistantBody(whenOf(msg) || Date.now()).append(el); this.onChange(); }
    noteFiles();
    const running = [...this.tools.values()].find((t) => !t.done);
    if (running) this.setActivity('tool', toolLabel(running.name));
  }

  handleSdk(msg) {
    switch (msg.type) {
      case 'stream_event':
        if (!msg.parent_tool_use_id) this.handleStream(msg.event);
        break;
      case 'assistant':
        this.handleAssistant(msg, msg.parent_tool_use_id);
        break;
      case 'user':
        if (Array.isArray(msg.message?.content)) this.attachResults(msg.message.content);
        break;
      case 'result': {
        this.live = null;
        this.setActivity('idle');
        for (const [id, t] of this.tools) {
          if (!t.done && t.task?.status !== 'running') {
            if (AGENT_TOOLS.has(t.name) && !t.task) this.endAgent(id, t, 'stopped');
            t.done = true; t.status.textContent = 'stopped'; t.status.className = 'tool-status';
          }
        }
        const secs = Math.round((msg.duration_ms || 0) / 1000);
        const bits = [`${secs}s`];
        if (msg.num_turns > 1) bits.push(`${msg.num_turns} steps`);
        if (msg.subtype && msg.subtype !== 'success') bits.push(msg.subtype.replace(/_/g, ' '));
        this.appendInTurn(h('div', { class: 'turn-meta' }, bits.join(', ')));
        this.endTurn();
        break;
      }
      case 'system':
        if (msg.subtype === 'compact_boundary') this.addNotice('Earlier context was summarised to make room.');
        else if (msg.subtype?.startsWith('task_')) this.handleTask(msg);
        break;
    }
  }

  // ---- Sub-agent tasks -------------------------------------------------
  // Agents often run in the background: their Agent tool call returns at once and
  // the real lifecycle arrives as task_started / task_progress / task_notification.
  handleTask(msg) {
    let task = this.tasks.get(msg.task_id);
    if (!task) {
      if (msg.subtype !== 'task_started' && msg.subtype !== 'task_progress') return;
      if (msg.ambient || msg.skip_transcript) return;
      const isAgent = msg.task_type === 'local_agent' || msg.subagent_type || AGENT_TOOLS.has(this.tools.get(msg.tool_use_id)?.name);
      if (!isAgent) return;
      task = {
        id: msg.task_id, toolUseId: msg.tool_use_id, status: 'running',
        name: msg.subagent_type || 'Sub-agent', description: msg.description || '',
        startedAt: Date.now() - (msg.usage?.duration_ms || 0)
      };
      this.tasks.set(msg.task_id, task);
      // Its tool call may have been counted as finished before the task was known.
      this.ended = this.ended.filter((e) => e.id !== msg.tool_use_id);
    }
    if (msg.description) task.description = msg.description;
    if (msg.subtype === 'task_progress') {
      task.lastTool = msg.last_tool_name || task.lastTool;
      task.summary = msg.summary || task.summary;
      const uses = msg.usage?.tool_uses ?? task.toolUses;
      if (uses > (task.toolUses || 0) || (msg.last_tool_name && msg.last_tool_name !== task.lastToolSeen)) task.activeAt = Date.now();
      task.lastToolSeen = msg.last_tool_name || task.lastToolSeen;
      task.toolUses = uses;
      if (msg.usage?.duration_ms) task.startedAt = Date.now() - msg.usage.duration_ms;
    } else if (msg.subtype === 'task_updated') {
      const s = msg.patch?.status;
      if (s === 'completed' || s === 'failed' || s === 'killed') task.status = s === 'killed' ? 'stopped' : s;
    } else if (msg.subtype === 'task_notification') {
      task.status = msg.status;
      if (msg.usage?.tool_uses != null) task.toolUses = msg.usage.tool_uses;
    }
    this.syncTaskTool(task);
    if (task.status !== 'running') {
      this.tasks.delete(task.id);
      this.endAgent(task.id, task, { completed: 'done', failed: 'failed' }[task.status] || 'stopped');
    }
    this.onChange();
  }

  // Remembers a finished agent for a short while, so the presence panel can show how it ended.
  endAgent(id, a, state) {
    if (this.ended.some((e) => e.id === id)) return;
    const isCall = AGENT_TOOLS.has(a.name); // a foreground Agent call rather than a tracked task
    this.ended.push({ id, name: isCall ? a.input?.subagent_type || 'Sub-agent' : a.name,
      task: (isCall ? a.input?.description : a.description) || '', toolUses: a.toolUses, startedAt: a.startedAt, endedAt: Date.now(), state });
  }

  syncTaskTool(task) {
    const t = this.tools.get(task.toolUseId);
    if (!t) return;
    t.task = task;
    const running = task.status === 'running';
    t.done = !running;
    t.status.textContent = running ? 'running' : { completed: 'done', failed: 'error', stopped: 'stopped' }[task.status] || task.status;
    t.status.className = running ? 'tool-status running' : 'tool-status';
    t.el.classList.toggle('error', task.status === 'failed');
  }

  // The Claude process ended, so nothing it started is still running.
  endTasks() {
    for (const task of this.tasks.values()) { task.status = 'stopped'; this.syncTaskTool(task); this.endAgent(task.id, task, 'stopped'); }
    this.tasks.clear();
    this.onChange();
  }

  // ---- Saved history ---------------------------------------------------
  // more: the uuid the messages start at when the chat has earlier ones (server chat/chats.js
  // chunkBefore), which the row at the top asks for.
  loadHistory(messages, more = null) {
    this.tools.clear();
    this.tasks.clear();
    this.ended = [];
    this.turn = null;
    this.queue = null;
    this.el.replaceChildren();
    this.empty = true;
    this.moreEl = null;
    this.start = messages[0]?.uuid || null; // where the shown history begins, for a reopen to keep
    if (!messages.length) { this.showEmpty(); return; }
    this.replay(messages);
    this.endTurn();
    this.finishTools(this.tools.keys());
    this.setMore(more);
  }

  // An earlier chunk of a long chat, put above what's shown. It's built in a detached element
  // with the turn state put aside, so the live end of the chat carries on as it was.
  prependHistory(messages, more = null) {
    const keep = { el: this.el, turn: this.turn, live: this.live, queue: this.queue, empty: this.empty, onChange: this.onChange };
    const known = new Set(this.tools.keys());
    Object.assign(this, { el: h('div'), turn: null, live: null, queue: null, empty: false, onChange: () => {} });
    try {
      this.replay(messages);
      this.endTurn();
    } finally {
      const chunk = document.createDocumentFragment();
      chunk.append(...this.el.childNodes);
      Object.assign(this, keep);
      this.el.insertBefore(chunk, this.moreEl?.isConnected ? this.moreEl.nextSibling : this.el.firstChild);
    }
    this.finishTools([...this.tools.keys()].filter((id) => !known.has(id)));
    this.start = messages[0]?.uuid || this.start;
    this.setMore(more);
  }

  // Saved tool calls that never got a result.
  finishTools(ids) {
    for (const id of ids) {
      const t = this.tools.get(id);
      if (t && !t.done) { t.done = true; t.status.textContent = 'no result'; t.status.className = 'tool-status'; }
    }
  }

  // The row at the top of a long chat: it loads the chunk before as it scrolls into view, or
  // when pressed. Gone once the chat's start is shown.
  setMore(more) {
    this.more = more;
    this.loadingOlder = false;
    if (!more || !this.onOlder) { this.moreEl?.remove(); this.moreEl = null; this.watchMore?.disconnect(); return; }
    if (!this.moreEl) {
      const button = h('button', { type: 'button', onclick: () => this.loadOlder() }, 'Show earlier messages');
      this.moreEl = h('div', { class: 'history-more' }, button);
      this.watchMore = new IntersectionObserver((seen) => { if (seen.some((e) => e.isIntersecting)) this.loadOlder(); },
        { root: document.getElementById('transcript'), rootMargin: '800px 0px 0px 0px' });
      this.watchMore.observe(this.moreEl);
    }
    this.moreEl.firstChild.disabled = false;
    this.moreEl.firstChild.textContent = 'Show earlier messages';
    if (this.el.firstChild !== this.moreEl) this.el.prepend(this.moreEl);
    // Observing afresh reports at once, so a chunk too short to fill the view loads the next.
    this.watchMore.unobserve(this.moreEl);
    this.watchMore.observe(this.moreEl);
  }

  loadOlder() {
    if (!this.more || this.loadingOlder || !this.el.isConnected) return;
    this.loadingOlder = true;
    this.moreEl.firstChild.disabled = true;
    this.moreEl.firstChild.textContent = 'Loading earlier messages…';
    this.onOlder(this.more);
  }

  replay(messages) {
    for (const m of messages) {
      const content = m.message?.content;
      if (m.type === 'nova_continued') this.addContinued(m.canLoad);
      else if (m.type === 'assistant') this.handleAssistant(m, m.parent_tool_use_id);
      else if (m.type === 'user' && !m.parent_tool_use_id) {
        if (typeof content === 'string') this.addUser(content, [], whenOf(m), m.uuid);
        else if (Array.isArray(content)) {
          // The spoken-replies note (server/chat/chats.js VOICE_NOTE) is for Claude, not the reader, and
          // so is a fresh session's handoff, shown as the marker above instead.
          const texts = content.filter((c) => c.type === 'text' && !c.text.startsWith('<voice-reply>') && !c.text.startsWith('<previous-session>')).map((c) => c.text);
          const manifest = texts.find((t) => t.startsWith('<attachments>'));
          const files = manifest ? parseManifest(manifest) : [];
          let text = texts.filter((t) => t !== manifest).join('\n').trim();
          if (text.startsWith('<')) text = ''; // text Claude Code added itself, not typed by the user
          if (text || files.length) this.addUser(text, files, whenOf(m), m.uuid);
          this.attachResults(content);
        }
      } else if (m.type === 'user' && Array.isArray(content)) this.attachResults(content);
    }
  }

  // ---- Permission prompts and questions -------------------------------
  addPermission(req) {
    if (this.asks.has(req.reqId)) return;
    const card = req.toolName === 'AskUserQuestion' ? this.questionCard(req) : this.permissionCard(req);
    this.asks.set(req.reqId, card);
    this.appendInTurn(card);
  }

  permissionCard(req) {
    const decide = (behavior) => this.onAnswer(req.reqId, { behavior });
    // Nova's own tools name the task or note in the title, so their raw input (an id) is left out.
    const summary = toolSummary(req.toolName, req.input) || (req.toolName.startsWith('mcp__nova__') ? '' : JSON.stringify(req.input, null, 2));
    const rules = req.alwaysRules?.map(toolLabel).join('\n');
    const addFolder = async () => {
      if (!(await confirmDialog({ title: 'Let Nova use this folder in all your chats?', confirm: 'Add folder',
        message: `${req.folder}\n\nYou can remove it later in Settings, under Permissions.` }))) return;
      decide('add_folder');
    };
    return h('div', { class: 'ask', role: 'group', 'aria-label': 'Permission request' },
      h('h3', {}, req.title || `Allow Nova to use ${toolLabel(req.toolName)}?`),
      req.blockedPath ? h('p', { class: 'muted' }, `Outside the allowed folders: ${req.blockedPath}`) : null,
      summary ? h('pre', {}, summary) : null,
      rules ? h('p', { class: 'muted' }, req.alwaysRules.length > 1 ? 'Always allow saves these rules for your profile:' : 'Always allow saves this rule for your profile:') : null,
      rules ? h('pre', {}, rules) : null, // long rules scroll inside the block like the summary
      req.folder ? h('p', { class: 'muted' }, `Add this folder lets every chat in your profile use ${req.folder}`) : null,
      h('div', { class: 'row' },
        h('button', { class: 'send-btn', type: 'button', onclick: () => decide('allow') }, 'Allow once'),
        req.canRemember ? h('button', { class: 'text-btn', type: 'button', onclick: () => decide('allow_session') }, 'Allow for this chat') : null,
        rules ? h('button', { class: 'text-btn', type: 'button', onclick: () => decide('always') }, 'Always allow') : null,
        req.folder ? h('button', { class: 'text-btn', type: 'button', onclick: addFolder }, 'Add this folder') : null,
        h('button', { class: 'stop-btn', type: 'button', onclick: () => decide('deny') }, 'Deny')));
  }

  questionCard(req) {
    const questions = req.input?.questions || [];
    const groups = questions.map((q, qi) => {
      const type = q.multiSelect ? 'checkbox' : 'radio';
      const name = `${req.reqId}-${qi}`;
      const other = h('input', { class: 'other', type: 'text', placeholder: 'Or type your own answer' });
      const opts = q.options.map((o) => h('label', { class: 'option' },
        h('input', { type, name, value: o.label }), h('span', {}, o.label), o.description ? h('small', {}, o.description) : null));
      return { q, name, other, el: h('div', { class: 'question' }, h('p', {}, q.question), opts, other) };
    });
    const submit = () => {
      const answers = {};
      for (const g of groups) {
        const picked = [...card.querySelectorAll(`input[name="${g.name}"]:checked`)].map((i) => i.value);
        if (g.other.value.trim()) picked.push(g.other.value.trim());
        answers[g.q.question] = picked.join(', ');
      }
      this.onAnswer(req.reqId, { behavior: 'answer', answers });
    };
    const card = h('div', { class: 'ask', role: 'group', 'aria-label': 'Question from Nova' },
      h('h3', {}, questions.length > 1 ? 'Nova has a few questions' : 'Nova has a question'),
      groups.map((g) => g.el),
      h('div', { class: 'row' },
        h('button', { class: 'send-btn', type: 'button', onclick: submit }, 'Send answers'),
        h('button', { class: 'text-btn', type: 'button', onclick: () => this.onAnswer(req.reqId, { behavior: 'deny', message: 'The user skipped the question.' }) }, 'Skip')));
    return card;
  }

  resolveAsk(reqId) {
    const card = this.asks.get(reqId);
    if (!card) return;
    card.classList.add('resolved');
    card.querySelectorAll('input').forEach((i) => { i.disabled = true; });
    this.asks.delete(reqId);
  }

  get waiting() { return this.asks.size > 0; }

  // Tracked tasks first; then foreground Agent calls the SDK sent no task messages for.
  // state: starting (no tool calls yet), tool (called one in the last moments) or working.
  runningAgents() {
    const now = Date.now();
    const stateOf = (a) => (a.activeAt && now - a.activeAt < 2500 ? 'tool' : !a.toolUses && now - a.startedAt < 4000 ? 'starting' : 'working');
    const agents = [...this.tasks.values()].map((t) => ({
      id: t.id, name: t.name, task: t.description,
      detail: t.summary || (t.lastTool ? `Using ${t.lastTool}` : ''), toolUses: t.toolUses, startedAt: t.startedAt, state: stateOf(t)
    }));
    const tracked = new Set([...this.tasks.values()].map((t) => t.toolUseId));
    for (const [id, t] of this.tools) {
      if (!AGENT_TOOLS.has(t.name) || t.done || tracked.has(id)) continue;
      agents.push({ id, name: t.input.subagent_type || 'Sub-agent', task: t.input.description || '', detail: '', startedAt: t.startedAt, state: stateOf(t) });
    }
    return agents;
  }

  // Agents that finished in the last LINGER_MS, newest first: { ..., state: done | failed | stopped, endedAt }.
  recentAgents() {
    const now = Date.now();
    this.ended = this.ended.filter((e) => now - e.endedAt < LINGER_MS);
    return [...this.ended].reverse();
  }
}
