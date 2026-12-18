// Typing into the terminal an agent runs in, from the agentpeek window.
//
// Two ways to reach a terminal, both without touching the agent:
//   tmux   the agent's terminal is a tmux pane: found by its tty, typed into with `tmux send-keys`
//   run    the agent was started with `agentpeek run --input`: agentpeek owns its terminal and writes to it
// A terminal that is neither cannot be typed into from outside, and agentpeek says so.
import { execFile } from 'node:child_process';

const sh = (cmd, args, { timeout = 3000 } = {}) => new Promise((resolve) => execFile(cmd, args, { timeout, maxBuffer: 4_000_000 }, (err, stdout) => resolve(err ? null : String(stdout))));

/** Keys the window can send: name → [tmux key name, bytes for a raw terminal]. */
export const KEYS = {
  enter: ['Enter', '\r'], esc: ['Escape', '\x1b'], tab: ['Tab', '\t'], 'shift-tab': ['BTab', '\x1b[Z'], space: ['Space', ' '], backspace: ['BSpace', '\x7f'],
  up: ['Up', '\x1b[A'], down: ['Down', '\x1b[B'], right: ['Right', '\x1b[C'], left: ['Left', '\x1b[D'],
  'ctrl-c': ['C-c', '\x03'], 'ctrl-d': ['C-d', '\x04'], 'ctrl-u': ['C-u', '\x15'],
};

/** Pure: `ps -o pid=,tty=` output → Map(pid → '/dev/ttys012'); processes without a terminal are left out. */
export function parseTtys(text) {
  const out = new Map();
  for (const line of String(text).split('\n')) { const m = /^\s*(\d+)\s+(\S+)/.exec(line); if (m && !/^\?+$|^-$/.test(m[2])) out.set(Number(m[1]), m[2].startsWith('/') ? m[2] : `/dev/${m[2]}`); }
  return out;
}

/** Pure: `tmux list-panes -a -F '#{pane_id}\t#{pane_tty}\t#{session_name}:#{window_index}.#{pane_index}'` → panes. */
export function parsePanes(text) {
  return String(text).split('\n').map((l) => l.split('\t')).filter((p) => p.length >= 3 && p[0].startsWith('%')).map(([id, tty, name]) => ({ id, tty, name }));
}

export async function ttysOf(pids) {
  if (!pids.length) return new Map();
  return parseTtys(await sh('ps', ['-o', 'pid=,tty=', '-p', pids.join(',')]) || '');
}
export async function tmuxPanes() {
  return parsePanes(await sh('tmux', ['list-panes', '-a', '-F', '#{pane_id}\t#{pane_tty}\t#{session_name}:#{window_index}.#{pane_index}']) || '');
}
/** The text now on a pane's screen (to tell which of several terminals shows a given session). */
export const paneText = async (pane) => (await sh('tmux', ['capture-pane', '-p', '-J', '-t', pane])) || '';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Pure: what to run for a tmux pane. Text with line breaks is pasted (as a paste, where the program asked for that). */
export function tmuxPlan(pane, { text = '', keys = [], enter = false } = {}) {
  const plan = [];
  if (text) plan.push(/\n/.test(text) ? ['tmux', ['set-buffer', '-b', 'agentpeek', '--', text], ['tmux', ['paste-buffer', '-d', '-p', '-b', 'agentpeek', '-t', pane]]] : ['tmux', ['send-keys', '-t', pane, '-l', '--', text]]);
  for (const k of keys) if (KEYS[k]) plan.push(['tmux', ['send-keys', '-t', pane, KEYS[k][0]]]);
  if (enter) plan.push('pause', ['tmux', ['send-keys', '-t', pane, 'Enter']]);
  return plan;
}

/** Pure: the bytes for a terminal agentpeek owns. */
export function rawBytes({ text = '', keys = [], enter = false } = {}) {
  const pasted = /\n/.test(text) ? `\x1b[200~${text}\x1b[201~` : text;
  return { first: pasted + keys.map((k) => KEYS[k]?.[1] || '').join(''), then: enter ? '\r' : '' };
}

export async function sendTmux(pane, msg) {
  for (const step of tmuxPlan(pane, msg)) {
    // A full-screen program reads a line break that arrives with the text as part of it: let the text land first.
    if (step === 'pause') { await wait(150); continue; }
    const [cmd, args, after] = step;
    if ((await sh(cmd, args)) === null) return { ok: false, error: 'tmux refused (the pane may be gone)' };
    if (after && (await sh(after[0], after[1])) === null) return { ok: false, error: 'tmux refused the paste' };
  }
  return { ok: true };
}

/**
 * The terminals that could take input, for the agent processes agentpeek sees.
 * @param roots [{ pid, agent, cwd }]  @param channels Map(pid → write fn) of `agentpeek run --input` sessions
 * @returns [{ id, pid, agent, cwd, via: 'run' | 'tmux', label }], one per terminal
 */
export async function findTargets(roots, channels = new Map(), { ttys = ttysOf, panes = tmuxPanes } = {}) {
  const out = []; const seen = new Set();
  for (const r of roots) if (channels.has(r.pid)) { out.push({ id: `run:${r.pid}`, pid: r.pid, agent: r.agent, cwd: r.cwd, via: 'run', label: `${r.agent} (agentpeek run, pid ${r.pid})` }); seen.add(r.pid); }
  const rest = roots.filter((r) => !seen.has(r.pid));
  if (!rest.length) return out;
  const [tty, pane] = await Promise.all([ttys(rest.map((r) => r.pid)), panes()]);
  const byTty = new Map(pane.map((p) => [p.tty, p]));
  const used = new Set();
  for (const r of rest.sort((a, b) => a.pid - b.pid)) {
    const p = byTty.get(tty.get(r.pid)); if (!p || used.has(p.id)) continue; // a wrapper and its agent share one terminal
    used.add(p.id);
    out.push({ id: `tmux:${p.id}`, pid: r.pid, agent: r.agent, cwd: r.cwd, via: 'tmux', pane: p.id, label: `${r.agent} in tmux ${p.name}` });
  }
  return out;
}

/** Pure: which targets belong to a session: same agent, same folder; several → the ones whose screen shows `needle`. */
export function matchTargets(targets, { agent, cwd }, screens = new Map(), needle = '') {
  const norm = (p) => String(p || '').replace(/\/+$/, '');
  let c = targets.filter((t) => t.agent === agent && norm(t.cwd) === norm(cwd) && cwd);
  if (c.length > 1 && needle) { const hit = c.filter((t) => (screens.get(t.id) || '').replace(/\s+/g, ' ').includes(needle)); if (hit.length) c = hit; }
  return c;
}

/**
 * What this machine offers for a terminal the window can type into and read: is tmux here, and if
 * not, the line that installs it with the package manager found. Nothing is installed by agentpeek.
 */
export async function terminalSetup({ platform = process.platform, has = async (bin) => (await sh('sh', ['-c', `command -v ${bin}`])) !== null } = {}) {
  const v = platform === 'win32' ? null : await sh('tmux', ['-V']);
  if (v) return { tmux: true, version: v.trim(), install: null };
  const managers = platform === 'darwin' ? [['brew', 'brew install tmux'], ['port', 'sudo port install tmux']]
    : platform === 'win32' ? []
      : [['apt-get', 'sudo apt-get install -y tmux'], ['dnf', 'sudo dnf install -y tmux'], ['pacman', 'sudo pacman -S tmux'], ['zypper', 'sudo zypper install tmux'], ['apk', 'sudo apk add tmux'], ['brew', 'brew install tmux']];
  for (const [bin, line] of managers) if (await has(bin)) return { tmux: false, version: null, install: line };
  return { tmux: false, version: null, install: null, note: platform === 'win32' ? 'tmux runs inside WSL, not in native Windows.' : platform === 'darwin' ? 'Install Homebrew (https://brew.sh) first, then: brew install tmux' : 'Install tmux with your package manager.' };
}
