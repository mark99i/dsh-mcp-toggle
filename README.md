# dsh-mcp-toggle

Per-session MCP tool availability toggle for DeepSeek Harness: an
**"MCP tools"** switch in the model/reasoning menu (next to "Enable agent
teamwork"), the `/mcp-tools` session command, and a lead-facing
**`mcp_availability`** tool (read or set) for teammate (subagent) chats,
which have no model menu.

- **Default value** is derived from the session itself: the set of MCP
  servers whose tools (`mcp__…`) were used in it — a brand-new chat starts
  with nothing available. For a tree the default is the ROOT's own usage:
  a grant to a teammate (and the teammate's use of it) never defaults the
  lead or a sibling on — explicit grants stay explicit.
- **An explicit toggle is pinned to the chat**: every `/mcp-tools`
  invocation is durably recorded by the stock command executor as a
  `command/run` event in the receiving session's log, and the value is
  derived from that log — it survives host restarts, session resume, page
  reloads, and compaction.
- **Device groups** (config): declare named groups of MCP servers, e.g.
  `w-latest: [w10x64, w11x64]`, optionally with `leadGrantable: false`
  (user-only) and a per-group `referencePath`. The model/reasoning menu
  (next to the Agent Teams switch) gains an "MCP tools: <current> ▸" cell
  that opens a **separate anchored multi-select window** styled like the
  menu's own surfaces — All, Off, every configured group, and every single
  server as check rows (clicks accumulate: a group row adds its servers, a
  server row adds itself; a partially covered group shows a dash) — and
  the bare `/mcp-tools` command opens the shell's native selection popup
  (the same picker the model command uses, with search). One pick grants a
  whole group or exactly one device; the lead tool accepts group ids
  and/or server names as tokens. Without groups, servers are still
  individually toggleable, and nothing is grantable by the lead tool
  (ungrouped servers are user-only by design).
- **Per-chat authority, no inheritance, no ceiling**: each chat's
  availability is its own pinned token list, else — for the tree ROOT only —
  its own usage-derived default. Teammates never inherit the lead's pin or
  usage: an unpinned teammate starts with nothing, and every server it may
  use is granted explicitly into its own session (the lead tool, the user's
  model-menu cell, or `/mcp-tools` in that chat). The lead may hold fewer
  servers than a teammate, and can read or set any teammate through the
  `mcp_availability {session, allow?}` tool (`allow` is the replacement list
  of group ids and/or server names; omit it to read; writes are lead-only,
  limited to lead-grantable groups, and the lead may not target itself — its
  own availability is user-controlled). A teammate may call the tool only for
  itself, without `allow`, to read its own status; the reply tells it to ask
  the lead.
- While off, MCP tool declarations leave that agent's request `tools` array
  and stop consuming prompt tokens (via the stock `tools.restrict()`
  mechanism).

- **referencePath setting**: a workspace markdown file (e.g.
  windows-mcp-handover.md) injected into the dialogue on **every off→on
  transition** of the MCP toggle in a chat — a re-enable after a disable is
  reminded again, while a no-op enable (already on) delivers nothing. When
  no file is configured or it cannot be read, a notice is injected instead:
  MCP tools are enabled; read the usage reference required by the workspace
  rules (AGENTS.md).
- **Turning MCP tools off injects a short notice** into the dialogue that
  the tools are no longer available to the model in this session — and,
  since only the user can re-enable them, that the model must ask the user
  (the model-menu switch or `/mcp-tools on`) when a task needs them. On
  every on→off transition.

- **Health and recovery with `dsh-mcp-manager`** (optional, but
  recommended): when the profile mounts the MCP manager, dead fleet
  servers stay nameable and grantable — their row in the window turns
  red for `reconnecting` / `closed` / `failed` (fresh statuses are
  fetched from the host every time the window opens), and every grant
  covering a manager-held server recovers it: recoverable states are
  restarted outright, while a server claiming `connected` is verified by
  a lightweight probe first — stateless streamable-http servers can hold
  a stale `connected` long after the process died, and that probe is what
  catches them. Without the manager the plugin degrades gracefully to a
  pure availability toggle: no red rows, no restart-on-grant, and a
  budget-exhausted server (its tools removed from the registry) leaves
  the menu until it reconnects on its own.
- **Restrictions survive scope rebuilds**: an agent's deny set is
  re-established the moment its scope is rebuilt — a disposed teammate
  cold-resumed by any wake message (a context-reset tool does exactly
  this) gets its MCP restriction re-applied before its next model
  request, so a rebuilt scope can never leak `mcp__` tools the chat's
  effective set excludes.

Injections ride transitions only — never every request — and are live
command-time effects: restarts, resume, and forks replay nothing. Each
injected message rides a `<system-reminder>` frame (the harness's own
convention for system guidance on a user-role message) and renders in the
chat as a collapsed context row, not a user bubble.

Command (any session of a tree, in its own composer): `/mcp-tools on|off|toggle`
(bare invocation prints the state); the lead tool is
`mcp_availability {session, allow?}`. Result text is localized to the
user's UI language (8 languages; English when no preference is set).

Install: **Plugins → Add plugin** and paste
`https://github.com/mark99i/dsh-mcp-toggle` — or, in the Discover tab
(requires the plugin-market bundle), add the index source
`https://raw.githubusercontent.com/mark99i/dsh-mcp-toggle/main/market/index.json`
and install from there. The package declares its runtime dependencies
(`@deepseek-ai/schemastery`, `zod`), so a plugin install pulls them
automatically; for a local folder (link) install, run `pnpm install` once
inside the checkout — Node resolves a symlinked package's dependencies from
its real path. Details in [docs/DETAIL.md](docs/DETAIL.md); русский
краткий обзор — [README.ru.md](README.ru.md).

**Tested with:** DSH **0.2.2-rc.5** and **0.3.0-rc.2**. No DSH version is
required (`engines.dsh: "*"`): DSH 0.3 replaced the tool-registry listing
API (`ctx.tools.definitions()` → `ctx.tools.names()`), and the plugin
feature-detects whichever is present, so the same build runs on the 0.2
and 0.3 tool registries and both UI generations. Runtime dependencies
(`@deepseek-ai/schemastery`, `zod`) are declared as caret ranges and
resolved from the plugin's own `node_modules` (not tied to the host's
copies). Note for in-place upgrades of a **local link** install on a
running 0.2 host: Node caches the resolved dependency paths per importing
module, so if `pnpm install` replaces old `.pnpm/…@old` directories while
DSH is running, reloading the row fails with `ERR_MODULE_NOT_FOUND` until
DSH is restarted (or the old paths are aliased to the new ones).
Installing via the Plugins page / market (immutable versions) does not
hit this.

Tests: `npm test` (pure projection logic + a host-side integration run on a
fake cordis context; no network, no running DSH).
