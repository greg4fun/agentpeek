// The hub (raw events → events with steps and facts), the session-log tailer and the local web
// server the page listens to. Binds to 127.0.0.1 by default; with --lan / --phone, remote LAN
// clients are strictly read-only watch viewers (no terminal input, no SSH relays, no /stop).
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hookEvents } from './sources.mjs';
import { AGENT_BY_ID, AGENTS, CONTROLS, LABELS, hasReader, listSources } from './agents.mjs';
import * as crypto from 'node:crypto';
import { createRecorder, recordingsDir } from './record.mjs';
import { summarize, toMarkdown } from './report.mjs';
import { sessionTree, treePage } from './tree.mjs';
import { KEYS, findTargets, matchTargets, paneText, rawBytes, sendTmux, terminalSetup } from './reach.mjs';
import { parseMenu, parsePanel } from './screen.mjs';
import { applyOutput, enrich, toolSteps } from './steps.mjs';
import { watchProcesses } from './proc.mjs';
import { createLinks, loadMachines, machinesFile } from './machines.mjs';

export const DEFAULT_PORT = 7348;
const WEB = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web', 'index.html');
const TREE_LIB = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tree.mjs');
const under = (p, root) => !root || (p && (p === root || p.startsWith(root.endsWith('/') ? root : `${root}/`)));

export class Hub {
  constructor({ home = os.homedir(), onlyCwd = null, historySize = 500 } = {}) {
    this.home = home; this.onlyCwd = onlyCwd; this.historySize = historySize;
    this.sessions = new Map(); this.pending = new Map(); this.history = []; this.listeners = new Set();
    this.hooked = new Set(); this.seq = 0;
  }

  session(key, agent) {
    let s = this.sessions.get(key);
    if (!s) { s = { key, agent, cwd: null, title: '', state: 'idle', last: 0, model: null }; this.sessions.set(key, s); }
    return s;
  }

  emit(ev, s, { replay = false } = {}) {
    if (s && !under(s.cwd || '', this.onlyCwd) && this.onlyCwd) return null;
    const out = { seq: ++this.seq, ts: ev.at ? Date.parse(ev.at) || Date.now() : Date.now(), session: s?.key, agent: s?.agent || ev.agent, ...ev };
    delete out.at; delete out.input;
    if (replay) out.replay = true;
    if (s) {
      s.last = out.ts;
      if (ev.type === 'turn-end') s.state = 'idle'; else if (ev.type === 'tool' && ev.steps?.[0]?.op === 'ask') s.state = 'waiting'; else if (ev.type !== 'session') s.state = 'working';
    }
    this.history.push(out);
    if (this.recorder) { try { this.recorder.write(s?.cwd && !out.cwd ? { ...out, cwd: s.cwd } : out); } catch { /* recording never stops the watching */ } }
    if (this.history.length > this.historySize) this.history.splice(0, this.history.length - this.historySize);
    for (const l of this.listeners) l(out);
    return out;
  }

  /** One raw event from a session log, a hook or a tracer. */
  ingest(raw, { session, agent, replay = false, via = 'log' } = {}) {
    if (raw.type === 'agent') return;
    if (raw.type === 'proc' || raw.type === 'fs') { if (under(raw.cwd || this.onlyCwd || '', this.onlyCwd)) this.emit({ ...raw, agent: raw.agent || agent }, null, { replay }); return; }
    const key = session || `${agent}:${raw.session || 'live'}`;
    const s = this.session(key, agent);
    if (via === 'hook') this.hooked.add(key);
    else if (this.hooked.has(key) && (raw.type === 'tool' || raw.type === 'result')) return;
    if (raw.cwd && raw.cwd !== s.cwd) { s.cwd = raw.cwd; s.title = path.basename(raw.cwd); }
    if (raw.model) s.model = raw.model;
    // A few words this session last showed on screen: tells its terminal from another one in the same folder.
    if ((raw.type === 'prompt' || raw.type === 'say') && raw.text) { const line = String(raw.text).split('\n').map((l) => l.replace(/[`*_#>|]/g, '').replace(/\s+/g, ' ').trim()).find((l) => l.length >= 16); if (line) s.needle = line.slice(0, 24); }
    const { cwd: _c, session: _s, ...ev } = raw; void _c; void _s;
    const pk = (id) => `${key}|${id}`;
    if (ev.type === 'session') { const sig = `${s.cwd}|${s.model}`; if (s.announced === sig) return; s.announced = sig; this.emit({ type: 'session', cwd: s.cwd, title: s.title, model: s.model, at: ev.at }, s, { replay }); return; }
    if (ev.type === 'tool') {
      const t = toolSteps(ev.tool, ev.input, { cwd: s.cwd || this.home });
      enrich(t.steps, { home: this.home });
      this.pending.set(pk(ev.id), { steps: t.steps, at: Date.now() });
      if (this.pending.size > 400) for (const k of this.pending.keys()) { this.pending.delete(k); if (this.pending.size <= 300) break; }
      this.emit({ type: 'tool', id: ev.id, tool: ev.tool, title: t.title, command: t.command, steps: t.steps, cwd: s.cwd, at: ev.at }, s, { replay });
      return;
    }
    if (ev.type === 'result') {
      if (!this.pending.has(pk(ev.id)) && ev.tool) this.ingest({ type: 'tool', id: ev.id, tool: ev.tool, input: ev.input, cwd: raw.cwd, at: ev.at }, { session: key, agent, replay, via });
      if (ev.group) for (const k of [...this.pending.keys()]) if (k.startsWith(`${pk(ev.group)}#`)) { const p = this.pending.get(k); this.pending.delete(k); this.emit({ type: 'result', id: k.slice(key.length + 1), ok: true, steps: p.steps.map(() => ({ done: true })), at: ev.at }, s, { replay }); }
      const p = this.pending.get(pk(ev.id));
      if (!p) return;
      this.pending.delete(pk(ev.id));
      const out = String(ev.output || '');
      // noOutput: the call ended but what it printed is unknown (process-tree sessions): mark done, claim nothing.
      this.emit({ type: 'result', id: ev.id, ok: ev.ok !== false, interrupted: ev.interrupted, steps: ev.noOutput ? p.steps.map((_, i) => (i === p.steps.length - 1 && ev.ok === false ? { done: true, failed: true } : { done: true })) : applyOutput(p.steps, out, { ok: ev.ok !== false }), ms: Date.now() - p.at, at: ev.at }, s, { replay });
      return;
    }
    this.emit(ev, s, { replay });
  }

  snapshot() { return { sessions: [...this.sessions.values()].sort((a, b) => b.last - a.last).slice(0, 30), history: this.history }; }
}

// ── following the agents' own session records ───────────────────────────────────────────────────

/**
 * Follow every session store that grows (lib/agents.mjs says where they are and how to read them).
 * One already growing when the watcher starts is picked up with its last records replayed, so the
 * page is not empty until the next action.
 */
export function tailLogs(hub, { home = os.homedir(), env = process.env, scanMs = 5000, pollMs = 200, backfillLines = 60, log = () => {} } = {}) {
  const known = new Map(); // file → size at the last scan
  const tracked = new Map(); // file → { agent, key, kind, pos, buf, st, idleSince }
  let first = true; let sqlite; let sqliteTried = false;
  const run = (t, rec, replay, key = t.key) => {
    let evs = [];
    try { evs = AGENT_BY_ID.get(t.agent).translate(rec, t.st) || []; } catch (e) { log(`translate ${t.agent}: ${e.message}`); }
    for (const ev of evs) { try { hub.ingest(ev, { session: key, agent: t.agent, replay }); } catch (e) { log(`ingest: ${e.message}`); } }
  };
  const feed = (t, text, replay) => {
    t.buf += text;
    let nl;
    while ((nl = t.buf.indexOf('\n')) >= 0) {
      const line = t.buf.slice(0, nl); t.buf = t.buf.slice(nl + 1);
      if (!line.trim()) continue;
      let o; try { o = JSON.parse(line); } catch { continue; }
      run(t, o, replay);
    }
  };
  const readRange = (file, from, to) => { const fd = fs.openSync(file, 'r'); try { const b = Buffer.alloc(to - from); fs.readSync(fd, b, 0, b.length, from); return b.toString('utf8'); } finally { fs.closeSync(fd); } };
  // A document rewritten whole: every message goes through the translator, which reports only what is new.
  const feedDoc = (t, file, replay) => {
    let d; try { d = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return; } // caught mid-write: the next change has it whole
    for (const m of Array.isArray(d) ? d : d.messages || []) run(t, m, replay);
  };
  const setCwd = (t, cwd) => { if (!cwd) return; const s = hub.session(t.key, t.agent); if (!s.cwd) { s.cwd = cwd; s.title = path.basename(cwd); } };
  const track = (l, from, replay) => {
    const t = { agent: l.agent, key: `${l.agent}:${l.id}`, kind: l.kind, pos: l.size, mtime: l.mtime, buf: '', st: {}, idleSince: Date.now() };
    tracked.set(l.file, t);
    setCwd(t, l.cwd);
    if (l.kind === 'json') { feedDoc(t, l.file, true); return; }
    // A session's working directory is on its early lines; read the head once so a late join knows it.
    if (from > 0) { try { const head = readRange(l.file, 0, Math.min(l.size, 300_000)); for (const line of head.split('\n').slice(0, 80)) { const m = /"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(line) || /"root"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(line); if (m) { setCwd(t, JSON.parse(`"${m[1]}"`)); break; } } } catch { /* unreadable */ } }
    if (from < l.size) {
      try {
        let text = readRange(l.file, from, l.size);
        if (replay) {
          const ls = text.split('\n'); const from2 = Math.max(1, ls.length - backfillLines);
          // The request being worked on is often further back than the replayed lines: find it, so the window can show it.
          const probe = {}; let asked = null;
          for (let k = from2 - 1; k >= 0 && k > from2 - 4000 && !asked; k--) { if (!ls[k].includes('"')) continue; try { asked = (AGENT_BY_ID.get(t.agent).translate(JSON.parse(ls[k]), probe) || []).find((e) => e.type === 'prompt') || null; } catch { /* a cut or foreign line */ } }
          if (asked) hub.ingest(asked, { session: t.key, agent: t.agent, replay: true });
          text = ls.slice(from2).join('\n'); if (!text.endsWith('\n')) text += '\n';
        }
        feed(t, text, replay);
      } catch (e) { log(`read ${l.file}: ${e.message}`); }
    }
  };
  // A database: asked for the rows changed since the last look. Needs node:sqlite (Node 22.5+).
  const trackDb = async (l) => {
    const t = { agent: l.agent, kind: 'sqlite', st: {}, since: Date.now(), idleSince: Date.now(), db: null };
    tracked.set(l.file, t);
    if (!sqliteTried) { sqliteTried = true; try { const w = process.emitWarning; process.emitWarning = () => {}; try { sqlite = await import('node:sqlite'); } finally { process.emitWarning = w; } } catch { log(`${l.agent}: this Node has no node:sqlite, so its sessions are drawn from the process tree only`); } }
    if (!sqlite) return;
    try { t.db = new sqlite.DatabaseSync(l.file, { readOnly: true }); } catch (e) { log(`open ${l.file}: ${e.message}`); }
  };
  const pollDb = (t) => {
    if (!t.db) return;
    let rows = [];
    try { rows = AGENT_BY_ID.get(t.agent).rows(t.db, t.since); } catch (e) { if (!/locked|busy/i.test(e.message)) log(`${t.agent} db: ${e.message}`); return; }
    for (const r of rows) {
      t.since = Math.max(t.since, r.time_updated); t.idleSince = Date.now();
      const key = `${t.agent}:${r.session}`;
      if (r.cwd) { const s = hub.session(key, t.agent); if (!s.cwd) { s.cwd = r.cwd; s.title = path.basename(r.cwd); } }
      run(t, r, false, key);
    }
  };
  const scan = () => {
    const now = Date.now();
    for (const l of listSources(home, env)) {
      const before = known.get(l.file);
      known.set(l.file, l.size);
      if (tracked.has(l.file)) continue;
      if (l.kind === 'sqlite') { trackDb(l); continue; }
      if (first) { if (now - l.mtime < 180_000) track(l, Math.max(0, l.size - 400_000), true); continue; }
      if (before === undefined) { if (now - l.mtime < 60_000) track(l, 0, l.size > 200_000); } else if (l.size !== before && l.kind === 'json') track(l, 0, true); else if (l.size > before) track(l, before, false);
    }
    first = false;
    for (const [f, t] of tracked) if (t.kind !== 'sqlite' && now - t.idleSince > 45 * 60_000) tracked.delete(f);
  };
  let tick = 0;
  const poll = () => {
    tick++;
    for (const [file, t] of tracked) {
      if (t.kind === 'sqlite') { if (tick % 2 === 0) pollDb(t); continue; }
      let st; try { st = fs.statSync(file); } catch { tracked.delete(file); continue; }
      if (t.kind === 'json') { if (st.mtimeMs !== t.mtime || st.size !== t.pos) { t.mtime = st.mtimeMs; t.pos = st.size; t.idleSince = Date.now(); feedDoc(t, file, false); } continue; }
      const size = st.size;
      if (size < t.pos) { t.pos = size; t.buf = ''; continue; }
      if (size === t.pos) continue;
      try { feed(t, readRange(file, t.pos, size), false); } catch (e) { log(`read ${file}: ${e.message}`); }
      t.pos = size; t.idleSince = Date.now(); known.set(file, size);
    }
  };
  scan();
  const a = setInterval(scan, scanMs); const b = setInterval(poll, pollMs);
  return () => { clearInterval(a); clearInterval(b); for (const t of tracked.values()) { try { t.db?.close(); } catch { /* closed */ } } };
}

// ── agents with no reader: their own shell commands, from the process tree ──────────────────────

/** Pure: the shell line inside `sh -c "<line>"` (any sh/bash/zsh/dash, -c or -lc), else the command itself. */
export function shellLineOf(command) {
  const m = /^(?:\S*\/)?(?:ba|z|da|k)?sh\s+(?:-[a-zA-Z]*\s+)*-[a-zA-Z]*c\s+([\s\S]+)$/.exec(String(command).trim());
  return (m ? m[1] : String(command)).trim();
}

/**
 * For an agent agentpeek has no reader for (and for any program started with `agentpeek run`), each
 * process the agent itself starts becomes a tool call, finished when the process ends. What it
 * printed is not known this way, so results carry no output and nothing is claimed about them.
 */
export function genericSessions(hub) {
  return (ev) => {
    if (!ev.agent || hasReader(ev.agent)) return;
    const key = `${ev.agent}:pid${ev.type === 'agent' ? ev.pid : ev.root}`;
    const at = { session: key, agent: ev.agent };
    if (ev.type === 'agent') { hub.ingest(ev.event === 'start' ? { type: 'session', cwd: ev.cwd } : { type: 'turn-end' }, at); return; }
    if (ev.type !== 'proc') return;
    if (ev.event === 'start' && ev.direct) hub.ingest({ type: 'tool', id: `p${ev.pid}`, tool: 'shell', input: { command: shellLineOf(ev.command) }, cwd: ev.cwd }, at);
    else if (ev.event === 'end') hub.ingest({ type: 'result', id: `p${ev.pid}`, ok: true, noOutput: true }, at);
  };
}

// ── HTTP ────────────────────────────────────────────────────────────────────────────────────────

/**
 * `input` (default on): the window may type into the terminal an agent runs in (lib/reach.mjs).
 * `askUrl`: a talkweb2me server whose open questions are shown in the window (false: never).
 * `askUi`: how they are shown. 'builtin' (default): agentpeek's own form, answered through that
 *   server's token (`askToken`, else the file it keeps in its home folder); 'frame': that server's
 *   own page, embedded; 'off': not at all. Without a token, 'builtin' falls back to 'frame'.
 */
/** Private LAN IPv4 addresses on this machine, ordered for phone / spare-screen watching. */
export function lanAddresses(ifaces = os.networkInterfaces()) {
  const out = [];
  for (const [name, list] of Object.entries(ifaces || {})) {
    for (const x of list || []) {
      if (!x || x.internal || x.family !== 'IPv4' || !x.address || x.address.startsWith('169.254.')) continue;
      out.push({ name, address: x.address });
    }
  }
  const rank = (x) => (/^(en0|wlan0|wlp)/.test(x.name) ? 0 : /^192\.168\./.test(x.address) ? 1 : /^10\./.test(x.address) ? 2 : 3);
  return out.sort((a, b) => rank(a) - rank(b) || a.address.localeCompare(b.address)).map((x) => x.address);
}

export function startServer({ port = DEFAULT_PORT, host = null, lan = false, home = os.homedir(), env = process.env, onlyCwd = null, tail = true, procs = true, log = () => {},
  record = env.AGENTPEEK_RECORD !== '0', keepDays = Number(env.AGENTPEEK_KEEP_DAYS) || 30,
  input = env.AGENTPEEK_INPUT !== '0', askUrl = env.AGENTPEEK_ASK_URL ?? `http://127.0.0.1:${env.TALKWEB2ME_PORT || 7347}`, askMs = 2000,
  askUi = env.AGENTPEEK_ASK_UI || 'builtin', askToken = env.AGENTPEEK_ASK_TOKEN || null, setup = terminalSetup(),
  machines = () => loadMachines(machinesFile(home, env)), openMachine = undefined } = {}) {
  const bindHost = lan ? '0.0.0.0' : (host || env.AGENTPEEK_HOST || '127.0.0.1');
  const isLan = bindHost !== '127.0.0.1' && bindHost !== '::1' && bindHost !== 'localhost';
  askUi = ['builtin', 'frame', 'off'].includes(String(askUi).toLowerCase()) ? String(askUi).toLowerCase() : 'builtin';
  if (askUi === 'off') askUrl = false;
  const token = crypto.randomBytes(18).toString('base64url'); // the page gets it in `hello`; /send wants it back
  const channels = new Map(); // pid → write({ first, then }) of a `agentpeek run --input` session
  let watcher = null; let asks = [];
  const hub = new Hub({ home, onlyCwd });
  // Every session is kept on disk so it can be replayed and exported (AGENTPEEK_RECORD=0: nothing is written).
  const recorder = record ? createRecorder({ dir: recordingsDir(home, env), keepDays }) : null;
  hub.recorder = recorder;
  const roots = new Map(); // pid → { pid, agent, cwd } registered by `agentpeek run`
  const stops = [];
  if (tail) stops.push(tailLogs(hub, { home, env, log }));
  const generic = genericSessions(hub);
  if (procs) { watcher = watchProcesses((ev) => { hub.ingest(ev); generic(ev); }, { extraRoots: () => [...roots.values()] }); stops.push(watcher); }
  const allRoots = () => { const m = new Map(); for (const r of [...(watcher?.roots() || []), ...roots.values()]) if (!m.has(r.pid)) m.set(r.pid, r); return [...m.values()]; };
  const targetsFor = async (key) => {
    const all = await findTargets(allRoots(), channels);
    const sess = hub.sessions.get(key);
    if (!sess) return { all, candidates: [] };
    // A session drawn from its process tree is its process.
    const own = /:pid(\d+)$/.exec(key); if (own) return { all, candidates: all.filter((t) => t.pid === Number(own[1])) };
    let c = matchTargets(all, sess);
    if (c.length > 1 && sess.needle) { const screens = new Map(); await Promise.all(c.filter((t) => t.via === 'tmux').map(async (t) => screens.set(t.id, await paneText(t.pane)))); c = matchTargets(all, sess, screens, sess.needle); }
    return { all, candidates: c };
  };
  const deliver = async (t, msg) => {
    if (t.via === 'run') { const w = channels.get(t.pid); if (!w) return { ok: false, error: 'that program has ended' }; w(rawBytes(msg)); return { ok: true }; }
    return sendTmux(t.pane, msg);
  };
  // What is on the terminal now: tmux reads its pane; a terminal agentpeek owns is asked for its copy.
  const screenWaits = new Map(); // id → resolve(text)
  const readScreen = async (t) => {
    if (t.via === 'tmux') return paneText(t.pane);
    const w = channels.get(t.pid); if (!w) return null;
    const id = crypto.randomBytes(6).toString('hex');
    return new Promise((resolve) => {
      const timer = setTimeout(() => { screenWaits.delete(id); resolve(null); }, 1500);
      screenWaits.set(id, (text) => { clearTimeout(timer); screenWaits.delete(id); resolve(text); });
      w({ screen: id });
    });
  };
  let setupInfo = null; Promise.resolve(setup).then((v) => { setupInfo = v; }, () => {});
  // Open questions of a talkweb2me server on this machine, shown in the window so they can be answered there.
  const say = (ev) => { for (const l of hub.listeners) l(ev); };
  // The built-in form sends the person's answer on with that server's own token, as its relay does.
  const askKey = () => { if (askToken) return askToken; try { return fs.readFileSync(path.join(env.TALKWEB2ME_HOME || path.join(home, '.talkweb2me'), 'token'), 'utf8').trim() || null; } catch { return null; } };
  const askMode = () => (!askUrl ? 'off' : askUi === 'builtin' && !askKey() ? 'frame' : askUi);
  const specs = new Map(); // question id → its form, fetched once
  if (askUrl) {
    const timer = setInterval(async () => {
      if (!hub.listeners.size) return;
      let next = [];
      try {
        const j = await (await fetch(`${askUrl}/api/pages`, { signal: AbortSignal.timeout(1500) })).json();
        next = (j.pages || []).filter((p) => p.kind === 'ask' && p.status === 'pending' && Date.now() - Date.parse(p.created_at) < 30 * 60_000).map((p) => ({ id: p.id, title: p.title, agent: p.agent, project: p.project, url: `${askUrl}/p/${p.id}` }));
        if (askMode() === 'builtin') {
          for (const a of next) {
            if (!specs.has(a.id)) { try { const pg = await (await fetch(`${askUrl}/api/pages/${encodeURIComponent(a.id)}`, { signal: AbortSignal.timeout(1500) })).json(); specs.set(a.id, Array.isArray(pg?.spec?.questions) ? pg.spec : null); } catch { /* asked again on the next round */ } }
            if (specs.get(a.id)) a.spec = specs.get(a.id);
          }
          for (const id of [...specs.keys()]) if (!next.some((a) => a.id === id)) specs.delete(id);
        }
      } catch { /* not running: nothing to show */ }
      if (JSON.stringify(next) !== JSON.stringify(asks)) { asks = next; say({ type: 'asks', asks }); }
    }, askMs);
    stops.push(() => clearInterval(timer));
  }
  const hostOk = (req) => /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(String(req.headers.host || ''));
  const loopbackAddr = (req) => { const a = String(req.socket?.remoteAddress || ''); return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1'; };
  const isLocalClient = (req) => loopbackAddr(req) && hostOk(req);
  const json = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
  // ── other machines: each one's own watcher, carried here over ssh (lib/machines.mjs) ──
  const links = createLinks({ list: typeof machines === 'function' ? machines : () => machines, ...(openMachine ? { open: openMachine } : {}) });
  stops.push(() => links.close());
  const HOP = new Set(['host', 'origin', 'referer', 'connection', 'cookie']);
  function relay(req, res, name, rest) {
    if (rest === '/stop' || rest.startsWith('/m/') || rest === '/machines') return json(res, 404, { ok: false, error: 'not available for another machine' });
    links.get(name).then((l) => {
      l.busy++; let done = false; const free = () => { if (!done) { done = true; l.busy--; l.used = Date.now(); } };
      const headers = { host: `127.0.0.1:${l.port}` };
      for (const [k, v] of Object.entries(req.headers)) if (!HOP.has(k)) headers[k] = v;
      if (req.headers.origin) headers.origin = `http://127.0.0.1:${l.port}`; // the page here is local: say so in the other watcher's terms
      const up = http.request({ host: '127.0.0.1', port: l.port, method: req.method, path: rest + (new URL(req.url, 'http://x').search || ''), headers }, (r) => {
        res.writeHead(r.statusCode || 502, r.headers); r.pipe(res); r.on('close', free);
      });
      up.on('error', (e) => { free(); if (!res.headersSent) json(res, 502, { ok: false, error: `${name} did not answer (${e.code || e.message})` }); else res.end(); });
      res.on('close', () => { up.destroy(); free(); });
      req.pipe(up);
    }, (e) => json(res, e.code === 'UNKNOWN' ? 404 : 502, { ok: false, error: e.message }));
  }
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const localOrigin = !req.headers.origin || /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.origin);
    const local = localOrigin && isLocalClient(req);
    if (url.pathname === '/machines' || url.pathname.startsWith('/m/')) {
      if (!local) return json(res, 403, { ok: false, error: 'only the local page may do this' });
      if (url.pathname === '/machines') return json(res, 200, { ok: true, host: os.hostname(), machines: links.status() });
      const m = /^\/m\/([^/]+)(\/.*)$/.exec(url.pathname); if (!m) return json(res, 404, { ok: false });
      let name; try { name = decodeURIComponent(m[1]); } catch { return json(res, 404, { ok: false }); }
      return relay(req, res, name, m[2]);
    }
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(fs.readFileSync(WEB));
      return;
    }
    // The tree library, for the page to load when a tree is asked for (it is also what an exported tree carries with it).
    if (req.method === 'GET' && url.pathname === '/tree.mjs') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' });
      res.end(fs.readFileSync(TREE_LIB));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/events') {
      const ro = !isLocalClient(req);
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      res.write(`event: hello\ndata: ${JSON.stringify({ ...hub.snapshot(), home, host: os.hostname(), onlyCwd, labels: LABELS, controls: ro ? {} : CONTROLS, recording: ro ? false : !!recorder, input: ro ? false : input, token: ro ? '' : token, asks: ro ? [] : asks, askUi: ro ? 'off' : askMode(), setup: ro ? null : setupInfo, keys: Object.keys(KEYS), readOnly: ro, lan: isLan, build: String(fs.statSync(WEB).mtimeMs) })}\n\n`);
      const l = (ev) => { if (ro && ev.type === 'asks') return; res.write(`data: ${JSON.stringify(ev)}\n\n`); };
      hub.listeners.add(l);
      const ka = setInterval(() => res.write(': ka\n\n'), 20_000);
      req.on('close', () => { hub.listeners.delete(l); clearInterval(ka); });
      return;
    }
    // ── history: replay and export ──
    if (req.method === 'GET' && (url.pathname === '/recordings' || url.pathname === '/recording' || url.pathname === '/export')) {
      if (!local || !hostOk(req)) return json(res, 403, { ok: false, error: 'local only' });
      if (!recorder) return json(res, 404, { ok: false, error: 'recording is switched off (AGENTPEEK_RECORD=0)' });
      if (url.pathname === '/recordings') return json(res, 200, { ok: true, dir: recorder.dir, keepDays, recordings: recorder.list() });
      const id = url.searchParams.get('id') || ''; const evs = recorder.load(id);
      if (!evs.length) return json(res, 404, { ok: false, error: 'no such recording' });
      if (url.pathname === '/recording') return json(res, 200, { ok: true, id, events: evs });
      const fmt = url.searchParams.get('format') || 'md'; const sum = summarize(evs);
      const name = `agentpeek-${(sum.agent || 'agent')}-${new Date(sum.start).toISOString().slice(0, 16).replace(/[:T]/g, '')}`;
      if (fmt === 'tree') { // one page that needs nothing else: the tree, the details behind every node, and every action in order
        const turn = url.searchParams.get('turn');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...(url.searchParams.get('download') ? { 'content-disposition': `attachment; filename="${name}.html"` } : {}) });
        res.end(treePage(sessionTree(evs, { turn: turn === 'last' ? 'last' : 'all', agentName: (a) => LABELS[a] || (a ? a.charAt(0).toUpperCase() + a.slice(1) : 'Agent') }), { source: fs.readFileSync(TREE_LIB, 'utf8') }));
        return;
      }
      const out = fmt === 'json' ? JSON.stringify({ format: 'agentpeek-session-1', exported: new Date().toISOString(), host: os.hostname(), summary: { ...sum, turns: undefined }, events: evs }, null, 1) : fmt === 'summary' ? JSON.stringify(sum, null, 1) : toMarkdown(sum, { host: os.hostname() });
      res.writeHead(200, { 'content-type': fmt === 'md' ? 'text/markdown; charset=utf-8' : 'application/json', 'cache-control': 'no-store', ...(url.searchParams.get('download') ? { 'content-disposition': `attachment; filename="${name}.${fmt === 'md' ? 'md' : 'json'}"` } : {}) });
      res.end(out);
      return;
    }
    // ── answering a question in the built-in form ──
    if (req.method === 'POST' && (url.pathname === '/ask/answer' || url.pathname === '/ask/decline')) {
      if (!local || !hostOk(req)) return json(res, 403, { ok: false, error: 'local only' });
      if (req.headers['x-agentpeek-token'] !== token) return json(res, 403, { ok: false, error: 'reload the window' });
      const key = askKey();
      if (askMode() !== 'builtin' || !key) return json(res, 409, { ok: false, error: 'the built-in form is switched off' });
      let body = '';
      req.on('data', (d) => { body += d; if (body.length > 400_000) req.destroy(); });
      req.on('end', async () => {
        try {
          const j = JSON.parse(body || '{}'); const act = url.pathname.endsWith('answer') ? 'answer' : 'decline';
          if (!asks.some((a) => a.id === j.id)) return json(res, 404, { ok: false, error: 'that question is no longer open' });
          const r = await fetch(`${askUrl}/api/pages/${encodeURIComponent(j.id)}/${act}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-talkweb2me-token': key, 'x-talkweb2me-mirror': '1' }, body: JSON.stringify(act === 'answer' ? { values: j.values || {}, comment: String(j.comment || '') } : {}), signal: AbortSignal.timeout(4000) });
          const out = await r.json().catch(() => ({}));
          log(`question ${j.id}: ${act} → ${r.status}`);
          if (r.ok) { asks = asks.filter((a) => a.id !== j.id); say({ type: 'asks', asks }); }
          json(res, r.ok ? 200 : r.status === 422 ? 422 : 502, r.ok ? { ok: true, status: out.status } : { ok: false, error: out.error || `the question server answered ${r.status}` });
        } catch (e) { json(res, 502, { ok: false, error: `the question server did not answer (${e.message})` }); }
      });
      return;
    }
    // A terminal agentpeek owns hands in the screen it was asked for.
    if (req.method === 'POST' && url.pathname === '/screen') {
      if (req.headers.origin || !isLocalClient(req)) return json(res, 403, { ok: false });
      let body = '';
      req.on('data', (d) => { body += d; if (body.length > 2_000_000) req.destroy(); });
      req.on('end', () => { screenWaits.get(url.searchParams.get('id') || '')?.(body); json(res, 200, { ok: true }); });
      return;
    }
    // ── typing into the agent's terminal ──
    if (url.pathname === '/menu' || url.pathname === '/targets' || url.pathname === '/send' || url.pathname === '/input' || url.pathname === '/signal') {
      if (!input) return json(res, 403, { ok: false, error: 'input is switched off (AGENTPEEK_INPUT=0)' });
      if (!local || !hostOk(req)) return json(res, 403, { ok: false, error: 'local only' });
      if (req.method === 'GET' && url.pathname === '/input') {
        // `agentpeek run --input` waits here for what the window sends to its program.
        if (req.headers.origin) return json(res, 403, { ok: false });
        const pid = Number(url.searchParams.get('pid'));
        res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' }); res.write('\n');
        channels.set(pid, (m) => res.write(`${JSON.stringify(m)}\n`));
        req.on('close', () => channels.delete(pid));
        return;
      }
      if (req.headers['x-agentpeek-token'] !== token) return json(res, 403, { ok: false, error: 'reload the window' });
      if (req.method === 'GET' && url.pathname === '/targets') { targetsFor(url.searchParams.get('session') || '').then((t) => json(res, 200, { ok: true, ...t }), (e) => json(res, 500, { ok: false, error: e.message })); return; }
      if (req.method === 'GET' && url.pathname === '/menu') {
        // The list the agent is showing in its terminal (its model picker…), read off the screen.
        (async () => {
          const { all, candidates } = await targetsFor(url.searchParams.get('session') || '');
          const want = url.searchParams.get('target');
          const t = want ? all.find((x) => x.id === want) : candidates.length === 1 ? candidates[0] : null;
          if (!t) return json(res, 409, { ok: false, error: 'no terminal found for this session' });
          const text = await readScreen(t);
          if (text == null) return json(res, 200, { ok: true, readable: false, target: t });
          const tail = text.replace(/\s+$/, '').split('\n').slice(-40).join('\n');
          const menu = parseMenu(text);
          json(res, 200, { ok: true, readable: true, menu, panel: menu ? null : parsePanel(text), text: tail, target: t });
        })().catch((e) => json(res, 500, { ok: false, error: e.message }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/signal') {
        // The abort that needs no terminal: an interrupt (or, asked twice, a terminate) to the agent's own process.
        let body = '';
        req.on('data', (d) => { body += d; if (body.length > 10_000) req.destroy(); });
        req.on('end', async () => {
          try {
            const j = JSON.parse(body || '{}'); const sig = j.signal === 'term' ? 'SIGTERM' : 'SIGINT';
            const { all, candidates } = await targetsFor(j.session || '');
            const t = j.target ? all.find((x) => x.id === j.target) : candidates.length === 1 ? candidates[0] : null;
            const own = /:pid(\d+)$/.exec(j.session || '');
            const pid = t?.pid ?? (own && allRoots().some((r) => r.pid === Number(own[1])) ? Number(own[1]) : null);
            if (!pid) return json(res, 409, { ok: false, error: 'no process found for this session' });
            process.kill(pid, sig); log(`${sig} to pid ${pid}`);
            json(res, 200, { ok: true, pid, signal: sig });
          } catch (e) { json(res, 400, { ok: false, error: String(e.message) }); }
        });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/send') {
        let body = '';
        req.on('data', (d) => { body += d; if (body.length > 200_000) req.destroy(); });
        req.on('end', async () => {
          try {
            const j = JSON.parse(body || '{}');
            const msg = { text: String(j.text ?? ''), keys: (Array.isArray(j.keys) ? j.keys : []).filter((k) => KEYS[k]).slice(0, 40), enter: !!j.enter };
            if (!msg.text && !msg.keys.length && !msg.enter) return json(res, 400, { ok: false, error: 'nothing to send' });
            const { all, candidates } = await targetsFor(j.session || '');
            const t = j.target ? all.find((x) => x.id === j.target) : candidates.length === 1 ? candidates[0] : null;
            if (!t) return json(res, 409, { ok: false, error: candidates.length > 1 ? 'several terminals could be this session: choose one' : 'no terminal found for this session', candidates, all });
            const r = await deliver(t, msg);
            log(`sent ${msg.text.length} chars${msg.keys.length ? ` + ${msg.keys.join(' ')}` : ''} to ${t.label}: ${r.ok ? 'ok' : r.error}`);
            json(res, r.ok ? 200 : 502, { ...r, target: t });
          } catch (e) { json(res, 400, { ok: false, error: String(e.message) }); }
        });
        return;
      }
      return json(res, 404, { ok: false });
    }
    if (req.method === 'GET' && url.pathname === '/agents') {
      const now = Date.now(); const src = listSources(home, env);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(AGENTS.map((g) => { const mine = src.filter((x) => x.agent === g.id); return { id: g.id, label: g.label, stores: mine.length, active: mine.filter((x) => now - x.mtime < 180_000).length, newest: mine.reduce((m, x) => Math.max(m, x.mtime), 0) || null }; })));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/state') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, pid: process.pid, port, host: bindHost, lan: isLan, viewers: hub.listeners.size, events: hub.seq, sessions: hub.snapshot().sessions }));
      return;
    }
    if (req.method === 'POST' && (url.pathname === '/ingest' || url.pathname === '/stop')) {
      if (!local) { res.writeHead(403); res.end(); return; }
      if (url.pathname === '/stop') { res.writeHead(200); res.end('{"ok":true}'); setTimeout(() => process.exit(0), 50); return; }
      let body = '';
      req.on('data', (d) => { body += d; if (body.length > 8_000_000) req.destroy(); });
      req.on('end', () => {
        try {
          const j = JSON.parse(body || '{}');
          if (j.root) { if (j.root.gone) roots.delete(j.root.pid); else roots.set(j.root.pid, j.root); }
          if (j.hook_event_name) for (const ev of hookEvents(j)) hub.ingest(ev, { agent: url.searchParams.get('agent') || j.agent || 'claude', session: `${url.searchParams.get('agent') || j.agent || 'claude'}:${j.session_id || 'live'}`, via: 'hook' });
          for (const ev of j.events || []) hub.ingest(ev, { agent: j.agent || ev.agent || 'demo', session: j.session, via: j.via || 'log' });
          res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}');
        } catch (e) { res.writeHead(400, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: String(e.message) })); }
      });
      return;
    }
    res.writeHead(404); res.end('not found');
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, bindHost, () => resolve({ hub, server, port: server.address().port, host: bindHost, lan: isLan, close: () => { for (const s of stops) s(); server.close(); server.closeAllConnections?.(); } }));
  });
}
