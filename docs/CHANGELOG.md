# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.9.8] - 2026-12-11

- Allow the built-in `git` tool to run in an in-project `cwd` for nested repositories.
- Manual context compaction retains the latest 10 tool calls and their results, including complete groups at the boundary.
- Assign missing tool call IDs before saving and executing calls to keep results associated with their requests.

## [0.9.7] - 2026-12-11

- **More forgiving `write_diff` selectors**: `startLine`/`endLine` both equal
  to `0` are now ignored (with a note telling the model line numbers are
  1-based), and an empty `search` is ignored only when a valid `startLine`
  range remains — otherwise it is rejected as an error. Either way the tool
  applies the remaining mode instead of failing on the degenerate selector.
- **Proxy enable toggle & timeout**: the proxy modal gains a **Use proxy**
  checkbox that disables the proxy without erasing its URL, plus a
  **Connection timeout (ms)** setting (`timeoutMs`) that controls the proxy
  tunnel/TLS establishment timeout.
- **Network retries**: OpenAI-compatible requests now retry up to 3 times on
  network failures (connection refused, timeout, dropped connection) with a
  growing backoff (500ms / 1.5s / 4.5s), then surface the error. HTTP errors
  and user cancellations are not retried.
- **Connect / Reconnect status**: the status-bar tile and composer status now
  show `Connect…` / `Reconnect (n/3)…` during connection attempts instead of a
  plain `Working…`, so transient proxy glitches are visible.
- **Auto-pin read counters reset**: unpinning a file (or evicting an auto-pin)
  now resets its read counter, and read counters are cleared when a session
  starts, so a single read after unpin no longer instantly re-pins the file.

## [0.9.6] - 2026-11-22

- **Provider balance indicator**: displays `Баланс: ...` next to the
  context progress bar for DeepSeek, Moonshot AI (Kimi), and OpenRouter
  agents, refreshing after turns and on click.
- **Message copy button**: added a copy button next to delete in user and
  agent message headers to copy the raw Markdown source to the clipboard.
- **Pinned files handling**: pinning a file (manually or via auto-pin)
  immediately compacts its prior `read_file` outputs in the active session
  history to `[Pinned to context: <name>]`; calling `read_file` on a file
  pinned in full (≤ 2000 lines) directs the model to the pinned context
  instead of re-reading it.
- **POSIX path resolution**: `resolveSafeProjectPath()` now preserves valid
  project-absolute POSIX paths instead of stripping the leading slash and
  doubling the project root prefix, while keeping all paths confined to the
  project root.
- **DeepSeek `web_fetch` & tool priority**: `deepseekFetch()` now reads root
  `title`/`content` fields (falling back to `data`), and tool descriptions /
  system prompt instruct the agent to prefer `open_url` first when a URL is
  known and fall back to `web_fetch`.
- **Git branch hardening**: `planGitCommand()` now inspects combined short
  flags (such as `-Dv`) and uses a strict read-only allowlist for `git branch`
  so mutating options like `--set-upstream-to` and branch creation with read
  flags require permission.
- **Auto-pin threshold & modal**: `autoPinThreshold` now defaults to `3`
  (set `0` to disable), waits for file tree initialization before recording
  reads, and can be configured per project via **Set auto-pin threshold…** in
  the project settings menu.
- **Context & token usage tracking**:
  - OpenAI-compatible Chat Completions (`stream_options.include_usage`,
    controlled by a new per-project **Include usage** checkbox enabled by
    default) and Responses API now report `inputTokens` / `outputTokens` in
    `pulsar-assistant:api-traffic`.
  - The header traffic summary shows cumulative input tokens in parentheses
    next to sent bytes (`↑ … (… tok)`), and the context progress bar uses
    the latest API `inputTokens` directly (falling back to local estimation)
    and shows `API usage` vs `estimated` in its tooltip.
  - Local fallback estimation (`estimateSessionTokens`) now includes pinned
    files, tool schemas, and `responses_reasoning_items`, uses adjusted
    ASCII/non-ASCII ratios (`3.0` / `1.2`), and passes
    `pulsar-assistant.modelContextWindows` and `/models` metadata to
    `resolveContextWindow()`.

## [0.9.5] - 2026-11-17

- **`open_url` JSON support**: the tool now also returns JSON responses
  (`application/json`, `text/json`, `*+json` and any `text/*` type), so it
  can read JSON APIs as well as web pages.
- **Refined tool cards**: the running indicator is now a pure CSS spinner
  instead of an octicon, the completed green tint is subtler (0.1 alpha), and
  the cards have a slightly larger border radius with tighter horizontal
  padding, so they render lower and cleaner.
- **Host context note**: mentions auto-pinned files and reminds agents to
  unpin files they no longer need.

## [0.9.4] - 2026-11-17

- **Fixed `open_url`**: the tool no longer fails with
  `The "listener" argument must be of type function` in Pulsar's renderer. It
  now resolves and validates DNS itself and connects to the resulting address
  directly, keeping the same SSRF guard.
- **HTTPS proxies**: the proxy tunnel now uses a hand-written `CONNECT`
  exchange, so `https://` (TLS) proxies are handled correctly alongside plain
  `http://` proxies instead of failing during the TLS handshake.
- **Search selector**: the `native` option is hidden for providers without
  server-side search (non-Responses), so it is no longer offered where it
  cannot work.
- **Per-agent `includeReasoning`**: added an `includeReasoning` agent option
  plus an **Ask reasoning** composer checkbox next to **Thoughts**. The global
  **Thoughts** checkbox now only controls display; requesting reasoning is
  per agent.
- Tool-call file locations are shown relative to the project root with a
  95% font size, matching grep output.
- **Compact tool cards**: status text, the "Show more" button and the summary
  row are gone. Completed calls get a subtle green background, failures a red
  tint plus an error icon, and running calls a spinner; a rotating `›` chevron
  collapses and expands the body.
- **`pin_file` tool and auto-pinning**: the agent can now pin files itself, and
  a new per-project `autoPinThreshold` pins files automatically after a set
  number of `read_file` calls. Read counts are stored per file in `tree.json`;
  manual pins are permanent, auto-pins are evicted least-read-first when the
  pin list fills up.
- **`delete_file` tool and project trash**: the agent deletes files by moving
  them into `.toRemove` at the project root. `.toRemove` is ignored by the file
  index and search, and a trash button next to the settings gear empties it
  after confirmation.

## [0.9.3] - 2026-10-29

- Correct the displayed defaults for tool turns and automatic compaction.
- Fix session cancellation, loading and model restoration; enable safer Follow.
- Reject ambiguous or invalid `write_diff` arguments instead of editing the wrong lines.

## [0.9.2] - 2026-10-29

- Add `open_url` to read public HTTP(S) pages directly.
- Style and align the API, reasoning and search selectors with the current theme.
- Fix Responses API assistant history, streamed tool call IDs and reasoning context across tool calls.

## [0.9.1] - 2026-10-20

- **gpt-6.x reasoning detection**: the Chat Completions stop-gap that sends
  `reasoning_effort: "none"` for OpenAI reasoning models with function tools
  now also recognises `gpt-6.x` (and later `gpt-N`), not just gpt-5/o-series.
- **Composer footer controls**: OpenAI agents gained **API** (Chat Completions
  / Responses), **Reasoning** (Auto / None / Low / Medium / High) and **Search**
  (Off / Auto / Native / Local) selectors. Changing any of them persists to the
  agent config and restarts the agent.

## [0.9.0] - 2026-10-20

- **Node 14 build target**: the esbuild output is now generated for
  `node14`, matching Pulsar's Electron-renderer runtime (Node.js 14.16), instead
  of the build machine's Node version. This also downlevels ES2021 syntax such
  as `??=` so the bundle parses on Pulsar's Node. `.nvmrc` still pins only the
  build/test toolchain.
- **Responses API transport**: OpenAI agents can now set
  `apiFormat: "responses"` to use the Responses API instead of Chat
  Completions. This is the supported way to run OpenAI reasoning models
  (o-series / gpt-5) together with function tools, and enables server-side
  `web_search`. History and tool calls are encoded per transport.
- **OpenAI reasoning fixes**: `include_reasoning` is no longer sent to the
  official OpenAI API (it is a Gemini/DeepSeek-style flag and was rejected as
  an unknown parameter). On Chat Completions, OpenAI reasoning models with
  tools now send `reasoning_effort: "none"` as a stop-gap so function calling
  works; switch to `apiFormat: "responses"` for full reasoning.
- **Reasoning split**: agents gained an optional `reasoningEffort` setting
  (`none`/`low`/`medium`/`high`), and the former "Request model reasoning"
  toggle is now "Show thoughts" — it controls whether reasoning summaries are
  shown and, for Responses, requested via `reasoning.summary`.
- **`stream` is now applied**: the per-agent `stream` setting was previously
  read but never passed to the client; it is now honoured, with SSE parsing for
  both Chat Completions and Responses.
- **Web search**: new `web_search` and `web_fetch` tools. `webSearch`
  (`off`/`auto`/`native`/`local`) selects the provider's native search when
  available (OpenAI Responses) or a local backend (DeepSeek Search & Fetch API).
  Results are capped and `web_fetch` refuses loopback/private addresses.
- **Proxy rewrite**: the CONNECT exchange now uses Node's native
  `http(s).request({ method: "CONNECT" })` instead of a hand-written parser.
  The CONNECT request-target now always includes the destination port
  (`host:443`, RFC 9112 §3.2.3). Added connect/TLS/CONNECT timeouts, explicit
  407 diagnostics, handling of premature `close`/`aborted` (no hanging
  promises), response-stream backpressure, log-safe proxy URL redaction, strict
  validation of a malformed proxy URL (rejects instead of silently bypassing
  the proxy), and a clear hint when an `https://` proxy actually expects a
  plain HTTP CONNECT connection (`http://`).

## [0.8.2] - 2026-09-21

- **Streaming hang fix**: the OpenAI-compatible stream now treats
  `finish_reason` as the end-of-generation signal, in addition to `[DONE]` and
  connection close. Gateways that send the final `finish_reason` chunk but never
  emit `[DONE]` (and keep the connection open) no longer leave the agent stuck
  in silence. Cancelling a turn now also unblocks a hung `reader.read()` by
  cancelling the underlying stream.

## [0.8.0] - 2026-09-21

- **Pinned context**: the user can pin up to 5 key project files (via a 📌 button
  on `read_file` calls and a badge strip above the composer). Pinned file
  contents are re-read fresh from the editor (including unsaved buffers) into
  every request, survive context compaction, and are trimmed at 800 lines to
  prevent accidental bloat. The model can release a file with the new
  `unpin_file` tool, and the system prompt tells it to do so once done.
- **Reasoning round-trip fix**: model thoughts (Gemini `thought: true`,
  `reasoning_content`, `reasoning_text`, `<thinking>`/`<reasoning>` tags) are
  now accumulated per turn, saved as `reasoning_content` on assistant messages,
  and passed back to the API — fixing `The reasoning_content in the thinking
  mode must be passed back to the API` after message deletion or compaction.
- **`include_reasoning` toggle**: a "Thoughts" checkbox under the composer
  controls the `include_reasoning` request flag (on by default), so providers
  that only stream reasoning when asked do so, and ones that reject the flag can
  turn it off.
- **Tool line-number hardening**: numeric tool arguments sent as strings
  (`"340"`) are now coerced instead of being silently ignored, and `read_file` /
  `write_diff` descriptions clarify that `line` is a 1-based start and `limit`
  is a count, not an end line.
- **`write_file` is full rewrite only**: `searchText`/`replaceText` were removed
  from `write_file`; targeted edits belong to `write_diff`. This removes the
  "replaces every occurrence" footgun that could duplicate lines.
- **Tool execution context**: tools now receive a single typed
  `ToolExecutionContext` instead of eight flat parameters, so new capabilities
  no longer thread through every tool signature.
- **Path facade**: a single `src/paths.ts` (`toPosixPath`, `escapesRoot`,
  `toProjectRelativePath`) replaces scattered `.replace(/\\/g, "/")` and local
  resolution helpers.
- **View decomposition**: the slash command composer (`SlashComposer`), session
  list panel (`SessionListView`) and pinned-files badges (`PinnedFilesView`)
  moved out of `AgentView` into `view/components/`.
- **Streaming markdown guard**: unbalanced code fences are auto-closed before
  `marked.parse()`, so an in-progress ``` block no longer makes the rendered
  message "jump".
- **HTTP(S) proxy support**: a global `proxyUrl` setting routes every API request
  through an explicit `http://`/`https://` proxy, with credential support
  (`http://USER:PASS@HOST:PORT`). HTTPS targets use `CONNECT` tunneling; HTTP
  targets use absolute-form requests.

## [0.7.5] - 2026-09-21

- **Write tools reject systemic placeholders**: `write_file` and `write_diff`
  now refuse `content` / `replace` / `replaceText` / `search` / `searchText`
  that contain a systemic omission/compaction marker (`[result omitted …]`,
  `[output omitted …]`, `[content omitted …]`, `[SYSTEM NOTE …]`), so the model
  can never write placeholder text into files. The detection regex is anchored
  to the exact host-injected phrases to avoid false positives in code comments.
- **Compaction no longer touches write arguments**: `compactContext` now
  compresses only `role === "tool"` outputs. The previous behaviour of replacing
  oversized `write_file` / `write_diff` arguments inside assistant messages with
  placeholders (and the `TOOL_ARGUMENT_COMPACT_THRESHOLD` constant) is removed —
  this was the root cause of corrupted file writes.
- **Reasoning status for Gemini and `<think>`/`<thought>` models**: reasoning is
  now extracted from `thought: true` Gemini-style payloads, `reasoning_content`,
  `thinking`, and inline `<think>`/`<thought>` tags (both streaming and
  non-streaming), and shown in the composer status line. Leftover blank lines
  from stripped tags are collapsed.
- **Manual context deletion**: messages and individual tool calls can now be
  removed from the conversation via a trash button on each message header and
  tool call heading. Removing an assistant message also removes its paired tool
  results, and removing a tool call removes its tool result; the history is
  repaired before saving so the API never receives dangling tool calls.
- **Per-project tool-output compaction interval**: `toolOutputCompactInterval`
  is exposed in the footer next to the tool-call delay (as `Compact (calls)`),
  honouring `0` to disable automatic tool-output compaction.
- **Footer layout**: the fixed footer grid columns were replaced with a
  wrapping flex layout, so controls flow onto as many rows as they need.

## [0.7.4] - 2026-09-14

- **Sessions are no longer tied to the active agent**: picking any session in
  the list now starts and selects that session's agent automatically. The
  previous "start the agent to open this session" restriction is gone — every
  listed session is selectable, and stored sessions can be deleted without
  launching their backend.
- **Model list errors are visible**: failures while fetching the model list from
  a configured URL (for example HTTP 403 on a bad token) are now rendered in the
  chat as regular errors, including the request URL, HTTP status and response
  body. They clear on the next request or prompt, instead of the old silent
  "model list unavailable" state.
- **Sessions panel styling**: the panel now uses a dark background slightly
  lighter than the editor background, and foreign sessions are clickable.
- **View templates extracted**: static HTML skeletons for the agent view,
  session list, chat placeholder and projects/storage modal moved out of the
  `createElement` chains into `src/view/templates/`. Shared DOM helpers
  (`elementFromHtml`, `ref`, `escapeHtml`, `formatBytes`) now live in
  `src/view/utils.ts`. No behavior change.
- **Model selector state cleanup**: the three separate `modelList` /
  `modelsLoading` / `modelWarning` fields were replaced with a single
  discriminated union (`modelState`) to rule out impossible combinations. The
  old fields remain as legacy getters until callers migrate.

## [0.7.3] - 2026-09-14

- **Compact context drops tool history**: the "compact context" button now
  removes every tool call and tool result from the conversation, keeping only
  user and assistant messages, instead of summarizing them.
- **Compaction applies between turns, never during one**: compaction used to
  rewrite the history at the moment the button was pressed or the periodic
  trigger fired. Mid-turn that could replace the arguments of tool calls that
  had not executed yet, writing placeholders into files. The manual action now
  applies immediately when no turn is running, and is deferred to just before
  the next request otherwise; the periodic tool-output trigger always applies
  before the next request. The trigger now also compacts `write_file` /
  `write_diff` arguments, and only tool results the model has already seen, so a
  fresh result is never hidden before the model reads it. The threshold is
  `TOOL_ARGUMENT_COMPACT_THRESHOLD` (1000 characters) in `src/constants.ts`.
- **`testCommand` / `buildCommand` run through the platform shell**: the
  configured commands are spawned with `shell: true`, so `&&`, pipes and
  redirections work, and tool shims resolve on Windows (`npm`, `npx` and `tsc`
  are `.cmd` files that a shell-less spawn cannot execute, which made the tool
  fail with `spawn tsc ENOENT`). `node_modules/.bin` is prepended to `PATH` for
  these commands, so locally installed tools resolve without a global install,
  like they do inside `npm run` scripts. `run_command` keeps the shell-less argv
  path, because its command line is model-provided.
- **Cancelled turn no longer bricks the session**: the builtin agent answers
  every tool call it skips when a turn is cancelled (and repairs dangling calls
  on the way out), so the history keeps the `assistant.tool_calls` → `tool`
  pairing the API requires. Sessions already broken by an older build no longer
  fail with HTTP 400 on every request.
- **Sessions button always available**: the sessions list is filled from the
  project session storage instead of the running backend, so sessions of the
  project are listed even before the agent starts. Sessions created by another
  agent stay visible (marked with an agent badge) but disabled.
- **Sessions list on panel open**: when the panel opens with an empty chat, the
  sessions list is shown straight away. The latest session is no longer loaded
  automatically by the `builtin` and `cursor` backends — a new session is only
  created when the project has none yet.
- **Empty chat window is informative**: it now explains the situation (pick a
  session, no sessions yet) and, on a first run without configured agents, shows
  ready-to-copy `config.cson` examples for the `openai`, `acp`, and `cursor`
  provider types.
- **View refactoring**: sessions panel and chat placeholder moved out of
  `agent-view.ts` into `src/view/components/`; pure content logic lives in
  `src/view/empty-state-content.ts` and `src/session/project-sessions.ts`.
  Prompt attachments moved into `src/view/components/prompt-attachments-view.ts`, shared file helpers
  (`samePath` / `readFileFromDisk` / `isOpenableFile` / `openLocation`) into
  `src/view/file-navigation.ts`. `agent-view.ts` lost ~330 lines.

## [0.7.2] - 2026-09-14

- **Cursor client fix**: randomUUID was unavailable in older environments.

## [0.7.1] - 2026-09-14

- **Grep no longer returns full paths**:  only the path relative to the project root is displayed in the context and chat.
- **Minor interface tweaks**

## [0.7.0] - 2026-09-14

- **Cursor HTTP Backend**: Added a Cursor Cloud HTTP backend (`type: "cursor"`) with remote agent lifecycle management (create, adopt, delete, status refresh), repository access validation, SSE streaming via the Cursor API, and branch/PR status notes.
- **Targeted Diff Edits (`write_diff`)**: Added a `write_diff` tool for replacing either an exact line range (`startLine`/`endLine`) or a matched search string with `replace`/`content`, preserving the file's original line endings.
- **Build Command**: Added per-project `buildCommand` support and a `run_build` tool, configurable from the project settings gear menu alongside the existing `Set test command…`.
- **Tool Input Normalization**: Introduced `input-normalize` helpers to normalize LLM-provided paths, escaped slashes/line breaks, and to make `write_file` search-and-replace resilient to CRLF/LF differences and trailing whitespace.
- **Grep Filesystem Fallback**: `grep` now falls back to walking the filesystem when the B-tree index is empty or stale, so fresh files are no longer reported as missing.
- **Project Tree Initialization**: Ensured the project file tree is initialized before the first system prompt, eliminating the `(empty project)` overview placeholder.
- **Session Model Restoration**: Switching sessions now restores the last model used in that session in the panel header.
- **Removed Config Migration**: Removed legacy agent config seeding/migration; empty or missing configuration is now handled without auto-creating agents.

## [0.6.0] - 2026-09-12

- **Find Files Tool (`find_files`)**: Replaced deprecated `glob` with a fast `find_files` tool supporting a clean DSL (`*`, `?`, `|`, `&`, `\`), `extensions` filtering, case-insensitivity, and B-tree index acceleration.
- **Literal Substring Grep**: Converted `grep` from regex walk to fast literal substring searching powered by the project B-tree index.
- **Project Structure Tool (`get_file_structure`) & TSV Protocol**: Added dynamic file structure querying with depth control via a token-efficient TSV line protocol (`F\t<path>\tsize=<bytes>`).
- **B-Tree Node Optimization**: Removed duplicate path storage in B-tree nodes and compacted `tree.json` serialization on disk.
- **Git Command Security**: Blocked `--output` and `-o` globally across git commands to prevent unauthorized file writes.
- **Rate Limit Delay (`toolCallDelayMs`)**: Wired tool call execution delays into `BuiltinAgent` with `AbortSignal` cancellation to prevent HTTP 429 rate limit errors.
- **Assistant Payload Compaction**: `compactContext` now compresses bulky `write_file.content` and replacement text inside assistant tool call arguments.
- **Chat Tool Header Layout**: Replaced cramped tool block headers with a flex layout separating title on the left and status on the right.
- **Enhanced API Error Display**: Structured API errors into clear header badges with formatted JSON / detail text in an unobtrusive, scrollable code block.
- **Send Button Unlocking**: Fixed issue where the Send button remained disabled after an agent turn until external state changes.
- **Clean Configuration**: Removed legacy `getModelsUrl` aliases in favor of canonical `modelsUrl`.

## [0.5.3] - 2026-09-12

- **Targeted File Edits**: `write_file` now accepts either full-file `content` or a targeted `searchText`/`replaceText` replacement pair.
- **Session Resume Fixes**: Opening a project resumes the latest stored session instead of creating a new one, loads its history into the chat, and no longer creates a replacement session after deleting the active session.
- **Composer UX**: The prompt textarea and context compaction action stay enabled while the agent is running.
- **Style Layout Rework**: Split the monolithic panel styles into focused Less files for common controls, the header, the chat area, and the footer. Fixed tool file links, permission cards, footer controls, and session list layout.

## [0.5.2] - 2026-09-12

- **Project Settings Menu**: Moved `Edit configuration…` and `Manage projects & storage…` out of the agent picker into a dedicated gear menu next to `New session`.
- **Set Test Command Modal**: Added `Set test command…` to the project settings menu with a focused modal for editing the per-project `testCommand` used by `run_tests`.
- **Tool Call Summary Collapse**: Tool output in chat now collapses to a compact summary (`Grep … — N results`, `Glob … — N files`, etc.) with an explicit `Show more` / `Show less` toggle.
- **Move File Tool**: Added `move_file(sourcePath, destinationPath)` with project-root containment checks, `.git` write protection, and cross-platform path handling. Open editors use `saveAs`; closed files use `fs.rename`.
- **Project Policy Helpers**: Unified `maxTurnRequests`, `toolCallDelayMs`, and `testCommand` persistence through shared per-project config helpers.
- **Git Apply Support**: Added `git apply` to the builtin git tool. `apply --check`, `--stat`, `--numstat`, and `--summary` are read-only; actual applies and `--index`/`--cached` require permission, and `--unsafe-paths` is blocked.
- **Model Context Windows Defaults**: The `modelContextWindows` map is now materialized automatically from built-in defaults during activation when no custom values exist.
- **Removed Legacy Config Versioning**: Removed the unused `version` field and `pulsar-assistant.version` config key from the agent registry.
- **View Styling Fixes**: Restored styling for extracted plan, permission, auth, and tool-call components and fixed the composer footer layout.

## [0.5.1] - 2026-09-12
- **Unified Ignored Directories & Package Configuration**: Consolidated conflicting ignore directory lists from `grep.ts` and `file-btree.ts` into a single module `src/ignored-dirs.ts` (`DEFAULT_IGNORED_DIRS`). Added `ignoredDirectories` configuration option in `package.json` (`configSchema`) so users can customize ignored directories through Pulsar's Settings view.
- **Configurable Tool Call Delay (TPM / 429 Protection)**: Introduced per-project configurable delay between tool calls (`toolCallDelayMs`, defaults to 500ms, minimum 100ms) with a dedicated "Delay (ms)" control in the panel actions bar. Prevents rapid-fire API completions from hitting rate limits (HTTP 429).
- **Smart Context Compaction**: `compactContext` now preserves the full output of the most recent tool batch while summarizing older history, ensuring the model retains immediate access to freshly read files without repeatedly running the same tool calls.
- **Detailed API Error Messages**: OpenAi client parses response bodies on HTTP errors (e.g. JSON `error.message` or plain text error excerpts) instead of displaying a generic "API error 429", giving full visibility into rate limits, token limits, and retry recommendations directly in the chat.
- **View Decomposition & Architecture Refactoring**: Split monolithic `AgentView` (reduced from 3865 to ~1550 lines) into modular components under `src/view/components/`:
  - `ComposerStatusBar`: Status/thoughts/compaction notifications above the composer input.
  - `PlanBarView`: Agent task plan bar, checklist, and snapshotting.
  - `ToolCallManager`: Collapsible tool executions, diffs, line counters.
  - `PermissionManager`: Permissions review cards and authentication picker.
- **Model Reasoning & Live Status Bar**: Added real-time extraction of `reasoning_content` and `thought` from OpenAI-compatible SSE and non-streaming responses. Displayed above composer in a sleek, non-intrusive slate-blue status line (`ComposerStatusBar`).
- **Immediate Context Progress Updates**: Token context progress bar now updates immediately after each tool execution step, reflecting real-time context growth without waiting for the full turn to finish.
- **Fixed Working Indicator & Button Locking**:
  - Emitting proper `turn-start` and `turn-end` events in `AgentSession.prompt()`.
  - Fixed Send & Stop buttons remaining locked after agent finishes responding.
  - Fixed "Working..." status hanging indefinitely.
- **In-Panel Compaction Feedback**: Context compaction notifications now render directly in the composer status bar instead of popping up intrusive Pulsar system notifications.


## [0.5.0] - 2026-09-11

- **Context Capacity & Progress Bar**: Real-time token context usage bar in the panel header next to the model picker for OpenAI-compatible agents. Estimates tokens for chat history, tool calls, results, and active draft input using an offline weighted heuristic (~3.7 chars/token for ASCII, ~1.5 chars/token for Cyrillic/Unicode). Resolves context limits from user config (`pulsar-assistant.modelContextWindows`), API `/models` metadata, or built-in model defaults (Gemini 1M, Claude 200k, GPT-4o/DeepSeek/Qwen 128k, etc.) with color-coded warning thresholds.
- **Projects & Context Storage Management Modal**: Accessible via `pulsar-assistant:manage-projects`, command palette, Packages menu, or the agent dropdown menu ("Manage projects & storage…"). Displays disk usage, session counts, and B-tree index status per project with safe deletion confirmation, along with a table of active model context window limits.
- **Conversation Context Compaction**: Added a compact context button (`icon-fold`) in the panel header. Replaces completed tool outputs (e.g. large file contents, directory listings, command logs) with compact historical summaries, immediately freeing up model context window capacity.
- **Increased Tool Turns Limits**: Raised the default tool turns limit from 20 to 200 iterations for built-in OpenAI-compatible agents, and raised the maximum allowed value from 100 to 1000 in both UI input validation and execution loop clamping.
- **Modular Driver/Backend Architecture**: Refactored `AgentSession` using the Driver/Backend pattern. Protocol operations are decoupled into `AcpCliBackend` (stdio ACP) and `BuiltinBackend` (in-process OpenAI-compatible agent). Editor integrations are encapsulated in `EditorBackend`, and B-Tree project structure management is isolated in `ProjectFileTreeManager`.
- **Seamless On-the-Fly Model Switching**: Changing the model in the panel header for OpenAI-compatible agents switches the model dynamically for subsequent prompts without restarting the agent or clearing chat history.
- **Persistent Session and Context Storage**: Sessions, complete conversation histories, tool calls, and metadata are saved to disk under `${configDir}/storage/pulsar-assistant/projects/${projectName}-${projectHash}/sessions/`. Supports loading previous sessions, replaying messages to the UI, and session deletion.
- **B-Tree Project File Structure Tracking**: File hierarchy is maintained in a balanced B-tree (`BTree`, `ProjectFileTree`) with automatic exclusion of junk directories (`node_modules`, `.git`, `dist`, `.venv`, etc.). Persisted to `tree.json` with debounced batch updates upon editor and filesystem changes, providing fast file tree context to builtin agents.
- **Improved Composer Layout**: Increased composer textarea minimum height to 150px for comfortable multi-line prompt editing.

## [0.4.0] - 2026-09-10

- The header **More** row shows a compact per-session API traffic summary for
  OpenAI-compatible agents: request count plus sent and received bytes.
- The **Tool turns** input no longer shows native number spinners and is wider.
  It now sits in the right side of the actions row together with the
  **Permissions** toggle.
- Grep tool results are compacted after the model has seen them once, so
  follow-up OpenAI-compatible API calls no longer resend the full result.

## [0.3.0] - 2026-09-10

- API agents (`type: openai`) can list available models from the provider's
  `/models` endpoint and switch the panel model from the header selector.
- `model` is read as `defaultModel`; the new canonical name is `defaultModel`.
- Optional `getModelsUrl` overrides `{baseUrl}/models` for providers that use a
  different listing endpoint.
- When the model list is unavailable, the agent status warns and the panel keeps
  using the configured exact model.
- Model descriptions from the listing are shown in the **More** panel.
- Permission prompts gain **Allow for this session**, scoped to the current
  conversation.
- Tool output collapses to a short summary for large text output and diffs
  longer than 20 lines.
- Added a per-project **Tool turns** input to override the default
  `max_turn_requests` limit.
- Builtin `git` tool is always on (no `allowCommands`): status, diff, log,
  show, branch, blame, rev-parse, ls-files, checkout, switch, add, commit.
  Mutating operations ask for permission; push/pull/fetch, reset/rebase, and
  force branch operations are rejected.
- README.md examples added.

## [0.2.0] - 2026-09-10

- API agents (`type: openai`) are called in-process. Only spawned CLIs
  (`type: acp`) use ACP stdio. There is no fake in-process ACP pipe.
- Agent config and the header picker split **API** and **ACP**. Legacy
