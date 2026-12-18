// Other machines. By default agentpeek shows this machine only. A machine added with
// `agentpeek machines add` is reached over ssh: agentpeek must be installed there too, its watcher
// keeps listening on that machine's own 127.0.0.1, and an ssh port forward carries it here. Nothing
// is opened to the network on either side, and whoever may not ssh to a machine cannot see it.
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import { spawn as nodeSpawn } from 'node:child_process';

export const REMOTE_PORT = 7348;
const NAME = /^[a-z0-9][a-z0-9._-]{0,40}$/i;
const TARGET = /^[a-z0-9_][a-z0-9_.@:-]{0,200}$/i; // host, user@host or an ssh config alias; never an option

export function machinesFile(home, env = process.env) { return path.join(env.AGENTPEEK_HOME || path.join(home, '.agentpeek'), 'machines.json'); }

/** A checked machine entry, or throws with a sentence for the person. */
export function machineEntry({ name, ssh, port } = {}) {
  if (!NAME.test(String(name || ''))) throw new Error('a machine name is letters, digits, dot, dash or underscore');
  const target = String(ssh || name);
  if (!TARGET.test(target)) throw new Error(`"${target}" is not an ssh host (use host, user@host or a name from ~/.ssh/config)`);
  const p = port === undefined || port === null || port === '' ? REMOTE_PORT : Number(port);
  if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error('the port must be a number between 1 and 65535');
  return { name: String(name), ssh: target, port: p };
}

export function loadMachines(file) {
  let list; try { list = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return []; }
  const out = [];
  for (const m of Array.isArray(list) ? list : []) { try { const e = machineEntry(m); if (!out.some((x) => x.name === e.name)) out.push(e); } catch { /* a bad line never breaks the rest */ } }
  return out;
}
export function saveMachines(file, list) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, `${JSON.stringify(list, null, 1)}\n`); }

/** What runs on the other machine: start its watcher if needed, say so, then stay until we hang up. */
export const remoteCommand = (port) => `exec "\${SHELL:-/bin/sh}" -lc 'agentpeek up --port ${Number(port)} >/dev/null && echo AGENTPEEK_UP && exec cat'`;
export const sshArgs = (m, localPort) => ['-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes', '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3',
  '-L', `127.0.0.1:${localPort}:127.0.0.1:${m.port}`, '--', m.ssh, remoteCommand(m.port)];

/** Why ssh gave up, as a sentence. */
export function sshFailure(name, stderr, code) {
  const t = String(stderr || '').trim(); const last = t.split('\n').filter(Boolean).pop() || '';
  if (/agentpeek: (command )?not found|command not found: agentpeek|agentpeek: No such file/i.test(t) || code === 127) return `agentpeek is not installed on ${name} (or not on its PATH)`;
  if (/Permission denied|publickey/i.test(t)) return `ssh to ${name} needs a key that works without a password`;
  if (/timed out|No route to host|Could not resolve|Connection refused|Network is unreachable/i.test(t)) return `${name} cannot be reached over ssh (${last.replace(/^ssh: /, '')})`;
  if (/did not start/i.test(t)) return `the watcher on ${name} did not start`;
  return last ? `ssh to ${name} failed: ${last.slice(0, 200)}` : `the connection to ${name} closed`;
}

const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

/** Opens the forward to one machine. Resolves once its watcher answers, with { port, close, closed }. */
export async function openSsh(m, { spawn = nodeSpawn, timeoutMs = 20_000 } = {}) {
  const localPort = await freePort();
  const child = spawn('ssh', sshArgs(m, localPort), { stdio: ['pipe', 'pipe', 'pipe'] });
  let err = ''; let out = ''; let up = false;
  const closed = new Promise((r) => { child.once('exit', (code) => r(code)); child.once('error', () => r(-1)); });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill(); reject(new Error(`${m.name} did not answer in ${Math.round(timeoutMs / 1000)} seconds`)); }, timeoutMs);
    child.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    child.stdout.on('data', (d) => { out = (out + d).slice(-400); if (!up && out.includes('AGENTPEEK_UP')) { up = true; clearTimeout(timer); resolve(); } });
    child.once('error', (e) => { clearTimeout(timer); reject(new Error(e.code === 'ENOENT' ? 'ssh is not installed on this machine' : e.message)); });
    child.once('exit', (code) => { clearTimeout(timer); if (!up) reject(new Error(sshFailure(m.name, err, code))); });
  });
  return { port: localPort, close: () => { try { child.stdin.end(); } catch { /* gone */ } child.kill(); }, closed: closed.then((code) => sshFailure(m.name, err, code)) };
}

/** The open connections, one per machine, opened when first asked for and closed when unused. */
export function createLinks({ list, open = openSsh, idleMs = 10 * 60_000, now = Date.now } = {}) {
  const links = new Map(); // name → { state: 'connecting' | 'up' | 'failed', promise, port, close, error, used, busy }
  const find = (name) => list().find((m) => m.name === name) || null;
  const drop = (name, error) => { const l = links.get(name); if (!l) return; try { l.close?.(); } catch { /* gone */ } if (error) links.set(name, { state: 'failed', error, at: now() }); else links.delete(name); };
  function get(name) {
    const m = find(name); if (!m) return Promise.reject(Object.assign(new Error(`no machine named ${name}`), { code: 'UNKNOWN' }));
    const have = links.get(name);
    if (have && have.state !== 'failed') { have.used = now(); return have.promise; }
    if (have && now() - have.at < 3000) return Promise.reject(new Error(have.error)); // a page that retries does not start an ssh per second
    const l = { state: 'connecting', used: now(), busy: 0 };
    l.promise = Promise.resolve().then(() => open(m)).then((c) => {
      if (links.get(name) !== l) { c.close?.(); throw new Error(`${name} was removed`); }
      Object.assign(l, { state: 'up', port: c.port, close: c.close });
      Promise.resolve(c.closed).then((why) => { if (links.get(name) === l) links.set(name, { state: 'failed', error: typeof why === 'string' && why ? why : `the connection to ${name} closed`, at: 0 }); });
      return l;
    }, (e) => { if (links.get(name) === l) links.set(name, { state: 'failed', error: e.message, at: now() }); throw e; });
    links.set(name, l);
    return l.promise;
  }
  const timer = setInterval(() => { for (const [name, l] of links) if (l.state === 'up' && !l.busy && now() - l.used > idleMs) drop(name); else if (!find(name)) drop(name); }, 30_000);
  timer.unref?.();
  return {
    get,
    status: () => list().map((m) => { const l = links.get(m.name); return { name: m.name, ssh: m.ssh, state: l ? l.state : 'idle', ...(l?.error ? { error: l.error } : {}) }; }),
    close: () => { clearInterval(timer); for (const name of [...links.keys()]) drop(name); },
  };
}
