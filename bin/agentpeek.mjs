#!/usr/bin/env node
// agentpeek: watch what an AI coding agent is doing, drawn as it happens.
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_PORT, lanAddresses, startServer } from '../lib/server.mjs';
import { renderTerminalQR } from '../lib/qr.mjs';
import { parseCommand } from '../lib/shell.mjs';
import { enrich } from '../lib/steps.mjs';
import { STRACE_ARGS, parseStraceLine, straceAvailable } from '../lib/proc.mjs';
import { AGENT_BINS, PROCESS_ONLY } from '../lib/agents.mjs';
import { createRecorder, recordingsDir } from '../lib/record.mjs';
import { summarize, toMarkdown } from '../lib/report.mjs';
import { sessionTree, treePage } from '../lib/tree.mjs';
import { createScreen } from '../lib/screen.mjs';
import { REMOTE_PORT, loadMachines, machineEntry, machinesFile, openSsh, saveMachines } from '../lib/machines.mjs';

const SELF = fileURLToPath(import.meta.url);
const HELP = `agentpeek: see what an AI coding agent is doing, as it does it.

  agentpeek                      open the window (starts the watcher if it is not running)
  agentpeek --phone              watch-only LAN mode + QR code to open on a phone or spare screen
  agentpeek --lan                same as --phone, and also opens the local desktop window
  agentpeek agents               which agents it can read on this machine, and which are active
  agentpeek run [--trace] [--input] -- <command…>
                             start any agent or program under agentpeek: every command it runs is drawn,
                             whether or not agentpeek knows that agent; --trace (Linux, needs strace)
                             also reports every program executed and every file opened or changed
                             --input gives the command a terminal agentpeek owns, so you can type to it
                             from the window (an agent inside tmux needs no flag: it is found)
  agentpeek explain "<shell line>" [--json]
                             the steps a shell line performs, as the window would draw them
  agentpeek history              recorded sessions (replay them with the History button in the window)
  agentpeek export <id|latest> [--format md|json|tree] [--out FILE]
                             a session as an audit report (what was asked, what was done, what
                             deserves a look) or as data
  agentpeek emit [--agent NAME] [--session ID]
                             send your own events: JSON lines on stdin (PROTOCOL.md)
  agentpeek hook [agent]         lifecycle-hook receiver (PreToolUse/PostToolUse JSON on stdin), for
                             agents with hooks. Always silent, always exit 0.
  agentpeek demo                 play one of every scene, on this folder's real files
  agentpeek serve [--no-open]    run the watcher in the foreground
  agentpeek status | stop | up    (up: start the watcher without opening a window)
  agentpeek machines             other machines whose agents this window can show (over ssh)
  agentpeek machines add <name> [ssh-host] [--remote-port N]
  agentpeek machines remove <name>
                             by default only this machine is shown. An added machine needs agentpeek
                             installed and ssh that works without a password; pick it in the window
                             or open it directly with: agentpeek --machine <name>

  --port N (or AGENTPEEK_PORT, default ${DEFAULT_PORT})   --cwd DIR  only sessions working under DIR
  --phone / --lan / --host IP    expose read-only watch access on your LAN (prints a QR code)
  AGENTPEEK_BROWSER=default      open a normal browser tab instead of a small app window
  --ask builtin|frame|off (or AGENTPEEK_ASK_UI)   questions asked through a talkweb2me server:
                                  builtin  agentpeek's own form, in its own look (default)
                                  frame    that server's page, embedded as it is
                                  off      not shown here
  AGENTPEEK_INPUT=0              the window can only watch, never type into a terminal
  AGENTPEEK_RECORD=0             keep no history   AGENTPEEK_KEEP_DAYS=N (default 30)   AGENTPEEK_HOME (default ~/.agentpeek)

Nothing is installed in the agent. Claude Code, Codex, Gemini CLI, OpenCode, Kimi Code, Qwen Code,
Pi and lph are read from the session records they already write; any other agent is drawn from
the processes it starts. From your own code: import { createReporter } from '@greg4fun/agentpeek'.
It listens on 127.0.0.1 by default. With --phone or --lan, remote devices on your Wi-Fi are
watch-only (they cannot type, stop agents, or use SSH relays); another machine is reached through ssh.`;

function parseArgs(argv) {
  const flags = {}; const pos = []; let rest = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { rest = argv.slice(i + 1); break; }
    if (a.startsWith('--')) { const k = a.slice(2); if (['port', 'host', 'cwd', 'agent', 'session', 'format', 'out', 'limit', 'ask', 'machine', 'remote-port'].includes(k)) flags[k] = argv[++i]; else flags[k] = true; } else pos.push(a);
  }
  return { flags, pos, rest };
}

const { flags, pos, rest } = parseArgs(process.argv.slice(2));
const port = Number(flags.port || process.env.AGENTPEEK_PORT || DEFAULT_PORT);
const base = `http://127.0.0.1:${port}`;

async function state() { try { const r = await fetch(`${base}/state`, { signal: AbortSignal.timeout(800) }); return r.ok ? await r.json() : null; } catch { return null; } }
async function post(body, q = '') { try { await fetch(`${base}/ingest${q}`, { method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(1500) }); return true; } catch { return false; } }

const wantLan = !!(flags.lan || flags.phone || (flags.host && !['127.0.0.1', 'localhost', '::1'].includes(flags.host)));

function printLanBanner() {
  const ips = flags.host && !['0.0.0.0', '::'].includes(flags.host) ? [flags.host] : lanAddresses();
  const primary = ips[0];
  if (!primary) {
    console.log(`\nPhone / spare screen: no LAN IPv4 address detected. Open http://<this-machine-ip>:${port}/?kiosk=1 on your Wi-Fi.`);
    return;
  }
  const phoneUrl = `http://${primary}:${port}/?kiosk=1`;
  console.log(`\nWatch on a phone or spare screen (same Wi-Fi, read-only):\n  ${phoneUrl}`);
  if (ips.length > 1) console.log(`  Other LAN addresses: ${ips.slice(1).map((ip) => `http://${ip}:${port}/?kiosk=1`).join(', ')}`);
  try { console.log(`\n${renderTerminalQR(phoneUrl)}\n`); } catch { /* payload too long */ }
  console.log('LAN clients are watch-only (cannot type, stop agents, or access SSH machines).');
  console.log(`Local controls stay on ${base}/\n`);
}

async function ensureServer() {
  const cur = await state();
  if (cur) {
    if (wantLan && !cur.lan) {
      console.error(`agentpeek is already running loopback-only on port ${port}.\nRun "agentpeek stop" then "agentpeek ${flags.phone ? '--phone' : '--lan'}", or pass --port ${port + 1}.`);
      return false;
    }
    return true;
  }
  const logFile = path.join(os.tmpdir(), `agentpeek-${port}.log`);
  const out = fs.openSync(logFile, 'a');
  const args = [SELF, 'serve', '--no-open', '--port', String(port)];
  if (flags.lan || flags.phone) args.push('--lan');
  if (flags.host) args.push('--host', flags.host);
  if (flags.cwd) args.push('--cwd', path.resolve(flags.cwd));
  if (typeof flags.ask === 'string') args.push('--ask', flags.ask);
  spawn(process.execPath, args, { detached: true, stdio: ['ignore', out, out] }).unref();
  for (let i = 0; i < 40; i++) { await new Promise((r) => setTimeout(r, 100)); if (await state()) return true; }
  console.error(`agentpeek: the watcher did not start; see ${logFile}`);
  return false;
}

function openWindow() {
  const url = `${base}/${typeof flags.machine === 'string' ? `?m=${encodeURIComponent(flags.machine)}` : ''}`;
  if (process.env.AGENTPEEK_BROWSER !== 'default' && process.platform === 'darwin') {
    for (const app of ['Google Chrome', 'Microsoft Edge', 'Brave Browser', 'Chromium']) {
      if (!fs.existsSync(`/Applications/${app}.app`)) continue;
      if (spawnSync('open', ['-na', app, '--args', `--app=${url}`, '--window-size=600,860', '--window-position=40,60']).status === 0) return `${app} window`;
    }
  }
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const r = spawnSync(cmd, process.platform === 'win32' ? ['/c', 'start', '', url] : [url], { stdio: 'ignore' });
  return r.status === 0 ? 'browser' : null;
}

function explain(line) {
  const { steps } = parseCommand(line, { cwd: process.cwd() });
  enrich(steps);
  if (flags.json) { console.log(JSON.stringify(steps, null, 2)); return; }
  const J = { start: ' ', '&&': 'then (if that worked)', '||': 'else (if that failed)', ';': 'then', '|': 'its output flows into' };
  steps.forEach((s, i) => {
    if (i) console.log(`    ↓ ${J[s.join] || s.join}`);
    const extra = [];
    if (s.op === 'cd') extra.push(s.exists ? `${s.total} entries there` : 'no such folder');
    for (const f of s.files || []) extra.push(`${f.show || f.given}: ${f.exists === false ? 'missing' : f.dir ? `folder${f.total !== undefined ? `, ${f.total} entries` : ''}` : f.count !== undefined ? `${f.count} ${s.unit}` : f.lines !== undefined ? `${f.lines} lines` : 'file'}`);
    if (s.op === 'search') extra.push(`${s.total} file${s.total === 1 ? '' : 's'} to look through`);
    if (s.writes) extra.push(`writes ${s.writes.map((f) => f.given).join(', ')}`);
    console.log(`${String(i + 1).padStart(2)}. [${s.op}] ${s.label}`);
    for (const e of extra.slice(0, 8)) console.log(`      · ${e}`);
  });
}

async function demo() {
  if (!(await ensureServer())) return 1;
  const cwd = process.cwd();
  const session = `demo:${Date.now().toString(36)}`;
  const some = fs.readdirSync(cwd).filter((n) => /\.(m?js|ts|md|json)$/.test(n)).slice(0, 3);
  const f0 = some[0] || 'README.md';
  const out = (cmd) => { const r = spawnSync('sh', ['-c', cmd], { cwd, encoding: 'utf8', timeout: 8000 }); return `${r.stdout || ''}${r.stderr || ''}`; };
  let n = 0;
  const send = async (events, gap = 2600) => { await post({ agent: 'demo', session, events: events.map((e) => ({ cwd, ...e })) }); await new Promise((r) => setTimeout(r, gap)); };
  const tool = async (name, input, output, gap) => { const id = `demo-${++n}`; await send([{ type: 'tool', id, tool: name, input }], 500); await send([{ type: 'result', id, ok: true, output: output ?? '' }], gap ?? 2600 + 1500 * Math.min(4, (input.command || '').split(/&&|\||;/).length - 1)); };
  await send([{ type: 'session' }, { type: 'prompt', text: 'Show me everything you can draw.' }]);
  await send([{ type: 'think', text: 'Look at the folder first, then read the main file, search it, change it and run the tests.', ms: 2400 }], 3000);
  const c1 = `cd ${cwd} && wc -l ${some.join(' ') || f0} && cat ${f0} | head`;
  await tool('Bash', { command: c1, description: 'Look around' }, out(c1));
  const c2 = `grep -rn "import" . --include=*.mjs | head -20`;
  await tool('Bash', { command: c2 }, out(c2));
  await tool('Read', { file_path: path.join(cwd, f0), limit: 12 }, '');
  await tool('Grep', { pattern: 'export', path: cwd, output_mode: 'files_with_matches' }, out('grep -rl export . --exclude-dir=node_modules --exclude-dir=.git | head -30'));
  await tool('Glob', { pattern: '**/*.mjs', path: cwd }, out("find . -name '*.mjs' -not -path './node_modules/*' | head -30"));
  await tool('Edit', { file_path: path.join(cwd, f0), old_string: 'const answer = 41;\nreturn answer;', new_string: 'const answer = 42;\n// the right one\nreturn answer;' }, 'edited');
  await tool('Write', { file_path: path.join(cwd, 'notes/plan.md'), content: '# Plan\n\n1. Read the code\n2. Fix the bug\n3. Run the tests\n' }, 'written');
  await tool('Bash', { command: 'ls -la && find . -name "*.test.mjs" -type f | sort | uniq -c' }, out('ls -la | head -30'));
  await tool('Bash', { command: 'mkdir -p tmp/out && cp a.txt tmp/out/ && mv tmp/out/a.txt tmp/out/b.txt && rm -rf tmp' }, '');
  await tool('Bash', { command: 'npm test 2>&1 | tail -5' }, '# tests 31\n# pass 31\n# fail 0\n# duration_ms 412', 3500);
  await tool('Bash', { command: 'git add -A && git commit -m "Fix the answer" && git push origin main' }, '[main 1a2b3c4] Fix the answer\n 1 file changed, 2 insertions(+), 1 deletion(-)\nTo origin\n   9f8e7d6..1a2b3c4  main -> main', 6500);
  await tool('Bash', { command: 'curl -s https://example.com/api/status | jq .ok; ssh buildbox "uptime"; sleep 2' }, 'true\n 10:02 up 41 days', 6500);
  await tool('WebSearch', { query: 'node fs.globSync availability' }, 'results');
  await tool('TodoWrite', { todos: [{ content: 'Read the code', status: 'completed' }, { content: 'Fix the bug', status: 'completed' }, { content: 'Run the tests', status: 'in_progress' }, { content: 'Write it up', status: 'pending' }] }, 'ok');
  await send([{ type: 'say', text: 'Done: the answer is fixed, 31 tests pass and the commit is pushed.' }, { type: 'turn-end' }], 200);
  console.log('Demo sent.');
  return 0;
}

async function run() {
  if (!rest?.length) { console.error('agentpeek run [--trace] -- <command…>'); return 2; }
  const up = await ensureServer();
  if (up && !flags['no-open'] && !(await state())?.viewers) openWindow();
  const trace = flags.trace && straceAvailable();
  if (flags.trace && !trace) console.error(process.platform === 'linux' ? 'agentpeek: strace is not installed; following the process tree only.' : 'agentpeek: --trace needs Linux (strace). On this system the process tree is followed instead.');
  // strace writes its log to a named pipe: Node's own pipes are sockets, which strace cannot open by path.
  let fifo = null;
  if (trace) { fifo = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'agentpeek-trace-')), 'log'); if (spawnSync('mkfifo', [fifo]).status !== 0) { console.error('agentpeek: mkfifo failed; following the process tree only.'); fifo = null; } }
  // --input: the command gets a terminal agentpeek owns, so the window can type into it. Needs python3 (its pty module).
  let bridge = !!flags.input && !fifo;
  if (flags.input && fifo) console.error('agentpeek: --input and --trace cannot be combined yet; tracing only.');
  if (bridge && spawnSync('python3', ['-c', 'import pty']).status !== 0) { console.error('agentpeek: --input needs python3; starting without it.'); bridge = false; }
  const child = fifo
    ? spawn('strace', [...STRACE_ARGS, '-o', fifo, '--', ...rest], { stdio: 'inherit' })
    : bridge
      ? spawn('python3', [path.join(path.dirname(SELF), '..', 'lib', 'pty-bridge.py'), ...rest], { stdio: ['inherit', 'inherit', 'inherit', 'pipe', 'pipe'] })
      : spawn(rest[0], rest.slice(1), { stdio: 'inherit' });
  // Listen before anything is awaited: a short command can be gone by the time the watcher answers.
  const ended = new Promise((resolve) => {
    child.on('error', (e) => { console.error(`agentpeek: cannot start ${rest[0]}: ${e.message}`); resolve(127); });
    child.on('exit', (code, sig) => resolve(sig ? 128 : code ?? 0));
  });
  // The name the window shows: the program, or the script when the program is only an interpreter.
  const named = /^(node|bun|deno|python3?|ruby|npx|uvx?|tsx)$/.test(path.basename(rest[0])) ? rest.slice(1).find((x) => !x.startsWith('-')) || rest[0] : rest[0];
  const known = AGENT_BINS.get(path.basename(named).replace(/\.(m?[jt]s|py|rb|sh)$/, ''));
  const root = { pid: child.pid, agent: flags.agent || known || path.basename(named).replace(/\.(m?[jt]s|py|rb|sh)$/, ''), cwd: process.cwd() };
  await post({ root });
  if (bridge && up) {
    // What the window sends arrives here, one JSON line each, and is written to the command's terminal.
    const pipe = child.stdio[3]; pipe.on('error', () => {});
    // A copy of what the command prints, kept as the screen it draws, so the window can show its menus.
    const screen = createScreen(process.stdout.columns || 80, process.stdout.rows || 24);
    const dec = new TextDecoder(); child.stdio[4].on('data', (d) => screen.write(dec.decode(d, { stream: true }))); child.stdio[4].on('error', () => {});
    process.stdout.on('resize', () => screen.resize(process.stdout.columns, process.stdout.rows));
    (async () => {
      try {
        const r = await fetch(`${base}/input?pid=${child.pid}`);
        let buf = '';
        for await (const chunk of r.body) {
          buf += Buffer.from(chunk).toString('utf8'); let nl;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl); buf = buf.slice(nl + 1); if (!line.trim()) continue; const m = JSON.parse(line);
            if (m.screen) { fetch(`${base}/screen?pid=${child.pid}&id=${encodeURIComponent(m.screen)}`, { method: 'POST', body: screen.text() }).catch(() => {}); continue; }
            if (m.first) pipe.write(m.first); if (m.then) setTimeout(() => pipe.write(m.then), 150);
          }
        }
      } catch { /* watcher gone: the command runs on */ }
    })();
  }
  let traced = Promise.resolve();
  if (fifo) {
    let buf = ''; let batch = [];
    const flush = () => { if (batch.length) { post({ agent: root.agent, events: batch }); batch = []; } };
    const timer = setInterval(flush, 150);
    const log = fs.createReadStream(fifo, { encoding: 'utf8' });
    traced = new Promise((resolve) => { log.on('close', resolve); log.on('error', resolve); });
    log.on('data', (d) => {
      buf += d; let nl;
      while ((nl = buf.indexOf('\n')) >= 0) { const ev = parseStraceLine(buf.slice(0, nl)); buf = buf.slice(nl + 1); if (ev) batch.push({ ...ev, cwd: root.cwd, agent: root.agent }); if (batch.length > 400) flush(); }
    });
    traced = traced.then(() => { clearInterval(timer); flush(); fs.rmSync(path.dirname(fifo), { recursive: true, force: true }); });
  }
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => { try { child.kill(sig); } catch { /* gone */ } });
  const code = await ended;
  if (bridge) setTimeout(() => process.exit(code), 2500).unref(); // the open /input request must not keep us alive
  await Promise.race([traced, new Promise((r) => setTimeout(r, 2000))]); // a daemon the command left behind keeps the pipe open
  await post({ root: { pid: root.pid, gone: true } });
  return code;
}

async function main() {
  const cmd = flags.help ? 'help' : pos[0] || (rest ? 'run' : 'open');
  switch (cmd) {
    case 'help': console.log(HELP); return 0;
    case 'serve': {
      let srv;
      try { srv = await startServer({ port, host: flags.host || null, lan: !!(flags.lan || flags.phone), onlyCwd: flags.cwd ? path.resolve(flags.cwd) : null, ...(typeof flags.ask === 'string' ? { askUi: flags.ask } : {}), log: (m) => console.error(`[agentpeek] ${m}`) }); } catch (e) { console.error(e.code === 'EADDRINUSE' ? `agentpeek: port ${port} is in use (agentpeek status)` : `agentpeek: ${e.message}`); return 1; }
      console.log(`agentpeek is watching: ${base}/`);
      if (srv.lan) printLanBanner();
      if (!flags['no-open'] && !flags.phone) openWindow();
      process.on('SIGINT', () => { srv.close(); process.exit(0); });
      process.on('SIGTERM', () => { srv.close(); process.exit(0); });
      return await new Promise(() => {});
    }
    case 'open': {
      if (!(await ensureServer())) return 1;
      if (wantLan) printLanBanner();
      if (flags.phone && !flags.open) return 0;
      const how = openWindow();
      console.log(how ? `agentpeek: ${base}/ (opened in a ${how})` : `agentpeek: open ${base}/`);
      return 0;
    }
    case 'up': { if (!(await ensureServer())) { console.error('agentpeek: the watcher did not start'); return 1; } console.log(`agentpeek is watching on ${base}/`); if (wantLan) printLanBanner(); return 0; }
    case 'machines': {
      const file = machinesFile(os.homedir()); const list = loadMachines(file); const sub = pos[1] || 'list';
      if (sub === 'add') {
        let m; try { m = machineEntry({ name: pos[2], ssh: pos[3], port: flags['remote-port'] }); } catch (e) { console.error(`agentpeek: ${e.message}\n  agentpeek machines add <name> [ssh-host] [--remote-port N]`); return 2; }
        process.stdout.write(`Checking ${m.name} (ssh ${m.ssh})… `);
        let link; try { link = await openSsh(m); } catch (e) { console.log(`no.\nagentpeek: ${e.message}\nNothing was added.`); return 1; }
        let seen = null; try { seen = await (await fetch(`http://127.0.0.1:${link.port}/state`, { signal: AbortSignal.timeout(4000) })).json(); } catch { /* reported below */ }
        link.close();
        if (!seen?.ok) { console.log(`no.\nagentpeek: ${m.name} was reached, but its watcher did not answer on port ${m.port}.\nNothing was added.`); return 1; }
        saveMachines(file, [...list.filter((x) => x.name !== m.name), m]);
        console.log(`ok, ${seen.sessions.length} session${seen.sessions.length === 1 ? '' : 's'} there.\nAdded. Pick "${m.name}" at the top of the window, or: agentpeek --machine ${m.name}`);
        return 0;
      }
      if (sub === 'remove' || sub === 'rm') {
        if (!list.some((x) => x.name === pos[2])) { console.error(`agentpeek: no machine named ${pos[2] || '(none given)'}`); return 1; }
        saveMachines(file, list.filter((x) => x.name !== pos[2])); console.log(`Removed ${pos[2]}. Nothing was changed on that machine.`); return 0;
      }
      if (sub !== 'list') { console.error('agentpeek machines [add <name> [ssh-host] | remove <name>]'); return 2; }
      if (!list.length) { console.log('Only this machine is shown. To add another one (agentpeek installed there, ssh without a password):\n  agentpeek machines add <name> [ssh-host]'); return 0; }
      for (const m of list) console.log(`  ${m.name.padEnd(24)} ssh ${m.ssh}${m.port === REMOTE_PORT ? '' : `  port ${m.port}`}`);
      return 0;
    }
    case 'run': return run();
    case 'explain': { const line = pos.slice(1).join(' ') || fs.readFileSync(0, 'utf8'); explain(line); return 0; }
    case 'demo': return demo();
    case 'hook': {
      let body = ''; try { body = fs.readFileSync(0, 'utf8'); } catch { /* no stdin */ }
      try { const j = JSON.parse(body); await post(j, `?agent=${encodeURIComponent(pos[1] || 'claude')}`); } catch { /* never disturb the agent */ }
      return 0;
    }
    case 'history': {
      const rec = createRecorder({ dir: recordingsDir(os.homedir()), keepDays: 0 }); const list = rec.list();
      if (flags.json) { console.log(JSON.stringify(list, null, 1)); return 0; }
      if (!list.length) { console.log(`Nothing recorded yet (${rec.dir}). Sessions are recorded while agentpeek is running.`); return 0; }
      for (const m of list.slice(0, Number(flags.limit) || 40)) console.log(`${new Date(m.first).toISOString().slice(0, 16).replace('T', ' ')}  ${String(m.agent).padEnd(9)} ${String(m.tools).padStart(4)} actions  ${(m.title || '').padEnd(22).slice(0, 22)}  ${m.id}\n${' '.repeat(18)}${(m.firstPrompt || '').replace(/\s+/g, ' ').slice(0, 100)}`);
      console.log(`\nagentpeek export <id | latest> [--format md|json|tree] [--out FILE]     replay: History button in the window`);
      return 0;
    }
    case 'export': {
      const rec = createRecorder({ dir: recordingsDir(os.homedir()), keepDays: 0 });
      const want = pos[1] || 'latest'; const id = want === 'latest' ? rec.list()[0]?.id : want;
      const evs = id ? rec.load(id) : [];
      if (!evs.length) { console.error(`agentpeek: no recording ${want === 'latest' ? 'yet' : `named ${want}`} (see: agentpeek history)`); return 1; }
      const sum = summarize(evs); const fmt = flags.format || (String(flags.out || '').endsWith('.json') ? 'json' : /\.html?$/.test(String(flags.out || '')) ? 'tree' : 'md');
      const text = fmt === 'tree' ? treePage(sessionTree(evs), { source: fs.readFileSync(new URL('../lib/tree.mjs', import.meta.url), 'utf8') }) : fmt === 'json' ? JSON.stringify({ format: 'agentpeek-session-1', exported: new Date().toISOString(), host: os.hostname(), summary: { ...sum, turns: undefined }, events: evs }, null, 1) : toMarkdown(sum, { host: os.hostname() });
      if (flags.out) { fs.writeFileSync(flags.out, text); console.log(`${path.resolve(flags.out)} (${evs.length} events)`); } else process.stdout.write(text);
      return 0;
    }
    case 'agents': {
      if (!(await ensureServer())) return 1;
      const list = await (await fetch(`${base}/agents`)).json();
      console.log('Read from their own session records:');
      for (const a of list) console.log(`  ${a.label.padEnd(12)} ${a.stores ? `${String(a.stores).padStart(5)} session${a.stores === 1 ? ' ' : 's'} found${a.active ? `, ${a.active} active now` : ''}` : '    - none on this machine'}`);
      console.log(`\nDrawn from their processes (no reader yet): ${PROCESS_ONLY.join(', ')}\nAnything else: agentpeek run -- <command>, or send events yourself (PROTOCOL.md).`);
      return 0;
    }
    case 'emit': {
      // Events as JSON lines on stdin (PROTOCOL.md) → the watcher. For agents in any language.
      if (!(await ensureServer())) return 1;
      const agent = flags.agent || 'agent'; const session = `${agent}:${flags.session || `emit-${process.ppid}`}`; const cwd = path.resolve(flags.cwd || process.cwd());
      let buf = ''; let bad = 0;
      for await (const chunk of process.stdin) {
        buf += chunk; let nl; const events = [];
        while ((nl = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1); if (!line) continue; try { events.push({ cwd, ...JSON.parse(line) }); } catch { bad++; } }
        if (events.length) await post({ agent, session, events });
      }
      if (buf.trim()) { try { await post({ agent, session, events: [{ cwd, ...JSON.parse(buf) }] }); } catch { bad++; } }
      if (bad) console.error(`agentpeek emit: ${bad} line${bad === 1 ? ' was' : 's were'} not JSON and ${bad === 1 ? 'was' : 'were'} skipped`);
      return 0;
    }
    case 'status': { const s = await state(); if (!s) { console.log('agentpeek is not running.'); return 1; } console.log(`agentpeek is watching on ${base}/${s.lan ? ' (+ LAN watch-only)' : ''} (pid ${s.pid}, ${s.viewers} window${s.viewers === 1 ? '' : 's'}, ${s.events} events)`); for (const x of s.sessions.slice(0, 8)) console.log(`  ${x.state.padEnd(8)} ${x.agent.padEnd(7)} ${x.title || x.cwd || x.key}`); return 0; }
    case 'stop': { try { await fetch(`${base}/stop`, { method: 'POST', signal: AbortSignal.timeout(800) }); console.log('agentpeek stopped.'); } catch { console.log('agentpeek was not running.'); } return 0; }
    default: console.error(`agentpeek: unknown command "${cmd}"\n\n${HELP}`); return 2;
  }
}

main().then((c) => { if (typeof c === 'number') process.exit(c); }, (e) => { console.error(`agentpeek: ${e.message}`); process.exit(1); });
