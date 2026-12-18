# agentpeek event protocol

Send what your agent does; agentpeek draws it. Three ways in, same events:

- `POST http://127.0.0.1:7348/ingest` with `{ "agent": "<name>", "session": "<name>:<id>", "events": [ … ] }`
- `agentpeek emit --agent <name> [--session <id>]`: one JSON event per line on stdin
- `createReporter()` from `agentpeek` (JavaScript)

The watcher listens on 127.0.0.1 only and refuses requests from web pages of other origins.
If it is not running, sending fails: treat that as "nobody is watching" and carry on.

## Events

| `type` | Fields | Meaning |
|---|---|---|
| `session` | `cwd`, `model`? | A session exists and works in this folder. Optional: any event may carry `cwd`. |
| `prompt` | `text` | What the person asked. |
| `think` | `text`? | The model is reasoning. Send with empty text if you only know that it is. |
| `say` | `text` | Text the model wrote for the person. |
| `tool` | `id`, `tool`, `input` | A tool call is starting. `id` is yours, unique in the session. |
| `result` | `id`, `ok`?, `output`? | That call finished. `output` is its text. `ok: false` marks a failure. |
| `turn-end` | | The agent is done and waits for the person. |

Every event may also carry `at` (ISO time) and `cwd` (the folder relative paths are resolved in).

## Tools

`tool` and `input` are free-form, and an unknown tool is drawn as a generic call with its
arguments. These are recognised, whatever the letter case:

| Kind | `tool` names | `input` |
|---|---|---|
| shell | `bash` `shell` `sh` `exec_command` `run_shell_command` `execute_command` | `command` (a string, or an argv array); `workdir`/`cwd`/`directory`? |
| read | `read` `read_file` `view` `cat` | `path`/`file_path`/`filePath`/`absolute_path`; `offset`, `limit`? |
| write | `write` `write_file` `create_file` | the path; `content` |
| edit | `edit` `str_replace` `replace` `multiedit` | the path; `old_string`/`oldString`/`old_text`, `new_string`/`newString`/`new_text`, or `edits: []` |
| patch | `apply_patch` | `patch`/`input` in the `*** Begin Patch` format |
| search | `grep` `search` `search_file_content` `ripgrep` | `pattern`/`query`; `path`?, `glob`/`include`? |
| find | `glob` `find` `list_files` | `pattern`; `path`? |
| list | `ls` `list` `list_directory` | `path`/`dir_path` |
| web | `webfetch` `web_fetch` `fetch`; `websearch` `web_search` | `url`; `query` |
| plan | `todowrite` `update_plan` `write_todos` | `todos`/`plan`: `[{ content/step/title, status }]` |
| ask | `askuserquestion` `ask_user` | `questions`/`question` |

A shell command is the richest thing to send: agentpeek takes the line apart (`cd`, pipes, `&&`,
redirects, `$( )`) and draws each step, with facts it reads from the disk and from `output`.

## Other endpoints

- `GET /events`: server-sent events for a viewer: first `hello` (state and recent history), then each event with its steps.
- `GET /state`, `GET /agents`: JSON.
- `POST /ingest` with `{ "root": { "pid", "agent", "cwd" } }`: follow this process tree (what `agentpeek run` does).
- `GET /targets?session=<key>` and `POST /send` with `{ "session", "target"?, "text"?, "keys"?: ["enter","esc","up",…], "enter"?: true }`:
  type into the terminal of a session. Both need the `x-agentpeek-token` header, whose value the page gets in `hello`; off with `AGENTPEEK_INPUT=0`.
- `GET /menu?session=<key>[&target=]` (token as for `/send`): `{ readable, menu, text }`, the list the agent shows on its terminal now (`menu`: `{ title, sub, rows: [{ n, label, desc, cursor, current, fold }], cursor, above, below, adjust, actions: [{ label, key, keys | text }], notes }`, or null when the screen shows none) and the screen's last lines as text.
- `hello` and `{ "type": "asks", "asks": [{ id, title, agent, project, url, spec? }] }` events carry the open talkweb2me questions; `spec` (the form) is there when `hello.askUi` is `builtin`.
- `POST /ask/answer` with `{ "id", "values", "comment"? }` and `POST /ask/decline` with `{ "id" }` (token as for `/send`): answer a question from the built-in form.
- `POST /signal` with `{ "session", "signal": "int" | "term" }` (token as for `/send`): interrupt or end the agent's process.
- `GET /recordings`, `GET /recording?id=`, `GET /export?id=&format=md|json|summary|tree[&turn=last][&download=1]`: history (`tree`: one HTML page with the session as a clickable tree and every action in order; `GET /tree.mjs` is the library that draws it). An exported `.json` is `{ "format": "agentpeek-session-1", "summary", "events" }`, the events being exactly the ones above with their steps.
