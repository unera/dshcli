# @dr-co/dshcli

[![ci](https://github.com/unera/dshcli/actions/workflows/ci.yml/badge.svg)](https://github.com/unera/dshcli/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@dr-co/dshcli)](https://www.npmjs.com/package/@dr-co/dshcli)

Control a running [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) host
over a unix socket: sessions, messages and notes, agent tools, the system prompt, and lifecycle
hooks.

The package has two halves:

- **plugin** `@dr-co/dshcli` (`index.mjs`) — runs inside the DSH host, opens `~/.dshcli.sock`
  and serves **MCP over JSON-RPC 2.0**, exposes a native model-facing tool `dshcli`, a prompt
  section and Cordis hooks for other plugins;
- **CLI** `dshcli` (`cli/dshcli`, Node >= 22, one dependency `yaml`) — a thin client over the
  same socket, installed by the same `npm install` (`bin.dshcli`).

## Install

```sh
# from npm: plugin + CLI binary together
dsh plugin --profile web add @dr-co/dshcli
npm i -g @dr-co/dshcli                 # CLI only, if needed separately

# from a tarball / sources
npm pack
dsh plugin --profile web add file:./dr-co-dshcli-<version>.tgz
```

Restart the host (`dsh_restart` or the `dsh-server` unit). The socket defaults to
`~/.dshcli.sock`; override it with the plugin's `socketPath` config, `DSHCLI_SOCKET`, or
`--socket PATH` for the CLI.

Python is not needed for the CLI; `python3` is only used by the CLI end-to-end test script.

## CLI

```
dshcli [global options] <command> [args]
```

Global options (before or after the command, until `--`):

| Option | Meaning |
| --- | --- |
| `-o, --output FMT` | `text` (default), `json`, `yaml` (`yaml` uses literal blocks `\|` for multiline text) |
| `-i, --input FMT` | structured input format: `json` or `yaml` (stdin or positional payload) |
| `--socket PATH` | socket path |
| `--timeout SEC` | response timeout in seconds (default 120, `0` = forever) |
| `-h, --help` | help (with a command name: that command's help) |
| `-V, --version` | version |

Exit code: `0` success, `1` any error (RPC error, network, bad input, tool result with
`isError: true`), `130` on Ctrl+C.

Help and error messages follow the locale: `LC_ALL`/`LC_MESSAGES`/`LANG` starting with `ru`
selects Russian, everything else English; `DSHCLI_LANG=ru|en` overrides.

`<session>` is a full id (`session-...`), a unique id prefix (with or without `session-`), or a
unique title substring.

Text arguments not given on the command line are read from stdin
(`echo 'привет' | dshcli session message <session>`). With `-i json|yaml`, stdin (or the
payload argument) is parsed as a mapping; per-command fields are in `dshcli help <command>`.
`--` protects positional text that starts with `-`.

### Sessions

```sh
dshcli ls                             # state id title [cwd]: state = run/ok/cold
dshcli ls -o yaml                     # full rows: projections (title, tokenUsage,
                                      # modelSelection, agentPreset, ...), cwd, ...
dshcli session show <session> -o json
dshcli session new "Title" --cwd /home/dsh/work         # prints the id
dshcli session new "Title" --preset assistant --workspace <id>
echo '{"title":"From YAML","cwd":"/tmp","preset":"assistant"}' | dshcli session new -i yaml
dshcli session rename <session> "New title"
dshcli session message <session> "text"            # user message, mode queue
dshcli session message <session> --mode steer "..." # steer the running turn
dshcli session steer <session> "..."                 # = message --mode steer
dshcli session note <session> "note"                # plugin note (not a user message), wakes
dshcli session note <session> --no-wake "..."       # next-step context only, no wake
dshcli session cancel <session>
dshcli session archive <session> [--stop] # archive (hides from active lists); --stop stops running work
dshcli session unarchive <session>        # restore from the archive (idempotent)
dshcli session search "query"
```

`session new` (`session_create`): `title`, `cwd`, `agentPreset`/`preset`,
`workspaceId`/`workspace` (exclusive with `cwd`), `sessionId` to reuse a blank session.
CLI-created sessions emit `dshcli/session-bind` (`transport: "cli"`), which `dsh-assistants`
remembers for its `transport=cli` rules.

`session archive` (`session_archive`): `sessionId`, `stopActivity` (`--stop`). Archiving a
session with running work (turn, subagents, jobs, schedules) is refused with
`workspace/session-active` unless `--stop` is given; returns
`{sessionId, archived: true, archivedSessionIds}`. `session unarchive` (`session_unarchive`)
restores it (idempotent; accepts the full id of a session hidden from the active list). `ls`
marks archived rows with `archived: true` (`[archived]` in text).

`session message` (`session_message`, alias `session.prompt`): `sessionId`, `text` (or
`content`), `mode: queue|steer`. Returns `{sessionId, mode, accepted, messageId, turn, queued}`:
`turn` is the turn the message belongs to (or will belong to while queued). Text output:
`ok <sessionId> turn <N> message <messageId>`.

`session note` (`session_note`): a note, not a user message — a `user/message` with
`source = {kind: "dshcli", form: "notice", summary: <first line>}`. By default it wakes the
session and opens its own turn (`agent.followup`, like a scheduled reminder): returns
`{sessionId, messageId, wake: true, accepted: true, turn, queued, persisted, status}` where
`queued` says whether the agent was busy on arrival and `status` is the status before
`followup`; text `ok <id> note <messageId> turn <N>`. With `--no-wake` (`wake: false`) the note
is queued via `agent.inject()` and does not wake an idle agent: a running agent claims it at
the nearest later step boundary, an idle agent keeps it until the next message/note (all queued
`next-step` notes are claimed together in one batch); returns
`{sessionId, messageId, wake: false, pending: true, delivered: "next-step", status}`.

### History: `cat`

```sh
dshcli cat <session>                  # full log: messages, tools, results, title changes
dshcli cat <session> --reasoning      # plus model reasoning blocks
dshcli cat <session> --all            # plus bookkeeping events (turn/step/job/...)
dshcli cat <session> --attachments DIR # download images/files from the history into DIR
dshcli cat <session> -o json          # {sessionId, title, records, attachments?}
```

`cat` pages the history backwards (`session_page`, 200 messages per page) and reverses it, so
it covers the whole log of a live or a cold session. Text output is a transcript: `== user ==`,
`== assistant ==`, `-- tool call <name> --` with arguments, `-- tool result --`, and attachment
refs like `[image: name type WxH NNNB id=...]` / `[file: ...]`. With `--attachments DIR`
attachments are fetched with `session_attachment` (images via `readImage`, files via
`readFileStream`) and saved under their original name (or id), images getting an extension from
the media type; the transcript shows the saved path. A failed attachment prints to stderr and
makes the exit code 1. `-o json|yaml` gives raw `records` and the `attachments` map.

### Agent tools

```sh
dshcli tools list                          # global tool registry
dshcli tools list --session <session>      # what that session's agent sees
dshcli tools show read                     # full description + JSON Schema
dshcli tools show read --session <session>
echo '{"file_path":"/etc/hostname"}' | dshcli tools call read
echo 'path: /etc/hostname' | dshcli tools call read -i yaml --session <session>
dshcli tools call bash '{"command":"date"}' --session <session>
```

- `tools list` (`tool_list`): `schemas()` of the registry; for a session the scope of its agent
  is used (a cold session is resumed).
- `tools show` (`tool_describe`): `name`, full `description`, `parameters`, plus `timeoutMs` and
  `outputSchema` when declared.
- `tools call` (`tool_call`): invokes a tool directly, outside a model turn, through
  `ctx.tools.execute()`. `--session` binds the call to the session agent (cwd, scope,
  permissions). Such a call is not written to the session log (`tool/call`, `tool/result`);
  only hooks (`tool.result`) see it. A tool error result is printed and gives exit code 1.

### Prompt

```sh
dshcli prompt                          # global assembly (no agent scope)
dshcli prompt <session>                # prompt for that session's agent (resumes if cold)
dshcli prompt <session> --sections     # text output with a header per section
dshcli prompt <session> -o yaml        # sections with names: who contributed what
```

The plugin adds its own section `dshcli` (order 5200) explaining to the model that the `dshcli`
tool and CLI are available: scripts/services/cron can wake a session with a note or message,
invoke tools (`tools call`), read history; in a session's prompt its session id is appended.

`-o json|yaml` returns `{sessionId, prompt, sections, contexts, tools}`:
`sections: [{name, order, text, complete?}]` — `name` is the source (`dshcli`, `dsh-nodes`,
`tool:bash`, `dsh-assistants:personas`, ...); `contexts: [{name, text}]` — runtime context
snapshots; `tools` — tool names; `prompt` — the joined text. The global assembly (no session)
is a template: some variables (e.g. `{{model}}`) stay unresolved.

### Hooks and host

```sh
dshcli watch                                # all hook events
dshcli watch session.created session.title  # selected events
dshcli watch -o json                        # one JSON frame per line
dshcli ping
dshcli rpc tools/list '{}'
dshcli rpc dshcli/status
dshcli help session new
```

## Access levels (`DSH_ACCESS`)

Operations are split into three cooperative access levels. The plugin registers a `shellEnv`
contributor that exports **`DSH_ACCESS`** (`ro` | `rw` | `full`) to shell tools from the calling
session's permission preset: `read-only` → `ro`, `workspace-write` → `rw`,
`danger-full-access` → `full` (other presets are classified by name; an unknown host without a
permission settings service defaults to `full`). The CLI forwards `DSH_ACCESS` and
`DSH_SESSION_ID` in every request as `_meta: { dshcli: { access, session } }`; the native
`dshcli` tool derives the level in-process from `exec.agent`'s session preset (the environment
is not consulted). Requests without `_meta` default to `full` (the socket owner).

The dispatcher enforces the level for `tools/call`, legacy method aliases, `resources/read` and
`dshcli/watch`; a denial is a `forbidden` error (`dshcli: forbidden: …`). This is cooperative,
not a security boundary: any process with access to the socket (same uid, owner token) can
send `full` itself.

**`ro` — read-only.** Everything that only reads:
- `ping`, `dshcli/status`, `tools/list`, `prompts/list`;
- `session_list`, `session_show`, `session_search`, `session_page`, `session_attachment`;
- `prompt_get`, `tool_list`, `tool_describe`;
- `resources/list`, `resources/templates/list`, `resources/read`,
  `resources/subscribe`/`unsubscribe`, `dshcli/watch` (hook events);
- CLI: `ls`, `session show`, `session search`, `cat` (incl. `--attachments`), `prompt`,
  `tools list`, `tools show`, `watch`, `ping`, `rpc` to the methods above, `completion`.

**`rw` — the `ro` list plus changes in YOUR OWN session** (the target must equal the caller
session from `DSH_SESSION_ID` / `_meta.session`):
- `session_message`, `session_note`, `session_cancel`, `session_rename`, `session_archive` —
  own session only;
- `tool_call` — only with `sessionId` bound to the caller's own session (the call then runs
  under that agent's permission preset and tool policies).

**Not allowed at `rw`; only `full`:** `session_create`; any `message` / `note` / `rename` /
`cancel` / `archive` on another session; `session_unarchive`; `tool_call` on another session or
without a session (the global unscoped root).

**`full` — everything:** the whole `ro` and `rw` surface, `session_create`, operations on any
session, `session_unarchive`, `tool_call` with any session or unscoped.

## Native model-facing tool `dshcli`

The plugin registers one tool in `ctx.tools` — the same command set as the CLI, in-process,
no shell and no child process:

```json
{"command": "ls"}
{"command": "note", "text": "check mail", "wake": false}
{"command": "message", "session": "4af9b299", "text": "continue"}
{"command": "cat", "reasoning": true}
{"command": "tools_call", "name": "read", "arguments": {"file_path": "/etc/hostname"}}
```

Commands (`command`): `ls`, `show`, `new`, `rename`, `message`, `steer`, `note`, `cancel`,
`archive` (with `stop: true`), `unarchive`, `search`, `cat`, `prompt`, `tools_list`,
`tools_show`, `tools_call`. `session` accepts a full
id, a unique prefix or a title substring and **defaults to the calling agent's session**
(`exec.agent.session.id`), so `show`, `note`, `cancel`, `cat`, `tools_call` work on your own
session without an id. `cat` returns a text transcript, `prompt` the prompt text (or sections
when `sections: true`), everything else a JSON result. Errors are ordinary tool exceptions.

Recursion is possible (`tools_call` may call `dshcli` itself or any other tool), and explicit
foreign session ids are accepted: there are no restrictions yet — same as using the CLI through
bash.

## Socket protocol: JSON-RPC 2.0 / MCP

The socket speaks **MCP (Model Context Protocol)** over newline-delimited JSON-RPC 2.0: a
request is one line `{"jsonrpc":"2.0","id":..,"method":..,"params":..}`, a response one line
with `result` or `error`; notifications are lines without `id`. Several requests may be
pipelined on one connection. The CLI is a thin wrapper over this protocol.

Standard MCP methods:
- `initialize` → `{protocolVersion, capabilities: {tools, resources: {subscribe: true}, prompts}, serverInfo: {name: "dshcli", version}}`; then the notification `notifications/initialized`;
- `ping` → `{}`;
- `tools/list` → `{tools: [{name, description, inputSchema}]}` — tools `session_list`, `session_show`, `session_create`, `session_rename`, `session_message`, `session_note`, `session_cancel`, `session_archive`, `session_unarchive`, `session_search`, `session_page`, `session_attachment`, `prompt_get`, `tool_list`, `tool_describe`, `tool_call`;
- `tools/call` `{name, arguments}` → `{content: [{type: "text", text: JSON}], structuredContent: <result>, isError}` — tool execution errors come back as `isError: true` with `structuredContent: {code, message}`, while unknown tool names and malformed requests are JSON-RPC errors;
- `resources/list` — one resource per session: `dshcli://session/<sessionId>`;
- `resources/templates/list` — `dshcli://session/{sessionId}` (summary), `.../{sessionId}/history` (raw events), `.../{sessionId}/prompt` (prompt text);
- `resources/read` `{uri}` → `{contents: [{uri, mimeType, text}]}`; `resources/subscribe`/`unsubscribe` `{uri}` → notifications `notifications/resources/updated {uri}` on session events;
- `prompts/list` → `{prompts: []}`.

Vendor methods (our extensions, outside MCP):
- `dshcli/status` → `{name, version, pid, socket, protocol: "mcp", tools, events}`;
- `dshcli/watch` `{events?: [...]}` → `{subscribed}`; then this connection receives
  `notifications/dshcli/event {event, data}` notifications — the hook events (`session.created`,
  `session.title`, `session.message`, `tool.result`, ...).

Legacy method names (`session.list`, `session.message`, `session.prompt`, `prompt.get`,
`tool.call`, ...) remain as aliases (same JSON-RPC, raw tool result).

JSON-RPC errors: `-32601` unknown method, `-32602` invalid params (our `bad-request`),
`-32603` internal, `-32000` domain error with `data: {code, message}` (`session-not-found`,
`ambiguous-session`, `tool-not-found`, `resolve-failed`, `attachment-unavailable`, plus DSH
`RemoteError` codes such as `session/not-found`, `gateway/bad-request`, `workspace/not-found`,
`session/agent-busy`). The CLI prints `dshcli: <code>: <message>`.

### MCP for external clients: `dshcli mcp`

```sh
dshcli mcp            # stdio MCP server piped to the socket
```

The bridge translates nothing: stdin lines go to the socket, socket lines go to stdout,
diagnostics to stderr. Any MCP client (DSH as an MCP client, Claude Desktop, ...) can run
`dshcli mcp` and talk MCP to the same server the CLI uses. Example MCP server entry: command
`dshcli`, args `["mcp"]` (socket from `DSHCLI_SOCKET` or `~/.dshcli.sock`).

## Hooks for DSH plugins

The plugin provides the `dshcli` service (Cordis: `inject = { dshcli: null }`):

```js
ctx.inject(['dshcli'], (ctx) => {
  const off = ctx.dshcli.hooks.on('session.created', (data) => {
    // data: { sessionId, cwd, createdAt, parentSessionId }
  })
})
```

or Cordis events: `ctx.on('dshcli/session-created', (data) => ...)`. Socket subscribers get the
same events as `notifications/dshcli/event` frames (`session.created`, `session.disposed`,
`agent.created`, `agent.disposed`, `agent.status`, `session.title`, `session.message`,
`tool.result`).

| Event | When | data |
| --- | --- | --- |
| `session.created` | session entered the store (`session/created`) | `{sessionId, cwd, createdAt, parentSessionId}` |
| `session.disposed` | session left the store (`session/disposed`) | `{sessionId}` |
| `agent.created` | agent created; `source`: `startup` (new), `resume`, `clear`, `compact` | `{sessionId, source, cwd}` |
| `agent.disposed` | agent unloaded | `{sessionId}` |
| `agent.status` | `idle`/`running` flip | `{sessionId, status}` |
| `session.title` | `session/title` event | `{sessionId, title}` |
| `session.message` | user message in the log (`source.kind === "user"` only; notes and runtime context are not counted) | `{sessionId, time, source}` |
| `tool.result` | a tool finished — exactly once per call, including `tools call` | `{sessionId, name, callId, isError, code}` |

`session.created` also fires when an existing session is restored; "brand new conversation" is
`agent.created` with `source: "startup"`.

## Development and tests

```sh
npm install
node test/test.mjs            # plugin protocol + MCP surface + native tool (fake ctx)
python3 test/cli_test.py      # CLI end-to-end + dshcli mcp bridge + access levels against a fake host (~220 checks)
node test/serve-fake.mjs /tmp/x.sock   # fake host for manual CLI experiments
```

`test/cli_test.py` starts `serve-fake.mjs` on a temporary socket and checks the commands:
text/json/yaml output, `-i`, stdin, exit codes, `tools call`, `cat` (paging, attachments,
`--all`, `--reasoning`), `prompt`, `watch`, completion, localisation (ru/en), the MCP bridge and
the native `dshcli` tool. Live checks (real host, real attachments, hot reload) were manual.

Source layout: `index.mjs` (plugin), `cli/dshcli` (CLI), `cli/help.json` (help translations),
`test/`.

## Release

1. Bump the version in `package.json`, `index.mjs` and `cli/dshcli`, add a `CHANGELOG.md` entry.
2. Commit, tag `vX.Y.Z`, push, and publish a GitHub release (`gh release create vX.Y.Z ...`).
3. `.github/workflows/release.yml` runs the tests and `npm publish --access public` with the
   `NPM_TOKEN` repository secret; `ci.yml` runs the tests on main and pull requests.

## License

MIT — see [LICENSE](LICENSE).
