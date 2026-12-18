// What the operating system says the agent is running, beneath what the agent says it is doing.
//
//  - Process tree (every OS, no privileges): `ps` a few times a second; every process that appears
//    under an agent CLI is reported with its command line, and again when it is gone. Commands
//    shorter than one poll can be missed; nothing is invented to fill the gap.
//  - System calls (Linux, `agentpeek run --trace`): the agent is started under `strace -f`, so every
//    program it executes and every file it opens, writes, renames or deletes is reported exactly.
//    macOS has no equivalent without root (fs_usage/dtrace), so there it is the process tree only.
import { spawn, spawnSync } from 'node:child_process';
import * as path from 'node:path';
import { AGENT_BINS } from './agents.mjs';


/** Pure: `ps -axo pid=,ppid=,command=` text → [{ pid, ppid, command }]. */
export function parsePs(text) {
  const rows = [];
  for (const l of String(text).split('\n')) { const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l); if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] }); }
  return rows;
}

/** Pure: which agent CLI a command line is, or null. Node-run CLIs (`node …/bin/codex`) count. */
export function agentOf(command) {
  const parts = String(command).split(/\s+/);
  const names = [parts[0], /(^|\/)(node|bun|deno)$/.test(parts[0] || '') ? parts[1] : null].filter(Boolean).map((p) => path.basename(p).replace(/\.(m?js|exe)$/, ''));
  for (const n of names) if (AGENT_BINS.has(n)) return AGENT_BINS.get(n);
  return null;
}

/** Pure: rows that descend from one of `roots` (pid → root pid), roots themselves left out. */
export function descendants(rows, roots) {
  const kids = new Map();
  for (const r of rows) { if (!kids.has(r.ppid)) kids.set(r.ppid, []); kids.get(r.ppid).push(r); }
  const out = new Map();
  for (const root of roots) {
    const q = [root];
    while (q.length) { const p = q.shift(); for (const k of kids.get(p) || []) { if (out.has(k.pid) || roots.includes(k.pid)) continue; out.set(k.pid, { ...k, root }); q.push(k.pid); } }
  }
  return out;
}

function cwdOf(pid) {
  if (process.platform === 'linux') { const r = spawnSync('readlink', [`/proc/${pid}/cwd`], { encoding: 'utf8', timeout: 500 }); return r.status === 0 ? r.stdout.trim() : null; }
  const r = spawnSync('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], { encoding: 'utf8', timeout: 1500 });
  const m = /^n(.*)$/m.exec(r.stdout || '');
  return m ? m[1] : null;
}

// Helpers an agent keeps running the whole time (MCP servers, language servers, its own shell
// snapshot) are background, not actions.
const BACKGROUND = /(mcp|language-server|lsp|tsserver|lpmux\.mjs hook|caffeinate|shell-snapshots|\bps -axo pid=,ppid=,command=)/;

/**
 * Watch the process tree. `emit` gets { type:'proc', event:'start'|'end', pid, ppid, root, direct, command, agent, cwd, ms? }
 * (`direct`: started by the agent itself, not by one of its commands), and { type:'agent', event:'start'|'exit', pid, agent, cwd }.
 * @returns {() => void} stop
 */
export function watchProcesses(emit, { intervalMs = 400, extraRoots = () => [] } = {}) {
  const live = new Map(); // pid → { command, since, root }
  const rootInfo = new Map(); // pid → { agent, cwd }
  const gone = new Map(); // roots that just exited: their last children still end under their name
  let first = true; let busy = false;
  const tick = () => {
    if (busy) return; busy = true;
    const ps = spawn('ps', ['-axo', 'pid=,ppid=,command='], { stdio: ['ignore', 'pipe', 'ignore'] });
    let buf = '';
    ps.stdout.on('data', (d) => { buf += d; });
    ps.on('error', () => { busy = false; });
    ps.on('close', () => {
      busy = false;
      const rows = parsePs(buf);
      const roots = [];
      for (const r of rows) {
        const a = agentOf(r.command);
        if (a && r.pid !== process.pid) { roots.push(r.pid); if (!rootInfo.has(r.pid)) { rootInfo.set(r.pid, { agent: a, cwd: cwdOf(r.pid) }); if (!first) emit({ type: 'agent', event: 'start', pid: r.pid, ...rootInfo.get(r.pid) }); } }
      }
      for (const x of extraRoots()) if (!roots.includes(x.pid) && rows.some((r) => r.pid === x.pid)) { roots.push(x.pid); if (!rootInfo.has(x.pid)) { rootInfo.set(x.pid, { agent: x.agent || 'run', cwd: x.cwd || cwdOf(x.pid) }); emit({ type: 'agent', event: 'start', pid: x.pid, ...rootInfo.get(x.pid) }); } }
      for (const [pid, info] of rootInfo) if (!roots.includes(pid)) { rootInfo.delete(pid); gone.set(pid, info); }
      // An agent started from inside another agent's shell is that agent's own tree.
      // (One started with `agentpeek run` was asked for by name: it is always its own tree.)
      const explicit = new Set(extraRoots().map((x) => x.pid));
      const top = roots.filter((pid) => { if (explicit.has(pid)) return true; let p = rows.find((r) => r.pid === pid)?.ppid; for (let i = 0; i < 8 && p > 1; i++) { if (roots.includes(p)) return false; p = rows.find((r) => r.pid === p)?.ppid; } return true; });
      const now = descendants(rows, top);
      const t = Date.now();
      for (const [pid, r] of now) {
        if (live.has(pid)) continue;
        const bg = first || BACKGROUND.test(r.command) || /^\(.*\)$|<defunct>$/.test(r.command.trim()) || gone.has(pid); // an exited process not yet reaped is not a new one
        live.set(pid, { command: r.command, since: t, root: r.root, bg, info: rootInfo.get(r.root) });
        if (!bg) emit({ type: 'proc', event: 'start', pid, ppid: r.ppid, root: r.root, direct: r.ppid === r.root, command: r.command.slice(0, 4000), ...rootInfo.get(r.root) });
      }
      for (const [pid, r] of live) {
        if (now.has(pid)) continue;
        live.delete(pid);
        if (!r.bg) emit({ type: 'proc', event: 'end', pid, root: r.root, command: r.command.slice(0, 4000), ms: t - r.since, ...(r.info || rootInfo.get(r.root) || gone.get(r.root) || {}) });
      }
      // An agent has exited once the last process it started has been seen to end: the order a reader expects.
      for (const [pid, info] of gone) { if ([...live.values()].some((r) => r.root === pid && !r.bg)) continue; gone.delete(pid); emit({ type: 'agent', event: 'exit', pid, ...info }); }
      first = false;
    });
  };
  const timer = setInterval(tick, intervalMs);
  tick();
  const stop = () => clearInterval(timer);
  /** The agent processes seen now: [{ pid, agent, cwd }]. */
  stop.roots = () => [...rootInfo].map(([pid, info]) => ({ pid, ...info }));
  return stop;
}

// ── strace (Linux) ──────────────────────────────────────────────────────────────────────────────

const QUIET_PATHS = /^(\/proc\/|\/sys\/|\/dev\/|\/lib|\/usr\/lib|\/usr\/share\/|\/etc\/(ld\.so|localtime|nsswitch|passwd|group|ssl)|\/run\/|\/snap\/core)|\.so(\.[\d.]+)?$|\/node_modules\/|\/\.git\/objects\//;
const unq = (s) => { try { return JSON.parse(`"${s}"`); } catch { return s; } };

/**
 * Pure: one line of `strace -f` output → an event, or null for what is not worth showing
 * (failed calls, loader and system paths).
 */
export function parseStraceLine(line) {
  const m = /^(?:\[pid\s+)?(\d+)\]?\s+(?:\d+:\d+:\d+(?:\.\d+)?\s+)?(\w+)\((.*)\)\s+=\s+(-?\d+|\?)/.exec(line);
  if (!m) return null;
  const [, pid, call, args, ret] = m;
  if (ret.startsWith('-') || ret === '?') return null;
  const strs = [...args.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((x) => unq(x[1]));
  const ev = (op, p, extra = {}) => (p && !QUIET_PATHS.test(p) ? { type: 'fs', op, path: p, pid: Number(pid), ...extra } : null);
  switch (call) {
    case 'execve': { const argv = /\[(.*?)\](?:,|$)/.exec(args.slice(args.indexOf(',') + 1)); const list = argv ? [...argv[1].matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((x) => unq(x[1])) : []; return { type: 'fs', op: 'exec', path: strs[0], pid: Number(pid), argv: list.slice(0, 12) }; }
    case 'open': case 'openat': case 'openat2': case 'creat': {
      const flags = args.slice(args.lastIndexOf('"') + 1);
      const op = call === 'creat' || /O_CREAT/.test(flags) ? (/O_TRUNC|O_EXCL/.test(flags) || call === 'creat' ? 'write' : 'write') : /O_WRONLY|O_RDWR|O_APPEND/.test(flags) ? 'write' : /O_DIRECTORY/.test(flags) ? 'list' : 'read';
      return ev(op, strs[0]);
    }
    case 'unlink': case 'unlinkat': case 'rmdir': return ev('delete', strs[0]);
    case 'rename': case 'renameat': case 'renameat2': return ev('rename', strs[0], { to: strs[1] });
    case 'mkdir': case 'mkdirat': return ev('mkdir', strs[0]);
    case 'chdir': return ev('cd', strs[0]);
    case 'connect': { const a = /sin6?_addr=(?:inet_addr\("([^"]+)"\)|inet_pton\(AF_INET6?, "([^"]+)")/.exec(args); const port = /sin6?_port=htons\((\d+)\)/.exec(args); return a ? { type: 'fs', op: 'connect', path: `${a[1] || a[2]}:${port?.[1] || ''}`, pid: Number(pid) } : null; }
    default: return null;
  }
}

export const STRACE_ARGS = ['-f', '-qq', '-s', '256', '-e', 'trace=execve,open,openat,openat2,creat,unlink,unlinkat,rmdir,rename,renameat,renameat2,mkdir,mkdirat,chdir,connect'];
export function straceAvailable() { return process.platform === 'linux' && spawnSync('strace', ['-V'], { stdio: 'ignore' }).status === 0; }
