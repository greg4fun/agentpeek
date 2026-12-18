// Pure: one line of an agent's own session log → raw events.
//
// Every agent CLI already writes what it does to a file as it goes (Claude Code: one JSONL per
// session under ~/.claude/projects, Codex: rollout files under ~/.codex/sessions, lph:
// ~/.lph/sessions/<id>/events.jsonl). Reading those needs no hook, no wrapper and no change to
// the agent, and it works for sessions that were started before the visualiser.
//
// Raw events: { type: 'session'|'prompt'|'think'|'say'|'tool'|'result'|'turn-end', … }.
// `tool` carries the agent's tool name and arguments untouched; lib/steps.mjs turns it into steps.

const clip = (s, n) => { s = String(s ?? ''); return s.length > n ? `${s.slice(0, n)}…` : s; };
const textOf = (content) => (typeof content === 'string' ? content : Array.isArray(content) ? content.map((b) => (typeof b === 'string' ? b : b?.text ?? b?.content ?? '')).filter((x) => typeof x === 'string').join('\n') : '');
const isNoise = (t) => !t.trim() || /^\s*<(system-reminder|local-command|command-name|command-message|task-notification|user-prompt-submit-hook|environment_context|permissions|collaboration_mode|turn_aborted|user_instructions|INSTRUCTIONS)/i.test(t);

/** Claude Code transcript line. */
export function claudeEvents(o) {
  if (!o || o.isSidechain) return [];
  const out = [];
  const meta = { cwd: o.cwd, at: o.timestamp };
  if (o.type === 'user' && o.message) {
    const c = o.message.content;
    if (typeof c === 'string') { if (!o.isMeta && !isNoise(c)) out.push({ type: 'prompt', text: clip(c, 1200), ...meta }); return out; }
    for (const b of c || []) {
      if (b.type === 'text' && !o.isMeta && !isNoise(b.text || '')) out.push({ type: 'prompt', text: clip(b.text, 1200), ...meta });
      if (b.type === 'tool_result') {
        const r = o.toolUseResult;
        let output = r && typeof r === 'object' && typeof r.stdout === 'string' ? [r.stdout, r.stderr].filter(Boolean).join('\n') : textOf(b.content);
        if (!output && typeof r === 'string') output = r;
        out.push({ type: 'result', id: b.tool_use_id, ok: !b.is_error, output: clip(output, 60_000), interrupted: r?.interrupted || undefined, ...meta });
      }
    }
    return out;
  }
  if (o.type === 'assistant' && o.message) {
    for (const b of o.message.content || []) {
      if (b.type === 'thinking') out.push({ type: 'think', text: clip(b.thinking || '', 1500), ms: o.thinkingDurationMs, ...meta });
      else if (b.type === 'text' && b.text?.trim()) out.push({ type: 'say', text: clip(b.text, 1500), ...meta });
      else if (b.type === 'tool_use') out.push({ type: 'tool', id: b.id, tool: b.name, input: b.input || {}, ...meta });
    }
    if (o.message.stop_reason === 'end_turn') out.push({ type: 'turn-end', ...meta });
    if (o.message.model && out.length) out[0].model = o.message.model;
    return out;
  }
  if (o.type === 'system' && (o.subtype === 'turn_duration' || o.subtype === 'stop_hook_summary')) return [{ type: 'turn-end', ...meta }];
  return out;
}

/** Shell lines inside Codex's scripted `exec` tool: tools.exec_command({cmd:"…"}). */
export function codexExecCommands(js) {
  const cmds = [];
  const re = /exec_command\(\s*\{[^}]*?\bcmd\s*:\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)/g;
  for (const m of String(js || '').matchAll(re)) {
    const lit = m[1];
    try { cmds.push(lit[0] === '"' ? JSON.parse(lit) : lit.slice(1, -1).replace(/\\(['`\\])/g, '$1').replace(/\\n/g, '\n')); } catch { cmds.push(lit.slice(1, -1)); }
  }
  return cmds;
}

/** Codex rollout line. */
export function codexEvents(o) {
  if (!o) return [];
  const p = o.payload || {};
  const meta = { at: o.timestamp };
  if (o.type === 'session_meta') return [{ type: 'session', cwd: p.cwd, ...meta }];
  if (o.type === 'turn_context') return [{ type: 'session', cwd: p.cwd, model: p.model, ...meta }];
  if (o.type === 'event_msg') {
    if (p.type === 'user_message' && !isNoise(p.message || '')) return [{ type: 'prompt', text: clip(p.message, 1200), ...meta }];
    if (p.type === 'task_complete' || p.type === 'turn_aborted') return [{ type: 'turn-end', ...meta }];
    return [];
  }
  if (o.type !== 'response_item') return [];
  switch (p.type) {
    case 'reasoning': return [{ type: 'think', text: clip((p.summary || []).map((s) => s.text || '').join('\n'), 1500), ...meta }];
    case 'message': {
      if (p.role !== 'assistant') return [];
      const t = textOf(p.content);
      return t.trim() ? [{ type: 'say', text: clip(t, 1500), ...meta }] : [];
    }
    case 'function_call': {
      let args = {}; try { args = JSON.parse(p.arguments || '{}'); } catch { args = { value: p.arguments }; }
      return [{ type: 'tool', id: p.call_id, tool: p.name === 'shell' || p.name === 'container.exec' ? 'shell' : p.name, input: args, ...meta }];
    }
    case 'local_shell_call': return [{ type: 'tool', id: p.call_id, tool: 'shell', input: { command: p.action?.command, workdir: p.action?.working_directory }, ...meta }];
    case 'custom_tool_call': {
      if (p.name === 'apply_patch') return [{ type: 'tool', id: p.call_id, tool: 'apply_patch', input: { patch: p.input }, ...meta }];
      const cmds = p.name === 'exec' ? codexExecCommands(p.input) : [];
      if (cmds.length) return cmds.map((cmd, i) => ({ type: 'tool', id: i === cmds.length - 1 ? p.call_id : `${p.call_id}#${i}`, group: p.call_id, tool: 'shell', input: { command: cmd }, ...meta }));
      return [{ type: 'tool', id: p.call_id, tool: p.name || 'tool', input: { script: clip(p.input, 600) }, ...meta }];
    }
    case 'function_call_output': case 'custom_tool_call_output': case 'local_shell_call_output': {
      let output = p.output; let ok = true;
      if (Array.isArray(output)) output = textOf(output);
      if (typeof output === 'string' && output.startsWith('{')) { try { const j = JSON.parse(output); if (typeof j.output === 'string') { output = j.output; if (j.metadata?.exit_code) ok = false; } } catch { /* plain text */ } }
      output = String(output ?? '').replace(/^Script completed\nWall time [^\n]*\nOutput:\n/, '');
      if (/^(Script failed|Process exited with code [1-9])/m.test(String(output).slice(0, 200))) ok = false;
      return [{ type: 'result', id: p.call_id, group: p.call_id, ok, output: clip(output, 60_000), ...meta }];
    }
    default: return [];
  }
}

/** lph writes `what` as "<tool> <argument>"; give the argument back under the key the tool uses. */
function lphInput(name, what) {
  const rest = String(what || '').startsWith(`${name} `) ? String(what).slice(name.length + 1) : String(what || '');
  if (name === 'bash') return { command: rest };
  if (['read', 'write', 'edit', 'ls', 'list'].includes(name)) return { path: rest.split(/\s+\(/)[0] };
  if (name === 'grep' || name === 'search') { const m = /^(.*?)(?:\s+in\s+(\S+))?$/.exec(rest); return { pattern: m?.[1] ?? rest, path: m?.[2] }; }
  if (name === 'glob' || name === 'find') return { pattern: rest };
  return { value: rest };
}

/** lph session event. `st` is per-session memory (a counter for ids). */
export function lphEvents(o, st = {}) {
  if (!o) return [];
  const meta = { at: o.ts };
  st.n = st.n || 0;
  switch (o.type) {
    case 'start': return [{ type: 'session', cwd: o.root, model: o.model, ...meta }, ...(o.task ? [{ type: 'prompt', text: clip(o.task, 1200), ...meta }] : [])];
    case 'turn': return o.said?.trim() ? [{ type: 'say', text: clip(o.said, 1500), ...meta }] : [{ type: 'think', text: '', ...meta }];
    case 'tool': {
      const id = `lph-${o.session || ''}-${++st.n}`;
      return [{ type: 'tool', id, tool: o.name, input: lphInput(o.name, o.what), ...meta }, { type: 'result', id, ok: !o.isError, output: clip(o.result, 60_000), ...meta }];
    }
    case 'gate': return (o.results || []).flatMap((g) => { const id = `lph-${o.session || ''}-${++st.n}`; return [{ type: 'tool', id, tool: 'bash', input: { command: g.command, description: `check: ${g.name}` }, ...meta }, { type: 'result', id, ok: !!g.ok, output: g.ok ? 'check passed' : `check failed (exit ${g.code})`, ...meta }]; });
    case 'finish': return [{ type: 'turn-end', ok: o.ok, ...meta }];
    default: return [];
  }
}

/** A lifecycle hook payload (Claude Code's shape, which lph and Codex follow) → raw events. */
export function hookEvents(ev) {
  if (!ev || typeof ev !== 'object') return [];
  const meta = { cwd: ev.cwd, session: ev.session_id };
  const id = ev.tool_use_id || ev.tool_call_id || ev.call_id;
  const out = (r) => (typeof r === 'string' ? r : r && typeof r === 'object' ? (typeof r.stdout === 'string' ? [r.stdout, r.stderr].filter(Boolean).join('\n') : textOf(r.content) || r.output || r.result || JSON.stringify(r).slice(0, 4000)) : '');
  switch (ev.hook_event_name) {
    case 'SessionStart': return [{ type: 'session', ...meta }];
    case 'UserPromptSubmit': return ev.prompt ? [{ type: 'prompt', text: clip(ev.prompt, 1200), ...meta }] : [];
    case 'PreToolUse': return [{ type: 'tool', id, tool: ev.tool_name, input: ev.tool_input || {}, ...meta }];
    case 'PostToolUse': return [{ type: 'result', id, tool: ev.tool_name, input: ev.tool_input || {}, ok: !ev.is_error, output: clip(out(ev.tool_response), 60_000), ...meta }];
    case 'PostToolUseFailure': return [{ type: 'result', id, tool: ev.tool_name, input: ev.tool_input || {}, ok: false, output: clip(out(ev.tool_response) || ev.error || '', 60_000), ...meta }];
    case 'ModelRequest': return [{ type: 'think', text: '', ...meta }];
    case 'Stop': case 'TurnStop': case 'TurnFailure': case 'SessionEnd': return [{ type: 'turn-end', ...meta }];
    default: return [];
  }
}
