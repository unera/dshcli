# Changelog

All notable changes to this project are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this
project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.6.0] - 2026-12-23
### Added
- Access levels: `DSH_ACCESS=ro|rw|full` is exported to shell tools from the session
  permission preset (`read-only` → `ro`, `workspace-write` → `rw`, `danger-full-access` →
  `full`) and forwarded by the CLI in `_meta.dshcli.access` together with
  `DSH_SESSION_ID`; the native `dshcli` tool derives the level in-process from `exec.agent`.
- Enforcement in the dispatcher (`tools/call`, legacy aliases, `resources/read`,
  `dshcli/watch`): `ro` is read-only; `rw` adds `session_message`/`session_note`/
  `session_cancel`/`session_rename`/`session_archive` and `tool_call` only for the caller's
  own session; `full` adds `session_create`, foreign-session operations, `session_unarchive`
  and unscoped `tool_call`. Denials are `forbidden` errors. Requests without `_meta` default
  to `full`.
- README: the three access-level lists.

## [0.5.0] - 2026-12-23
### Added
- Session archive and restore: `dshcli session archive <session> [--stop]` and
  `dshcli session unarchive <session>`, MCP tools `session_archive`/`session_unarchive`,
  native tool commands `archive`/`unarchive`. Archiving an active session is refused as
  `workspace/session-active` unless `--stop` (`stopActivity: true`) is given; unarchive is
  idempotent and accepts the full id of a session hidden from the active list. `session_list`
  rows now carry `archived` (`[archived]` in CLI text output).
- Error codes from DSH `RemoteError`s now propagate through `tools/call` as tool results
  (`isError` with `structuredContent.code`).

## [0.4.1] - 2026-12-22
### Added
- CI (`.github/workflows/ci.yml`, Node 22/24 + Python 3.12: plugin protocol tests, CLI
  end-to-end tests, syntax checks) and a release workflow that publishes to npm from a
  GitHub release (`NPM_TOKEN` secret).
- MIT `LICENSE`, this changelog, English README, npm metadata (`repository`, `homepage`,
  `bugs`, `publishConfig.access=public`, `bin.dshcli`).
- `devDependencies` for the plugin's host-provided schema dependency, so a fresh clone can
  run the tests without a DSH profile.

## [0.4.0] - 2026-12-22
### Added
- Native model-facing tool `dshcli` in `ctx.tools`: one tool over the same dispatcher as the
  socket (commands `ls`, `show`, `new`, `rename`, `message`, `steer`, `note`, `cancel`,
  `search`, `cat`, `prompt`, `tools_list`, `tools_show`, `tools_call`). Session commands
  default to the calling agent's own session; `cat` returns a transcript, `prompt` the
  prompt text or sections; errors are tool errors.
- The `dshcli` prompt section now mentions the tool.

## [0.3.0] - 2026-12-22
### Added
- The unix socket speaks MCP: newline-delimited JSON-RPC 2.0 with `initialize`, `ping`,
  `tools/list`, `tools/call`, `resources/list`, `resources/templates/list`, `resources/read`,
  `resources/subscribe`/`unsubscribe` (`notifications/resources/updated`), `prompts/list`,
  plus vendor methods `dshcli/status` and `dshcli/watch` (`notifications/dshcli/event`).
  Legacy method names (`session.list`, `tool.call`, ...) remain as aliases.
- `dshcli mcp`: stdio MCP server that pipes JSON-RPC lines to the socket, for any MCP client.
- CLI rewritten on top of the MCP wire (JSON-RPC client with handshake, tool calls,
  notifications); same commands, flags, locale, completion.

## [0.2.2] - 2026-12-22
### Added
- `dshcli completion bash|zsh` and the hidden `__complete` helper (commands, flags, session
  ids with titles, tool names, hook events, option values).
- Locale-dependent help and messages (ru/en from `LC_ALL`/`LC_MESSAGES`/`LANG`, overridable
  with `DSHCLI_LANG=ru|en`).
- `dshcli prompt [<session>] [--sections]` with per-section attribution in `-o yaml|json`.
- `dshcli cat` attachments retrieval; `dshcli session note` and the CLI transport marker
  (`dshcli/session-bind`) for `dsh-assistants` rules.
- CLI portable to Node (`bin.dshcli`, dependency `yaml`); YAML output uses literal block
  scalars for multiline strings.
### Fixed
- Review findings: `session.note` queue/status semantics, duplicate `tool.result`, socket
  `close()` with open clients, safe `listen()` (refuse non-socket files and live sockets,
  umask 077), bounded history scans in `session.message`, `--` argument protection,
  `watch` timeout after subscribe, `tools call -i` on a terminal, preset/workspace aliases,
  JSON-RPC error code propagation.

## [0.1.0] - 2026-12-22
### Added
- Initial DSH host plugin (`@dr-co/dshcli`): unix-socket gateway for sessions, agent tools,
  system prompt and lifecycle hooks, plus a CLI client.
