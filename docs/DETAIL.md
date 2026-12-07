# MCP tools toggle

A per-session switch, placed in the model/reasoning menu next to the Agent
Teams switch, that controls whether MCP server tools (`mcp__…`) are offered
to the model in this session. The same control is available as the
`/mcp-tools` session command.

## What it does

- **Default value, derived from the session**: the set of MCP servers whose
  tools were used in this session (any `tool/call` or programmatic
  `tool/ptc-dispatch` with an `mcp__…` name, in the root session or any
  live subagent of its tree). A brand-new chat therefore starts with
  nothing available; a chat that used w10x64 defaults to exactly w10x64.
- **An explicit choice is pinned to the receiving chat** as a sorted list
  of TOKENS (`all`, configured group ids, or server names): the
  `/mcp-tools` invocation is durably recorded by the stock command
  executor as a `command/run` event in the receiving session's log, and
  this plugin derives the selection from that log. The pin survives host
  restarts, session resume, page reloads, and compaction. Tokens resolve
  against live configuration AT READ TIME (`all` → every live server, a
  group id → its current servers), so regrouping updates meaning on the
  next fold; unknown tokens drop at fold time (a typo never unpins), and
  legacy v2 arguments fold identically (`on` → `['all']`, `off` → `[]`,
  `toggle` → between them).
- **Per-chat authority, no inheritance, no ceiling**: a chat's availability
  is its own pinned token list, else — for the tree ROOT only — its own
  usage-derived default. Teammates never inherit the lead's pin or usage: an
  unpinned teammate holds nothing until a grant pins servers into its own
  session (the lead tool, the user's model-menu cell, or `/mcp-tools` in
  that chat). A teammate may therefore hold servers its lead does not — but
  only through an explicit grant.
- **Device groups (config)**: `groups: [{ id, servers, leadGrantable,
  referencePath }]`. Group ids are the command/tool tokens; a group with
  `leadGrantable: false` (and every server outside lead-grantable groups)
  is user-only: the `mcp_availability` tool refuses to grant it, the user
  still can. A group's optional `referencePath` overrides the global
  reference file when that group's token is granted.
- **While off**, every `mcp__…` tool registration is hidden from that agent
  (via the stock `tools.restrict()` mechanism). The tool declarations then
  leave that agent's LLM request `tools` array, so they stop consuming
  prompt tokens; existing session history is untouched. When a hidden MCP
  server reconnects or changes its tool list, the restriction is re-applied
  automatically.
- **While on**, behavior is identical to a profile without this plugin.

## Usage

- Model/reasoning menu: an "MCP tools: <current> ▸" cell next to the Agent
  Teams switch drills into an option list styled like the menu's own
  model/effort rows — radio rows with a check glyph on the row matching the
  current pin, section headings (All, groups, servers), All and Off first.
  Picking a row settles as `/mcp-tools <token>` through the commands
  Remote, then the list collapses back to the cell.
- Composer: bare `/mcp-tools` (typed or picked from the slash menu) opens
  the shell's native popupSelect — the same picker the model and permission
  commands use, mobile-friendly, with local search. Rows: All, Off, every
  configured group (detail lists its servers), and every single server,
  built from the `mcpTools` projection view; the row matching the current
  pin is marked active. Picking a row settles through the session's command
  face as `/mcp-tools <token>`, so the pin, guidance injections, and
  localized result text all reuse the host command. Combined sets stay
  available through the argued command (`/mcp-tools w-latest,w10x64`).
- Command (any session of a tree, typed in that chat's composer):
  `/mcp-tools on`, `/mcp-tools off`, `/mcp-tools toggle`,
  `/mcp-tools <g:group,s:server,...>` (a comma-separated token list, where `g:` names a group and `s:` a server explicitly; unprefixed tokens keep group-first resolution), or
  `/mcp-tools` to print the current state. Every invocation lands in that
  session's audit trail as the stock `command/run`/`command/done` pair.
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
  to turn them back on (the model-menu rows or the `/mcp-tools on`
  command) when a task needs them. Delivered on every transition to the
  empty set; a no-op disable delivers nothing.
- **non-empty→non-empty set change, either direction** — a detailed change
  notice naming what is no longer available (declarations left the
  request, history untouched), what is newly available, what remains, and
  whom to ask (the user for a root chat, the lead for a teammate); when
  servers were added, the MCP usage reference for them rides the same
  message, so the model reads the rules before using the new servers.
  Delivered for changes made through the command, the lead tool, or the
  menu rows alike; a no-op change delivers nothing.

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

- Group pins re-resolve on every read: regrouping servers inside a
  surviving group id updates old pins on the next fold, while renaming or
  deleting a group id drops those tokens (the chats fall back to the
  usage-derived default; a downgrade to the v2 plugin ignores token-form
  pins the same graceful way).
- A token naming a server that is not currently live simply grants nothing
  until that server appears (pre-granting works); an all-unknown token
  list is ignored entirely, so a typo never unpins a chat.
- Dev-only test mode: a `TEST_MODE` constant in the host module
  substitutes built-in `TEST_GROUPS` for the configured groups at
  config-read time; flip it and reload the plugin to test group scenarios
  without touching the profile configuration.
- Group ids must match `^[A-Za-z0-9][A-Za-z0-9._-]*# MCP tools toggle

A per-session switch, placed in the model/reasoning menu next to the Agent
Teams switch, that controls whether MCP server tools (`mcp__…`) are offered
to the model in this session. The same control is available as the
`/mcp-tools` session command.

## What it does

- **Default value, derived from the session**: the set of MCP servers whose
  tools were used in this session (any `tool/call` or programmatic
  `tool/ptc-dispatch` with an `mcp__…` name, in the root session or any
  live subagent of its tree). A brand-new chat therefore starts with
  nothing available; a chat that used w10x64 defaults to exactly w10x64.
- **An explicit choice is pinned to the receiving chat** as a sorted list
  of TOKENS (`all`, configured group ids, or server names): the
  `/mcp-tools` invocation is durably recorded by the stock command
  executor as a `command/run` event in the receiving session's log, and
  this plugin derives the selection from that log. The pin survives host
  restarts, session resume, page reloads, and compaction. Tokens resolve
  against live configuration AT READ TIME (`all` → every live server, a
  group id → its current servers), so regrouping updates meaning on the
  next fold; unknown tokens drop at fold time (a typo never unpins), and
  legacy v2 arguments fold identically (`on` → `['all']`, `off` → `[]`,
  `toggle` → between them).
- **Per-chat authority, no inheritance, no ceiling**: a chat's availability
  is its own pinned token list, else — for the tree ROOT only — its own
  usage-derived default. Teammates never inherit the lead's pin or usage: an
  unpinned teammate holds nothing until a grant pins servers into its own
  session (the lead tool, the user's model-menu cell, or `/mcp-tools` in
  that chat). A teammate may therefore hold servers its lead does not — but
  only through an explicit grant.
- **Device groups (config)**: `groups: [{ id, servers, leadGrantable,
  referencePath }]`. Group ids are the command/tool tokens; a group with
  `leadGrantable: false` (and every server outside lead-grantable groups)
  is user-only: the `mcp_availability` tool refuses to grant it, the user
  still can. A group's optional `referencePath` overrides the global
  reference file when that group's token is granted.
- **While off**, every `mcp__…` tool registration is hidden from that agent
  (via the stock `tools.restrict()` mechanism). The tool declarations then
  leave that agent's LLM request `tools` array, so they stop consuming
  prompt tokens; existing session history is untouched. When a hidden MCP
  server reconnects or changes its tool list, the restriction is re-applied
  automatically.
- **While on**, behavior is identical to a profile without this plugin.

## Usage

- Model menu: the **MCP tools** rows next to *Enable agent teamwork* — a
  tri-state checkbox tree (All, configured groups, ungrouped servers) with
  groups from the configuration and servers from the live registry.
  Clicking a row adds or removes that row's servers from the chat's pin;
  a result that exactly matches one group keeps that group's token (so a
  group's own reference file still applies).
- Command (any session of a tree, typed in that chat's composer):
  `/mcp-tools on`, `/mcp-tools off`, `/mcp-tools toggle`,
  `/mcp-tools <group,server,...>` (a comma-separated token list), or
  `/mcp-tools` to print the current state. Every invocation lands in that
  session's audit trail as the stock `command/run`/`command/done` pair.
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
  to turn them back on (the model-menu rows or the `/mcp-tools on`
  command) when a task needs them. Delivered on every transition to the
  empty set; a no-op disable delivers nothing.
- **non-empty→non-empty set change, either direction** — a detailed change
  notice naming what is no longer available (declarations left the
  request, history untouched), what is newly available, what remains, and
  whom to ask (the user for a root chat, the lead for a teammate); when
  servers were added, the MCP usage reference for them rides the same
  message, so the model reads the rules before using the new servers.
  Delivered for changes made through the command, the lead tool, or the
  menu rows alike; a no-op change delivers nothing.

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

 and are matched
  case-sensitively, like server names.
- A forked chat ignores selection pins inside the forked-in prefix (the
  fork starts unpinned, like a new chat); when the fork runs as the tree
  root, MCP usage inside the inherited prefix still counts toward its
  usage-derived default.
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

- **Dead-row marking**: the window lists manager-fleet
  servers whose instance state is `reconnecting`, `closed`, or `failed`
  in the theme's error color (a group row reddens when ALL its servers are
  dead). Because the projection view re-derives only on session events, its
  `states` field can lag; opening the window makes one backend request
  (`remote.session.projections`) that re-derives the view live on the host,
  and the fresh states apply lazily when the response arrives. Stateless
  streamable-http servers can hold a stale `connected` after dying (no
  persistent channel, failed calls do not demote the status) — those stay
  unmarked until a grant's probe catches them.
- **Rebuilt scopes re-restrict** (three layers): (1) an
  `agent/disposed` listener cleans the agent's restriction-book entry the
  moment its scope dies — nothing else is guaranteed to fire between a
  disposal and the agent's reappearance; (2) book entries carry the agent
  OBJECT they were created for, and the reconciler skips only when both
  the deny key and the identity match — a cold resume (a disposed teammate
  woken by any message; a context-reset tool does exactly this) rebuilds
  the agent under the same id, and the stale entry's disposer belongs to
  the dead scope; (3) a scoped `agent/pre-step` listener (registered on
  each agent's own context, so it dies with the scope) re-checks every
  agent before each model step. Without these, the rebuilt scope would
  resolve the full tool registry on its next request — leaking every
  `mcp__` tool the chat's effective set excludes. Compute failures inside
  the reconciler are caught and logged, never crashing the listener
  chain.
- **Root-only usage default, no inheritance**: only the tree ROOT falls
  back to usage (its OWN session usage — never other members'). A teammate
  without its own pin holds nothing: a grant to a teammate (and the
  teammate's use of it) never defaults the lead, a sibling, or a later
  teammate on. Every server a teammate may use is granted explicitly into
  its session.
- **Deterministic sets on the first pass after a wake**: the root/child
  classification comes from the Session HEADER (`origin: 'subagent'` for a
  delegation child; absent for a top-level chat or an ordinary fork) and is
  stored in the projection state, so it is correct the instant a resumed
  agent is announced. The subagents manager has NOT registered the
  activation at `agent/created`, so any manager-based root lookup fails for
  every wake; asking it there (and swallowing the failure as "this agent is
  its own root") previously fell through to the agent's own usage and
  recomputed a DIFFERENT tool set for the first request after each wake —
  the whole registry leaked for one request, then the pre-step healing
  restricted the next. That is not only a leak: every flip rewrites the
  request's tool list and invalidates the provider prompt cache.
- **Fail-closed as the last resort only**: the projection state read used
  for the availability computation is strict; if it ever fails, the plugin
  denies EVERY live MCP tool for that pass (never a partially wrong set),
  and the next readable pass restores the true set. With the header-derived
  classification this path does not fire on normal resumes.
- **Grant recovery**: every transition's RESULTING set — not only its
  additions, so a server kept or re-pinned by the grant is covered too —
  is checked against the mounted MCP manager (when present). A
  manager-held server in a recoverable state (`reconnecting`, `closed`,
  `failed`) is restarted outright; a server claiming `connected` is
  verified by a lightweight probe (a fresh initialize that never touches
  the live instance) first, because STATELESS streamable-http servers can
  hold a stale `connected` long after the process died — there is no
  persistent channel to break, and failed calls do not demote the status,
  so a zombie answers every call with a connect timeout until something
  probes it. The probe's failure triggers the restart; only
  manager-owned instances are touched (patch-row instances are skipped
  silently), the calls are fire-and-forget, and failures are logged.
- **Manager-optional degradation**: without `dsh-mcp-manager` the plugin
  is a pure availability toggle. Server names come only from live tool
  registrations (a budget-exhausted server whose tools were removed
  becomes unnamed: it leaves the menu and cannot be granted), `states` is
  always empty (no red rows), and grant recovery is skipped entirely — a
  dead server returns only through its own reconnect budget, a patch
  edit, or a DSH restart. Pins, groups, restrictions, the lead tool, the
  UI window, and all notices are unaffected. Conversely, while the
  manager is mounted its fleet keeps dead servers NAMEABLE: their menu
  rows stay present (red) and grants targeting them recover them.
