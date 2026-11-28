# dsh-mcp-toggle

Per-session MCP tool availability toggle for DeepSeek Harness: an
**"MCP tools"** switch in the model/reasoning menu (next to "Enable agent
teamwork"), the `/mcp-tools` session command, and a lead-facing
**`mcp_availability`** tool (read or set) for teammate (subagent) chats,
which have no model menu.

- **Default value** is derived from the session itself: on when MCP tools
  (`mcp__…`) were used in it, off otherwise — a brand-new chat starts off.
- **An explicit toggle is pinned to the chat**: every `/mcp-tools`
  invocation is durably recorded by the stock command executor as a
  `command/run` event in the receiving session's log, and the value is
  derived from that log — it survives host restarts, session resume, page
  reloads, and compaction.
- **Per-agent values with inheritance and no ceiling**: each agent's
  availability is its own pin, else the lead's pin (teammates inherit the
  lead's choice until overridden), else the usage-derived default. The lead
  may keep MCP off for itself while teammates have it on — and can read or
  flip any teammate through the `mcp_availability {session, on?}` tool
  (teammate name or session id; omit `on` to read the status; writes are
  lead-only, and the lead may not target itself — its own availability is
  user-controlled). A teammate may call the tool only for itself, without
  `on`, to read its own status; the reply tells it to ask the lead to
  enable. A teammate chat
  can also run `/mcp-tools` in its own composer.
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

Injections ride transitions only — never every request — and are live
command-time effects: restarts, resume, and forks replay nothing. Each
injected message rides a `<system-reminder>` frame (the harness's own
convention for system guidance on a user-role message) and renders in the
chat as a collapsed context row, not a user bubble.

Command (any session of a tree, in its own composer): `/mcp-tools on|off|toggle`
(bare invocation prints the state); the lead tool is
`mcp_availability {session, on?}`. Result text is localized to the
user's UI language (8 languages; English when no preference is set).

Install: **Plugins → Add plugin** and paste
`https://github.com/mark99i/dsh-mcp-toggle` — or, in the Discover tab
(requires the plugin-market bundle), add the index source
`https://raw.githubusercontent.com/mark99i/dsh-mcp-toggle/main/market/index.json`
and install from there. Details in [docs/DETAIL.md](docs/DETAIL.md); русский
краткий обзор — [README.ru.md](README.ru.md).

Tests: `npm test` (pure projection logic + a host-side integration run on a
fake cordis context; no network, no running DSH).
