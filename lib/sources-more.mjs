// Pure: session records of Kimi Code, Qwen Code, Gemini CLI, Pi and OpenCode → raw events.
// Same contract as lib/sources.mjs. Each shape below was read off real session files; a record
// that does not match yields nothing rather than a guess.

const clip = (s, n) => { s = String(s ?? ''); return s.length > n ? `${s.slice(0, n)}…` : s; };
const texts = (parts, key = 'text') => (Array.isArray(parts) ? parts.map((p) => (typeof p === 'string' ? p : p?.[key] ?? '')).filter(Boolean).join('\n') : typeof parts === 'string' ? parts : '');
const noise = (t) => !String(t).trim() || /^\s*<(system-reminder|environment_context|user_instructions)/i.test(t);
const iso = (ms) => (ms ? new Date(Number(ms)).toISOString() : undefined);

/** Kimi Code: ~/.kimi-code/sessions/<workdir>/<session>/agents/main/wire.jsonl */
export function kimiEvents(o) {
  if (!o) return [];
  const meta = { at: iso(o.time) };
  switch (o.type) {
    case 'profile.bind': case 'config.update': { const cwd = o.environmentDisclosure?.cwd; return cwd ? [{ type: 'session', cwd, model: o.modelAlias, ...meta }] : []; }
    case 'turn.prompt': { const t = texts(o.input); return o.origin?.kind === 'user' && !noise(t) ? [{ type: 'prompt', text: clip(t, 1200), ...meta }] : []; }
    case 'turn.ended': case 'turn.cancel': return [{ type: 'turn-end', ...meta }];
    case 'context.append_loop_event': {
      const e = o.event || {};
      if (e.type === 'content.part') { const p = e.part || {}; if (p.type === 'think' && p.think) return [{ type: 'think', text: clip(p.think, 1500), ...meta }]; if (p.type === 'text' && p.text?.trim()) return [{ type: 'say', text: clip(p.text, 1500), ...meta }]; return []; }
      if (e.type === 'tool.call') return [{ type: 'tool', id: e.toolCallId, tool: e.name, input: e.args || {}, ...meta }];
      if (e.type === 'tool.result') { const r = e.result || {}; return [{ type: 'result', id: e.toolCallId, ok: !r.isError, output: clip(typeof r.output === 'string' ? r.output : texts(r.output) || JSON.stringify(r.output ?? ''), 60_000), ...meta }]; }
      return [];
    }
    default: return [];
  }
}

/** Qwen Code: ~/.qwen/projects/<project>/chats/<session>.jsonl (Gemini-style parts). */
export function qwenEvents(o) {
  if (!o || !o.message && o.type !== 'tool_result') return [];
  const meta = { cwd: o.cwd, at: o.timestamp };
  const parts = o.message?.parts || [];
  if (o.type === 'user') { const t = texts(parts); return o.provenance !== 'system' && !noise(t) ? [{ type: 'prompt', text: clip(t, 1200), ...meta }] : []; }
  if (o.type === 'assistant') {
    const out = [];
    for (const p of parts) {
      if (p.functionCall) out.push({ type: 'tool', id: p.functionCall.id || `${o.uuid}-${out.length}`, tool: p.functionCall.name, input: p.functionCall.args || {}, ...meta });
      else if (p.text?.trim()) out.push({ type: p.thought ? 'think' : 'say', text: clip(p.text, 1500), ...meta });
    }
    if (out.length && o.model) out[0].model = o.model;
    if (out.length && !parts.some((p) => p.functionCall) && out.some((e) => e.type === 'say')) out.push({ type: 'turn-end', ...meta });
    return out;
  }
  if (o.type === 'tool_result') {
    const r = o.toolCallResult || {}; const fr = parts.find((p) => p.functionResponse)?.functionResponse;
    const resp = fr?.response || {};
    const output = typeof resp.output === 'string' ? resp.output : typeof resp.error === 'string' ? resp.error : typeof r.resultDisplay === 'string' ? r.resultDisplay : JSON.stringify(resp).slice(0, 4000);
    return [{ type: 'result', id: r.callId || fr?.id, ok: r.status ? r.status === 'success' : !resp.error, output: clip(output, 60_000), ...meta }];
  }
  return [];
}

/**
 * Gemini CLI: ~/.gemini/tmp/<project>/chats/session-*.jsonl (one record per line, the same
 * message written again as it grows) or the older session-*.json ({ messages: [...] }).
 * `st` remembers what was already reported for each message id.
 */
export function geminiEvents(o, st = {}) {
  if (!o || !o.id || !o.type) return [];
  st.seen ||= new Map();
  const m = st.seen.get(o.id) || { thoughts: 0, said: false, tools: new Set(), results: new Set(), prompted: false };
  st.seen.set(o.id, m);
  if (st.seen.size > 600) st.seen.delete(st.seen.keys().next().value);
  const meta = { at: o.timestamp };
  const out = [];
  if (o.type === 'user') { const t = texts(o.content); if (!m.prompted && !noise(t)) { m.prompted = true; out.push({ type: 'prompt', text: clip(t, 1200), ...meta }); } return out; }
  if (o.type !== 'gemini') return out;
  const th = o.thoughts || [];
  for (const t of th.slice(m.thoughts)) out.push({ type: 'think', text: clip([t.subject, t.description].filter(Boolean).join(': '), 1500), ...meta });
  m.thoughts = th.length;
  const calls = o.toolCalls || [];
  for (const c of calls) {
    if (!c.id) continue;
    if (!m.tools.has(c.id)) { m.tools.add(c.id); out.push({ type: 'tool', id: c.id, tool: c.name, input: c.args || {}, ...meta }); }
    if (c.status && !['executing', 'validating', 'scheduled', 'awaiting_approval', 'pending'].includes(c.status) && !m.results.has(c.id)) {
      m.results.add(c.id);
      const resp = (Array.isArray(c.result) ? c.result : []).map((r) => r?.functionResponse?.response).find(Boolean) || {};
      const output = typeof resp.output === 'string' ? resp.output : typeof resp.error === 'string' ? resp.error : typeof c.resultDisplay === 'string' ? c.resultDisplay : '';
      out.push({ type: 'result', id: c.id, ok: c.status === 'success', output: clip(output, 60_000), ...meta });
    }
  }
  const said = texts(o.content);
  if (said.trim() && !m.said) { m.said = true; out.push({ type: 'say', text: clip(said, 1500), ...meta }); if (!calls.length) out.push({ type: 'turn-end', ...meta }); }
  if (out.length && o.model) out[0].model = o.model;
  return out;
}

/** Pi: ~/.pi/agent/sessions/<project>/<time>_<id>.jsonl */
export function piEvents(o) {
  if (!o) return [];
  const meta = { at: o.timestamp };
  if (o.type === 'session') return [{ type: 'session', cwd: o.cwd, ...meta }];
  if (o.type === 'model_change') return [{ type: 'session', model: o.modelId, ...meta }];
  if (o.type !== 'message' || !o.message) return [];
  const m = o.message;
  if (m.role === 'user') { const t = texts(m.content); return noise(t) ? [] : [{ type: 'prompt', text: clip(t, 1200), ...meta }]; }
  if (m.role === 'toolResult') return [{ type: 'result', id: m.toolCallId, ok: !m.isError, output: clip(texts(m.content), 60_000), ...meta }];
  if (m.role !== 'assistant') return [];
  const out = [];
  for (const b of Array.isArray(m.content) ? m.content : []) {
    if (b.type === 'thinking' && b.thinking) out.push({ type: 'think', text: clip(b.thinking, 1500), ...meta });
    else if (b.type === 'text' && b.text?.trim()) out.push({ type: 'say', text: clip(b.text, 1500), ...meta });
    else if (b.type === 'toolCall') out.push({ type: 'tool', id: b.id, tool: b.name, input: b.arguments || {}, ...meta });
  }
  if (m.stopReason && m.stopReason !== 'toolUse') out.push({ type: 'turn-end', ...meta });
  return out;
}

/**
 * OpenCode keeps sessions in SQLite (opencode.db: session, message, part). One `part` row, read
 * again each time it changes → events. `st` remembers what each part already reported.
 * @param row { id, role, data (parsed part JSON), time_updated }
 */
export function opencodeEvents(row, st = {}) {
  st.parts ||= new Map();
  const d = row?.data; if (!d || !row.id) return [];
  const p = st.parts.get(row.id) || {};
  st.parts.set(row.id, p);
  if (st.parts.size > 2000) st.parts.delete(st.parts.keys().next().value);
  const meta = { at: iso(row.time_updated) };
  const out = [];
  if (d.type === 'text' && d.text?.trim() && !p.done && (row.role === 'user' || d.time?.end)) {
    p.done = true;
    if (row.role === 'user') { if (!d.synthetic && !noise(d.text)) out.push({ type: 'prompt', text: clip(d.text, 1200), ...meta }); } else out.push({ type: 'say', text: clip(d.text, 1500), ...meta });
  } else if (d.type === 'reasoning' && d.text?.trim() && d.time?.end && !p.done) { p.done = true; out.push({ type: 'think', text: clip(d.text, 1500), ...meta }); }
  else if (d.type === 'tool' && d.callID) {
    const s = d.state || {}; const has = s.input && Object.keys(s.input).length;
    if (!p.started && has && s.status !== 'pending') { p.started = true; out.push({ type: 'tool', id: d.callID, tool: d.tool, input: s.input, ...meta }); }
    if (p.started && !p.done && (s.status === 'completed' || s.status === 'error')) { p.done = true; out.push({ type: 'result', id: d.callID, ok: s.status === 'completed', output: clip(s.status === 'completed' ? s.output ?? '' : s.error ?? '', 60_000), ...meta }); }
  } else if (d.type === 'step-finish' && !p.done) { p.done = true; if (d.reason && d.reason !== 'tool-calls') out.push({ type: 'turn-end', ...meta }); }
  return out;
}
