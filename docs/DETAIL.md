# MCP tools toggle

A per-session switch, placed in the model/reasoning menu next to the Agent
Teams switch, that controls whether MCP server tools (`mcp__…`) are offered
to the model in this session. The same control is available as the
`/mcp-tools` session command.

## What it does

- **Default value, derived from the session**: the switch is **on** when MCP
  tools were used in this session (any `tool/call` or programmatic
  `tool/ptc-dispatch` whose tool name starts with `mcp__`, in the root
  session or any live subagent of its tree), and **off** when they were not.
  A brand-new chat therefore starts **off**.
- **An explicit toggle is pinned to the receiving chat**: the `/mcp-tools`
  invocation is durably recorded by the stock command executor as a
  `command/run` event in the receiving session's log, and this plugin
  derives the selection from that log. The pin survives host restarts,
  session resume, page reloads, and compaction (the event is a log-only
  append, never a surface node).
- **Per-agent effective value with inheritance and no ceiling**: each
  agent's availability is its own pinned selection, else the pinned
  selection of its tree's root (teammates inherit the lead's choice until
  they pin their own), else the usage-derived tree default. A teammate may
  therefore be enabled while its lead stays disabled.
- **While off**, every `mcp__…` tool registration is hidden from that agent
  (via the stock `tools.restrict()` mechanism). The tool declarations then
  leave that agent's LLM request `tools` array, so they stop consuming
  prompt tokens; existing session history is untouched. When a hidden MCP
  server reconnects or changes its tool list, the restriction is re-applied
  automatically.
- **While on**, behavior is identical to a profile without this plugin.

## Usage

- Model menu: toggle **MCP tools** next to *Enable agent teamwork*.
- Command (any session of a tree, typed in that chat's composer):
  `/mcp-tools on`, `/mcp-tools off`, `/mcp-tools toggle`, or `/mcp-tools`
  to print the current state — the receiving session's own value. Every
  invocation lands in that session's audit trail as the stock
  `command/run`/`command/done` pair.
- **Lead tool** (teammate chats have no model menu):
  `mcp_availability {session, on?}` — read or set MCP availability for one
  teammate session of the caller's tree, by teammate name or session id.
  Only the lead (root) session of a tree may call it; the target must be a
  live member of that tree, never the lead itself — the lead's own availability is user-controlled, and the tool refuses self-targets (the refusal reports the lead's current value). A teammate may call the tool only for itself, without `on`: it gets its own status plus the instruction to ask the lead to enable; writes and other-session reads by teammates are refused. A set runs
  the same stock `/mcp-tools` command against the target, so the pin is
  durable, the guidance injection fires in the teammate's dialogue, and
  the result text is localized like the command's; a read (omit `on`) is a
  pure getter that computes the localized status line without recording
  anything in the target's log (the tool call itself is audited in the
  caller's log as usual).
- Result text (command and tool) is localized to the user's UI language
  (the stock `locale` preference row, read live through the settings
  service; English when no preference is set), and the durable
  `command/done` record stores it in that language at execution time.

## Settings

- `referencePath` (default `""`): a markdown file from the workspace,
  resolved against the session's working directory (or absolute), injected
  into the dialogue on every **off→on transition** of the MCP toggle in a
  chat. Empty disables the file (a fallback notice is injected instead).
- `maxReferenceBytes` (default 262144): the injected file's size limit.

Guidance injections ride the effective-value transitions, never every
request, and are delivered through the stock `agent.inject()` context
mechanism (logged as `agent/inbox/spliced`, entering the next admitted
step as a user message). Each injected message is wrapped in a complete
`<system-reminder>` frame — the same convention the harness uses for
AGENTS.md baselines and runtime-context snapshots, so the model reads it
as producer-supplied system guidance rather than user speech — and its
source declares the chat's `notice` context form with a one-line summary,
so the chat renders it as a collapsed context row (a literal closing
`</system-reminder>` inside reference-file content is escaped and cannot
break the frame):

- **off→on** — the MCP guidance: with a readable `referencePath`, the
  file's content wrapped as the session's MCP reference; with no file
  configured, or one that cannot be read (missing, over the size limit,
  empty), a short notice stating that MCP tools are enabled and that their
  usage reference must be read according to this workspace's rules (for
  example the workspace's AGENTS.md or the MCP handover document it
  names). A read failure is additionally reported in the command's result
  text and logged. Delivered on every off→on transition, so a re-enable
  after a disable is reminded again (and a still-unreadable file is
  re-attempted and reported each time); a no-op enable (already on)
  delivers nothing.
- **on→off** — a short notice that MCP tools are no longer available to
  the model in this session: `mcp__` declarations left the request and
  stopped consuming prompt tokens, existing history is untouched, and —
  because only the user can re-enable them — the model must ask the user
  to turn them back on (the model-menu switch or the `/mcp-tools on`
  command) when a task needs them. Delivered on every on→off transition;
  a no-op disable delivers nothing.

Injections are live command-time side effects of the single command
handler shared by the model-menu switch and the composer: host restarts,
session resume, and forks replay nothing. Sessions that are on purely by
the usage-derived default (no explicit toggle) never trigger a delivery.

## How it works (mechanisms)

- Session projection `mcpTools` folds only stock session events
  (`tool/call`, `tool/ptc-dispatch`, `command/run`); no new event types are
  written to any session log, so logs stay readable by any DSH build. When
  a `/mcp-tools` invocation changes the effective availability, the fold
  records the transition (`flip`: new value + the invocation's pairing
  `commandId`), which the command handler matches to deliver the guidance.
- The wire view `{ available, used }` reaches the client through the
  standard session snapshot machinery; the menu switch reads it via
  `useProjection`.
- The client module registers into the `conversation.input.model.options`
  slot and calls the stock `remote.commands.execute` API against the root
  session; it adds no new Remote namespace.
- Restriction reconciliation listens to `agent/created`, `tools/change`,
  and the projection change feed, with a re-entrancy latch because
  `tools.restrict()` synchronously emits `tools/change` itself.

## Edge behavior

- A forked chat ignores selection pins inside the forked-in prefix (the
  fork starts unpinned, like a new chat), while inherited MCP usage still
  counts toward the usage-derived default.
- `/mcp-tools` works in any session of a tree; its `command/run` pins the
  receiving session's own log, so a teammate chat changes only that
  teammate.
- The lead tool refuses non-root callers, targets outside the caller's
  tree, and unknown teammate names; it resolves teammate names through the
  stock subagent name resolution.
- Subagent MCP usage counts toward the root's default only while those
  subagents are live in the tree (their tool calls live in their own logs).
- MCP resource tools (`list_mcp_resources`, `list_mcp_resource_templates`,
  `read_mcp_resource`) are registered by the separate `mcp-resources`
  plugin without the `mcp__` prefix, so this toggle never hides them (and
  their presence depends on that plugin's own row, not on this toggle).
- Toggling changes the request's tool list, which may affect prompt-cache
  reuse for the next request — the same tradeoff as any tool-set change.
