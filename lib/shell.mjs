// Pure: one shell line → the steps it really performs.
//
//   cd ~/p && wc -l a.js b.js && cat c.js | head
//   → cd(~/p) → count(a.js, b.js) → read(c.js) ⟶| slice(first 10 lines)
//
// This is not a shell. It reads enough of sh/bash/zsh syntax (quotes, escapes, $( ), operators,
// redirects, heredocs, env prefixes, wrappers such as sudo/timeout/xargs) to say which program
// runs on which files, in which directory, joined how. What it cannot read it reports as a
// plain `run` step with the original text, never as a guess.
import * as os from 'node:os';
import * as path from 'node:path';

const OPERATORS = ['&&', '||', '|&', ';;', ';', '|', '&', '\n'];

/** Split a line into words and operators. Quotes are removed, `quoted` marks words that had any. */
export function tokenize(src) {
  const out = [];
  let i = 0;
  const n = src.length;
  let cur = null; // { text, quoted, raw }
  const start = () => (cur ||= { text: '', quoted: false, start: i });
  const push = () => { if (cur) { out.push({ t: 'word', v: cur.text, quoted: cur.quoted, start: cur.start, end: i }); cur = null; } };
  const pendingHeredocs = [];
  while (i < n) {
    const c = src[i];
    if (c === '\\' && i + 1 < n) {
      if (src[i + 1] === '\n') { i += 2; continue; }
      start().text += src[i + 1]; i += 2; continue;
    }
    if (c === "'") {
      const j = src.indexOf("'", i + 1);
      const end = j < 0 ? n : j;
      start(); cur.text += src.slice(i + 1, end); cur.quoted = true; i = end + 1; continue;
    }
    if (c === '"') {
      start(); cur.quoted = true; i++;
      while (i < n && src[i] !== '"') {
        if (src[i] === '\\' && i + 1 < n && '"\\$`\n'.includes(src[i + 1])) { cur.text += src[i + 1]; i += 2; continue; }
        cur.text += src[i++];
      }
      i++; continue;
    }
    if (c === '$' && src[i + 1] === '(') {
      // Command substitution: kept as one opaque word.
      let depth = 0; let j = i + 1;
      for (; j < n; j++) { if (src[j] === '(') depth++; else if (src[j] === ')') { depth--; if (!depth) break; } }
      start(); cur.text += src.slice(i, j + 1); cur.subst = true; i = j + 1; continue;
    }
    if (c === '`') {
      const j = src.indexOf('`', i + 1); const end = j < 0 ? n : j;
      start(); cur.text += src.slice(i, end + 1); i = end + 1; continue;
    }
    if (c === '#' && !cur) { // comment to end of line
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    if (c === ' ' || c === '\t') { push(); i++; continue; }
    if (c === '\n') {
      push(); const nlTok = { t: 'op', v: ';', start: i, end: i + 1 }; out.push(nlTok); i++;
      // Heredoc bodies start on the line after the operator that announced them.
      while (pendingHeredocs.length) {
        const h = pendingHeredocs.shift();
        const lines = [];
        while (i < n) {
          let e = src.indexOf('\n', i); if (e < 0) e = n;
          const line = src.slice(i, e); i = Math.min(n, e + 1);
          if ((h.strip ? line.replace(/^\t+/, '') : line) === h.tag) break;
          lines.push(line);
        }
        h.token.body = lines.join('\n');
        nlTok.end = i; // the next command starts after the heredoc body, not inside it
      }
      continue;
    }
    // Redirects: [n]>[>|&] target, [n]<, <<[-]TAG, <<<word, &>
    const rm = /^(\d*)(<<<|<<-?|>>|>&|>\||<&|&>>|&>|>|<)/.exec(src.slice(i, i + 6));
    if (rm && (!cur || /^\d+$/.test(cur.text) === false || rm[1] === '')) {
      if (!(c === '&' && !rm[0].startsWith('&>'))) {
        push();
        const tok = { t: 'redir', v: rm[2], fd: rm[1], start: i, end: i + rm[0].length };
        i += rm[0].length;
        if (tok.v.startsWith('<<') && tok.v !== '<<<') {
          while (src[i] === ' ') i++;
          let tag = ''; let q = false;
          while (i < n && !/[\s;|&]/.test(src[i])) { if (src[i] === "'" || src[i] === '"') { q = true; i++; continue; } tag += src[i++]; }
          tok.tag = tag; tok.quotedTag = q;
          pendingHeredocs.push({ tag, strip: tok.v === '<<-', token: tok });
        }
        out.push(tok); continue;
      }
    }
    const op = OPERATORS.find((o) => src.startsWith(o, i));
    if (op) { push(); out.push({ t: 'op', v: op === '|&' ? '|' : op, start: i, end: i + op.length }); i += op.length; continue; }
    if ((c === '(' || c === ')') && !cur) { out.push({ t: 'paren', v: c, start: i, end: i + 1 }); i++; continue; }
    if (c === ')' && cur) { push(); out.push({ t: 'paren', v: c, start: i, end: i + 1 }); i++; continue; }
    start().text += c; i++;
  }
  push();
  return out;
}

// Flags that swallow the next word, per program (so the value is not taken for a file).
const VALUE_FLAGS = {
  head: ['-n', '-c', '--lines', '--bytes'], tail: ['-n', '-c', '--lines', '--bytes'],
  grep: ['-e', '-f', '-A', '-B', '-C', '-m', '--include', '--exclude', '--exclude-dir', '--color', '-d'],
  rg: ['-e', '-g', '-t', '-T', '-A', '-B', '-C', '-m', '--glob', '--type', '--max-count', '-j', '--max-depth', '--sort'],
  find: [], fd: ['-e', '-t', '-d', '--max-depth', '-x'],
  sed: ['-e', '-f'], awk: ['-F', '-v', '-f'], sort: ['-k', '-t', '-o'], cut: ['-d', '-f', '-c'], xargs: ['-n', '-I', '-P', '-L', '-d'],
  curl: ['-H', '-X', '-d', '-o', '-u', '-F', '--data', '--header', '--request', '--output', '-m', '--max-time', '-A', '--form-string', '--data-raw', '-w', '--connect-timeout', '-b', '-c', '-e'],
  ssh: ['-p', '-i', '-o', '-l', '-L', '-R', '-J', '-F'], git: ['-C', '-c', '-m', '--message', '-b', '-n', '--author', '--format', '--pretty'], tree: ['-L', '-I', '-P'], ls: [], wc: [], cat: [],
  jq: ['--arg', '--argjson'], timeout: ['-s', '-k'], node: ['-e', '-p', '-r', '--import', '--require'], python3: ['-c', '-m'], python: ['-c', '-m'],
  npm: ['--prefix', '-w', '--workspace'], npx: ['-p', '--package'], tmux: ['-t', '-s', '-L', '-S', '-F'], du: ['-d', '--max-depth'], lsof: ['-i', '-p'],
};

const READERS = new Set(['cat', 'bat', 'less', 'more', 'tac', 'nl', 'strings', 'xxd', 'hexdump', 'od', 'zcat', 'file', 'stat', 'md5', 'md5sum', 'shasum', 'sha256sum', 'diff', 'cmp', 'source', '.', 'open']);
const SEARCHERS = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'zgrep']);
const TRANSFORMS = new Set(['sort', 'uniq', 'cut', 'tr', 'awk', 'jq', 'yq', 'column', 'rev', 'paste', 'fold', 'fmt', 'expand', 'base64', 'gzip', 'gunzip', 'xargs', 'tee', 'python3', 'python', 'node', 'perl', 'ruby']);
const RUNNERS = new Set(['node', 'python', 'python3', 'tsx', 'ts-node', 'deno', 'bun', 'ruby', 'perl', 'php', 'java', 'go', 'cargo', 'rustc', 'make', 'cmake', 'gcc', 'clang', 'swift', 'xcodebuild', 'bash', 'sh', 'zsh', 'npm', 'pnpm', 'yarn', 'npx', 'pip', 'pip3', 'uv', 'brew', 'apt', 'apt-get', 'docker', 'kubectl', 'wrangler', 'tsc', 'eslint', 'vitest', 'jest', 'pytest', 'esbuild', 'vite']);
const NET = new Set(['curl', 'wget', 'ssh', 'scp', 'rsync', 'gh', 'ping', 'nc', 'dig', 'nslookup', 'http', 'sftp', 'telnet']);
const WRAPPERS = new Set(['sudo', 'time', 'nohup', 'nice', 'command', 'exec', 'env', 'builtin', 'noglob', 'caffeinate', 'stdbuf', 'unbuffer']);
const KEYWORDS = new Set(['do', 'then', 'else', 'elif', 'fi', 'done', '{', '}', '!', 'esac']);
const PROCESS_TOOLS = new Set(['ps', 'pgrep', 'pkill', 'kill', 'killall', 'top', 'lsof', 'launchctl', 'systemctl', 'tmux', 'screen', 'df', 'du', 'uname', 'whoami', 'hostname', 'date', 'uptime', 'id', 'sw_vers', 'system_profiler', 'ifconfig', 'ip', 'netstat', 'free', 'nvidia-smi']);

const expandHome = (p, home) => (p === '~' ? home : p.startsWith('~/') ? path.join(home, p.slice(2)) : p);
const hasGlob = (s) => /[*?[]/.test(s);
const base = (p) => path.basename(String(p || ''));

function numFlag(args, def) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    let m;
    if ((m = /^-(\d+)$/.exec(a))) return Number(m[1]);
    if ((a === '-n' || a === '--lines') && /^[+-]?\d+$/.test(args[i + 1] || '')) return Math.abs(Number(args[i + 1]));
    if ((m = /^-n([+-]?\d+)$/.exec(a)) || (m = /^--lines=([+-]?\d+)$/.exec(a))) return Math.abs(Number(m[1]));
  }
  return def;
}

/** Split words into flags and positionals, honouring the program's value flags and `--`. */
function splitArgs(prog, words) {
  const vf = new Set(VALUE_FLAGS[prog] || []);
  const flags = []; const pos = []; const values = {};
  let dd = false;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (dd) { pos.push(w); continue; }
    if (w.v === '--' && !w.quoted) { dd = true; continue; }
    if (!w.quoted && w.v.startsWith('-') && w.v.length > 1) {
      flags.push(w.v);
      const eq = w.v.indexOf('=');
      if (eq > 0) values[w.v.slice(0, eq)] = w.v.slice(eq + 1);
      else if (vf.has(w.v) && i + 1 < words.length) { values[w.v] = words[i + 1].v; i++; }
      continue;
    }
    pos.push(w);
  }
  return { flags, pos, values };
}

const shortHas = (flags, ch) => flags.some((f) => /^-[A-Za-z]+$/.test(f) && f.includes(ch));

/** One simple command (already stripped of env prefix/wrappers) → a step. */
function classify(prog, words, ctx) {
  const { flags, pos, values } = splitArgs(prog, words);
  const P = pos.map((w) => w.v);
  const file = (p) => ({ path: path.resolve(ctx.cwd, expandHome(p, ctx.home)), given: p, glob: hasGlob(p) || undefined });
  const step = { op: 'run', prog, flags };
  const piped = ctx.piped;

  if (prog === 'cd' || prog === 'pushd') {
    const target = P[0] === undefined ? ctx.home : P[0] === '-' ? ctx.cwd : path.resolve(ctx.cwd, expandHome(P[0], ctx.home));
    return { ...step, op: 'cd', from: ctx.cwd, dir: target, label: `go to ${P[0] ?? '~'}` };
  }
  if (prog === 'head' || prog === 'tail') {
    const count = numFlag(words.map((w) => w.v), 10);
    const files = pos.filter((w) => !/^[+-]?\d+$/.test(w.v) || w.quoted).map((w) => file(w.v));
    const follow = flags.includes('-f') || flags.includes('-F');
    if (!files.length) return { ...step, op: 'slice', side: prog, count, label: `keep the ${prog === 'head' ? 'first' : 'last'} ${count} lines` };
    return { ...step, op: 'read', files, slice: { side: prog, count }, follow, label: `read the ${prog === 'head' ? 'first' : 'last'} ${count} lines of ${files.map((f) => base(f.given)).join(', ')}` };
  }
  if (READERS.has(prog)) {
    const files = P.map(file);
    if (prog === 'diff' || prog === 'cmp') return { ...step, op: 'read', files, compare: true, label: `compare ${P.map(base).join(' with ')}` };
    return { ...step, op: files.length ? 'read' : 'transform', files, label: files.length ? `read ${files.map((f) => base(f.given)).join(', ')}` : `${prog} the stream` };
  }
  if (prog === 'sed') {
    const inPlace = flags.some((f) => /^-i/.test(f) || f === '--in-place');
    const hasE = 'values' in { values } && (values['-e'] !== undefined || values['-f'] !== undefined);
    const script = hasE ? values['-e'] : P[0];
    const files = (hasE ? P : P.slice(1)).map(file);
    let slice;
    const m = /^(\d+)(?:,(\d+|\$))?p$/.exec(script || '');
    if (m && flags.includes('-n')) slice = { side: 'range', from: Number(m[1]), to: m[2] === '$' ? null : Number(m[2] || m[1]) };
    if (inPlace) return { ...step, op: 'edit', files, script, label: `rewrite ${files.map((f) => base(f.given)).join(', ')} with ${script}` };
    if (files.length) return { ...step, op: 'read', files, slice, script, label: slice ? `read lines ${slice.from}–${slice.to ?? 'end'} of ${files.map((f) => base(f.given)).join(', ')}` : `read ${files.map((f) => base(f.given)).join(', ')} through sed` };
    return { ...step, op: slice ? 'slice' : 'transform', side: 'range', ...(slice || {}), script, label: slice ? `keep lines ${slice.from}–${slice.to ?? 'end'}` : `rewrite each line (${script})` };
  }
  if (prog === 'wc') {
    const unit = shortHas(flags, 'l') ? 'lines' : shortHas(flags, 'w') ? 'words' : shortHas(flags, 'c') || shortHas(flags, 'm') ? 'bytes' : 'lines, words, bytes';
    const files = P.map(file);
    return { ...step, op: 'count', unit, files, label: files.length ? `count ${unit} in ${files.length} file${files.length > 1 ? 's' : ''}` : `count ${unit} of what came through` };
  }
  if (SEARCHERS.has(prog)) {
    let pattern = values['-e']; let rest = P;
    if (pattern === undefined) { pattern = P[0]; rest = P.slice(1); }
    const recursive = prog === 'rg' || prog === 'ag' || prog === 'ack' || shortHas(flags, 'r') || shortHas(flags, 'R') || flags.includes('--recursive');
    const files = rest.map(file);
    const opts = { ignoreCase: shortHas(flags, 'i'), namesOnly: shortHas(flags, 'l') || flags.includes('--files-with-matches'), invert: shortHas(flags, 'v'), countOnly: shortHas(flags, 'c'), quiet: shortHas(flags, 'q'), include: values['--include'] || values['-g'] || values['--glob'] };
    if (prog === 'rg' && flags.includes('--files')) return { ...step, op: 'find', dirs: (pattern !== undefined ? [pattern, ...rest] : rest).map(file).concat(P.length ? [] : [file('.')]), pattern: opts.include || '*', label: `list every file${opts.include ? ` matching ${opts.include}` : ''}` };
    if (!files.length && piped) return { ...step, op: 'filter', pattern, ...opts, label: `keep lines ${opts.invert ? 'without' : 'with'} “${pattern}”` };
    if (!files.length && !ctx.fromPipe) files.push(file('.'));
    return { ...step, op: 'search', pattern, files, recursive, ...opts, label: !files.length ? `search for “${pattern}”` : `search for “${pattern}” in ${files.map((f) => base(f.given) || f.given).slice(0, 3).join(', ')}${files.length > 3 ? ` +${files.length - 3}` : ''}` };
  }
  if (prog === 'ls' || prog === 'tree' || prog === 'eza' || prog === 'exa' || prog === 'dir') {
    const files = (P.length ? P : ['.']).map(file);
    return { ...step, op: 'list', files, long: shortHas(flags, 'l'), all: shortHas(flags, 'a'), tree: prog === 'tree', label: `list ${files.map((f) => f.given).join(', ')}` };
  }
  if (prog === 'find' || prog === 'fd') {
    const V = words.map((w) => w.v);
    let dirs; let pattern; let type;
    if (prog === 'find') {
      const firstExpr = V.findIndex((a) => /^[-(!]/.test(a));
      dirs = (firstExpr < 0 ? V : V.slice(0, firstExpr));
      const ni = V.findIndex((a) => a === '-name' || a === '-iname' || a === '-path' || a === '-regex');
      pattern = ni >= 0 ? V[ni + 1] : undefined;
      const ti = V.indexOf('-type'); type = ti >= 0 ? V[ti + 1] : undefined;
      const acts = V.filter((a) => a === '-delete' || a === '-exec');
      if (acts.length) step.action = acts[0].slice(1);
    } else { pattern = P[0]; dirs = P.slice(1); }
    if (!dirs.length) dirs = ['.'];
    return { ...step, op: 'find', dirs: dirs.map(file), pattern, type, label: `walk ${dirs.join(', ')}${pattern ? ` for ${pattern}` : ''}` };
  }
  if (prog === 'rm' || prog === 'rmdir' || prog === 'unlink' || prog === 'trash') return { ...step, op: 'delete', files: P.map(file), recursive: shortHas(flags, 'r') || shortHas(flags, 'R'), label: `delete ${P.map(base).join(', ')}` };
  if (prog === 'mv') return { ...step, op: 'move', files: P.slice(0, -1).map(file), to: P.length > 1 ? file(P[P.length - 1]) : undefined, label: `move ${P.slice(0, -1).map(base).join(', ')} → ${P[P.length - 1]}` };
  if (prog === 'cp' || prog === 'ln' || prog === 'install') return { ...step, op: 'copy', link: prog === 'ln' || undefined, files: P.slice(0, -1).map(file), to: P.length > 1 ? file(P[P.length - 1]) : undefined, label: `${prog === 'ln' ? 'link' : 'copy'} ${P.slice(0, -1).map(base).join(', ')} → ${P[P.length - 1]}` };
  if (prog === 'mkdir') return { ...step, op: 'mkdir', files: P.map(file), label: `create folder ${P.join(', ')}` };
  if (prog === 'touch') return { ...step, op: 'write', files: P.map(file), label: `create ${P.map(base).join(', ')}` };
  if (prog === 'chmod' || prog === 'chown') return { ...step, op: 'perm', mode: P[0], files: P.slice(1).map(file), label: `${prog} ${P[0]} ${P.slice(1).map(base).join(', ')}` };
  if (prog === 'echo' || prog === 'printf') return { ...step, op: 'print', text: P.join(' ').slice(0, 400), label: `print “${P.join(' ').slice(0, 60)}”` };
  if (prog === 'sleep') return { ...step, op: 'wait', seconds: Number(P[0]) || 0, label: `wait ${P[0]} s` };
  if (prog === 'git') {
    const sub = P[0] || 'status';
    const gitDir = values['-C'];
    const rest = P.slice(1);
        return { ...step, op: 'git', sub, args: rest.slice(0, 8), message: (values['-m'] ?? values['--message'])?.split('\n')[0].slice(0, 120), dir: gitDir ? path.resolve(ctx.cwd, expandHome(gitDir, ctx.home)) : ctx.cwd, files: ['add', 'rm', 'checkout', 'restore', 'diff', 'show', 'blame'].includes(sub) ? rest.filter((a) => a.includes('.') || a.includes('/')).slice(0, 12).map(file) : [], label: `git ${sub}${rest.length ? ` ${rest.slice(0, 3).join(' ')}` : ''}` };
  }
  if (NET.has(prog)) {
    const all = words.map((w) => w.v);
    const url = all.find((a) => /^https?:\/\//.test(a));
    let host = url ? (() => { try { return new URL(url).host; } catch { return url; } })() : undefined;
    let remote;
    if (prog === 'ssh') { host = P[0]; remote = P.slice(1).join(' ') || undefined; }
    if (prog === 'scp' || prog === 'rsync') host = P.map((a) => /^([^/:]+):/.exec(a)?.[1]).find(Boolean);
    if (prog === 'gh') host = 'github.com';
    return { ...step, op: 'net', host, url, method: values['-X'] || values['--request'] || (prog === 'curl' && (values['-d'] || values['--data']) ? 'POST' : undefined), remote, sub: prog === 'gh' ? P.slice(0, 2).join(' ') : undefined, label: `${prog} ${host || P[0] || ''}${remote ? `: ${remote.slice(0, 50)}` : ''}`.trim() };
  }
  if (PROCESS_TOOLS.has(prog)) return { ...step, op: 'system', args: P.slice(0, 6), label: `${prog} ${P.slice(0, 3).join(' ')}`.trim() };
  if (prog === 'which' || prog === 'type' || prog === 'whereis' || prog === 'hash') return { ...step, op: 'system', args: P, label: `where is ${P.join(', ')}` };
  if (piped && TRANSFORMS.has(prog) && !['node', 'python', 'python3', 'perl', 'ruby'].includes(prog)) {
    const what = { sort: 'sort the lines', uniq: flags.includes('-c') ? 'count repeated lines' : 'drop repeated lines', cut: 'keep some columns', tr: 'swap characters', awk: 'pick fields with awk', jq: `query JSON ${P[0] ? `(${P[0].slice(0, 40)})` : ''}`, column: 'align into columns', tee: `also save to ${P.map(base).join(', ')}`, base64: 'base64' }[prog] || prog;
    if (prog === 'xargs') {
      // `… | xargs grep -l foo`: the inner program runs on the names that came through.
      const inner = words.slice(words.findIndex((w) => !w.v.startsWith('-') || w.quoted));
      const vfx = new Set(VALUE_FLAGS.xargs);
      let k = 0; while (k < words.length && words[k].v.startsWith('-')) k += vfx.has(words[k].v) ? 2 : 1;
      const innerWords = words.slice(k);
      if (innerWords.length) {
        const s = classify(base(innerWords[0].v), innerWords.slice(1), { ...ctx, piped: false, fromPipe: true });
        return { ...s, fromPipe: true, prog: `xargs ${s.prog}`, label: `${s.label}, on each name that came through` };
      }
      void inner;
    }
    const out = prog === 'tee' ? P.map(file) : undefined;
    return { ...step, op: 'transform', how: prog, script: P[0]?.slice(0, 120), writes: out, label: what };
  }
  if (RUNNERS.has(prog) || prog.endsWith('.sh') || prog.endsWith('.py') || prog.endsWith('.js') || prog.endsWith('.ts') || prog.endsWith('.mjs') || prog.includes('/')) {
    const all = words.map((w) => w.v);
    const joined = [prog, ...all].join(' ');
    let kind = 'run';
    if (/\b(test|vitest|jest|pytest|--test|spec)\b/.test(joined) && !/\b(install|add)\b/.test(joined)) kind = 'test';
    else if (/^(npm|pnpm|yarn|pip3?|uv|brew|apt(-get)?|cargo|go)$/.test(prog) && /\b(install|add|ci|i|get|update|upgrade)\b/.test(P[0] || '')) kind = 'install';
    else if (/\b(build|tsc|compile|esbuild|bundle|xcodebuild)\b/.test(joined) || prog === 'make') kind = 'build';
    else if (/\b(deploy|publish|lp-deploy)\b/.test(joined)) kind = 'deploy';
    const inline = values['-e'] ?? values['-c'] ?? values['-p'];
    const script = P.find((a) => /\.(m?[jt]sx?|py|sh|rb|pl|go|rs)$/.test(a)) || (prog.includes('/') || /\.\w+$/.test(prog) ? prog : undefined);
    return { ...step, op: kind, script: script ? file(script) : undefined, inline: inline?.slice(0, 600), args: P.slice(0, 8), label: `${kind === 'run' ? 'run' : kind} ${[prog, ...P.slice(0, 3)].join(' ').slice(0, 70)}` };
  }
  return { ...step, args: P.slice(0, 8), label: [prog, ...P.slice(0, 4)].join(' ').slice(0, 70) };
}

/**
 * The steps of one command line.
 * @returns {{ steps: object[], cwd: string }}  cwd is where the shell ends up.
 */
export function parseCommand(src, { cwd = process.cwd(), home = os.homedir() } = {}) {
  const text = String(src || '');
  const toks = tokenize(text);
  const steps = [];
  let cur = []; let join = 'start'; let segStart = 0;
  let live = cwd; // directory the next step runs in
  let depth = 0; const saved = [];
  const flush = (endIdx) => {
    if (!cur.length) return;
    const words = cur.filter((t) => t.t === 'word');
    const redirs = [];
    // Pair each redirect with its target word.
    const plain = [];
    for (let i = 0; i < cur.length; i++) {
      const t = cur[i];
      if (t.t === 'redir') {
        if (t.v.startsWith('<<') && t.v !== '<<<') { redirs.push({ kind: 'heredoc', tag: t.tag, body: t.body || '' }); continue; }
        const target = cur[i + 1]?.t === 'word' ? cur[++i].v : '';
        if (t.v === '>&' || t.v === '<&' || /^&?\d+$/.test(target) || target.startsWith('&')) continue; // 2>&1
        if (t.v === '<<<') redirs.push({ kind: 'herestring', body: target });
        else if (t.v === '<') redirs.push({ kind: 'in', target });
        else redirs.push({ kind: t.v.includes('>>') ? 'append' : 'out', target, fd: t.fd });
        continue;
      }
      plain.push(t);
    }
    void words;
    let w = plain.filter((t) => t.t === 'word');
    const env = {};
    while (w.length && !w[0].quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0].v)) { const e = w.shift().v; env[e.slice(0, e.indexOf('='))] = e.slice(e.indexOf('=') + 1); }
    const wrappers = [];
    for (;;) {
      if (!w.length) break;
      const p = w[0].v;
      if (KEYWORDS.has(p) && !w[0].quoted) { w.shift(); continue; }
      if (WRAPPERS.has(p)) {
        wrappers.push(p); w.shift();
        while (w.length && w[0].v.startsWith('-')) w.shift();
        if (p === 'env') while (w.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0].v)) w.shift();
        continue;
      }
      if (p === 'timeout' || p === 'gtimeout') {
        wrappers.push(p); w.shift();
        while (w.length && w[0].v.startsWith('-')) { const f = w.shift().v; if (VALUE_FLAGS.timeout.includes(f)) w.shift(); }
        w.shift(); // the duration
        continue;
      }
      break;
    }
    const raw = text.slice(segStart, endIdx).trim();
    let step;
    if (!w.length) {
      step = Object.keys(env).length ? { op: 'setenv', prog: 'env', vars: Object.keys(env), label: `set ${Object.keys(env).join(', ')}` } : null;
    } else {
      const first = w[0].v;
      if (['for', 'while', 'until', 'if', 'case', 'function', 'select'].includes(first) && !w[0].quoted) {
        const items = first === 'for' ? w.slice(3).map((t) => t.v) : [];
        step = { op: 'loop', prog: first, variable: first === 'for' ? w[1]?.v : undefined, items: items.slice(0, 40), label: first === 'for' ? `for each of ${items.length} item${items.length === 1 ? '' : 's'}` : `${first} …` };
      } else if (/^(export|local|declare|typeset|readonly|set|unset|shopt|setopt|alias|trap|ulimit|umask|true|false|:|wait|exit|return|break|continue|read|test|\[|\[\[)$/.test(first) && !w[0].quoted) {
        step = { op: 'shell', prog: first, args: w.slice(1, 6).map((t) => t.v), label: w.slice(0, 5).map((t) => t.v).join(' ').slice(0, 70) };
      } else {
        step = classify(base(first) === first ? first : (first.includes('/') ? first : first), w.slice(1), { cwd: live, home, piped: join === '|' });
        if (first.includes('/') && step.op === 'run' && !step.script) step.script = { path: path.resolve(live, expandHome(first, home)), given: first };
      }
    }
    if (step) {
      step.join = join; step.raw = raw; step.span = [segStart, endIdx]; step.cwd = live;
      if (wrappers.length) step.wrappers = wrappers;
      if (Object.keys(env).length && step.op !== 'setenv') step.env = Object.keys(env);
      for (const r of redirs) {
        if ((r.kind === 'out' || r.kind === 'append') && r.target) {
          if (r.target === '/dev/null') { step.quiet = true; continue; }
          if (r.fd === '2') { (step.errTo = r.target); continue; }
          step.writes = [...(step.writes || []), { path: path.resolve(live, expandHome(r.target, home)), given: r.target, append: r.kind === 'append' || undefined }];
        } else if (r.kind === 'in' && r.target) {
          step.reads = [...(step.reads || []), { path: path.resolve(live, expandHome(r.target, home)), given: r.target }];
        } else if (r.kind === 'heredoc' || r.kind === 'herestring') {
          step.stdin = { lines: r.body.split('\n').length, preview: r.body.split('\n').slice(0, 14).map((l) => l.slice(0, 160)) };
        }
      }
      if (step.writes?.length && step.op === 'print') { step.op = 'write'; step.files = step.writes; step.label = `write “${(step.text || '').slice(0, 40)}” to ${step.writes.map((f) => base(f.given)).join(', ')}`; }
      if (step.op === 'cd' && depth === 0 && join !== '|') live = step.dir;
      else if (step.op === 'cd') live = step.dir; // inside ( … ): restored at the closing paren
      steps.push(step);
    }
    cur = [];
  };
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.t === 'op') {
      flush(t.start);
      // `&` (background) and `;;` read as plain separators.
      join = t.v === '&' || t.v === ';;' ? ';' : t.v;
      segStart = t.end;
      continue;
    }
    if (t.t === 'paren') {
      if (t.v === '(') { if (!cur.length) { saved.push(live); depth++; segStart = t.end; continue; } }
      else { flush(t.start); if (depth) { depth--; live = saved.pop(); } segStart = t.end; continue; }
    }
    cur.push(t);
  }
  flush(text.length);
  return { steps, cwd: live };
}

/** A short human sentence for a whole line, for titles and the feed. */
export function summarize(steps) {
  if (!steps.length) return 'nothing to run';
  const s = steps.slice(0, 3).map((x) => x.label).join(' → ');
  return steps.length > 3 ? `${s} → +${steps.length - 3} more` : s;
}
