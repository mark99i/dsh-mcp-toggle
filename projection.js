/**
 * Pure projection unit for the MCP tool toggle.
 *
 * The unit folds ONLY existing session event types — no new event vocabulary
 * is written to any session log, so logs stay readable by any DSH build:
 *
 * - `tool/call` / `tool/ptc-dispatch` with an `mcp__…` tool name records the
 *   SERVER half of the name in `usedServers` — "these MCP servers were used
 *   in this session".
 * - `command/run` of this plugin's own `/mcp-tools` command pins
 *   `selection`: a sorted list of TOKENS (the literal `all`, configured
 *   group ids, or server names), resolved against live configuration at
 *   read time, never at fold time. The stock command executor records the
 *   invocation durably in the session log BEFORE the handler runs, so a pin
 *   survives host restarts, session resume, and compaction. Events below
 *   `inheritedEventCount` (a forked-in prefix) are ignored.
 * - Legacy arguments keep their v2 meaning: `on` pins `['all']`, `off` pins
 *   `[]`, and `toggle` flips between `[]` and `['all']` — old chats fold
 *   identically under the set model.
 * - Tokens unknown at fold time (not `all`, not a configured group, not a
 *   live server name) are dropped; an invocation whose tokens ALL drop is
 *   ignored entirely (a typo never destroys an existing pin).
 * - When the token list changes, the fold records `flip` — the previous
 *   tokens (`null` when the pin is new), the new tokens, and the pairing
 *   `commandId` — so the host handler resolves both sets and delivers the
 *   matching guidance (reference on empty→non-empty or growth, disabled
 *   notice on →empty, shrink notice on partial removal).
 *
 * The wire view is `{ servers, used, tokens?, groups?, states? }`:
 * - `servers` — per live server name, whether it is available to the chat.
 * - `used` — server names called somewhere in this session's log.
 * - `tokens` — the raw pinned token list, present only when pinned.
 * - `groups` — the configured groups (`{ id, servers }`), present only when
 *   groups are configured; the client renders its tree rows from this.
 * - `states` — per server name, the manager fleet's runtime state
 *   (`reconnecting`, `closed`, …), present only when the mounted MCP
 *   manager reports any; the client marks dead instances.
 *
 * @module dsh-mcp-toggle/projection
 */

import { z } from 'zod'

/** Model-facing namespace prefix of every MCP-bridged tool (dsh-mcp-client contract). */
export const MCP_TOOL_PREFIX = 'mcp__'

/** The `/` command name this plugin registers. */
export const COMMAND_NAME = 'mcp-tools'

/** Producer source kind of the injected MCP enable guidance message. */
export const REFERENCE_SOURCE_KIND = 'mcp-toggle/reference'

/** Producer source kind of the injected MCP-disabled notice message. */
export const DISABLED_SOURCE_KIND = 'mcp-toggle/disabled'

/** Producer source kind of the injected availability-change notice message (shrink or growth). */
export const CHANGE_SOURCE_KIND = 'mcp-toggle/change'

/** Token that grants every live MCP server, including future ones. */
const ALL_TOKEN = 'all'

const ON = 'on'
const OFF = 'off'
const TOGGLE = 'toggle'

/**
 * The server half of one `mcp__…` tool name, or undefined for non-MCP names.
 */
export function serverOfToolName(name) {
  if (typeof name !== 'string' || !name.startsWith(MCP_TOOL_PREFIX)) return undefined
  const rest = name.slice(MCP_TOOL_PREFIX.length)
  const cut = rest.indexOf('__')
  return cut === -1 ? rest : rest.slice(0, cut)
}

export function isMcpToolName(name) {
  return serverOfToolName(name) !== undefined
}

/**
 * Parse one raw command input. Legacy keywords are matched
 * case-insensitively; token lists keep each token's case and order is
 * normalized (deduped, sorted) so equivalent invocations fold identically.
 * Tokens may carry explicit prefixes: `g:<id>` names a configured group,
 * `s:<name>` a single server; unprefixed tokens keep the group-first
 * resolution.
 * @returns {{ kind: 'status' }} | {{ kind: 'toggle' }} |
 * {{ kind: 'set', tokens: string[] }} | {{ kind: 'invalid', argument: string }}
 */
export function parseCommandInput(rawInput) {
  const trimmed = typeof rawInput === 'string' ? rawInput.trim() : ''
  if (trimmed === '') return { kind: 'status' }
  const lower = trimmed.toLowerCase()
  if (lower === ON) return { kind: 'set', tokens: [ALL_TOKEN] }
  if (lower === OFF) return { kind: 'set', tokens: [] }
  if (lower === TOGGLE) return { kind: 'toggle' }
  const tokens = [...new Set(trimmed.split(',').map((token) => token.trim()).filter((token) => token !== ''))].sort()
  if (tokens.length === 0 || tokens.some((token) => !TOKEN_PATTERN.test(token))) {
    return { kind: 'invalid', argument: trimmed }
  }
  return { kind: 'set', tokens }
}

/** One pin token: `g:<group>`, `s:<server>`, a bare group/server name, or `all`. */
const TOKEN_PATTERN = /^(?:g|s):[A-Za-z0-9][A-Za-z0-9._-]*$|^[A-Za-z0-9][A-Za-z0-9._-]*$/

/** One token-list change caused by an explicit `/mcp-tools` invocation. */
const flipSchema = z.object({
  /** Previous pinned tokens; null when the pin is new. */
  from: z.array(z.string()).nullable(),
  /** The new pinned tokens. */
  to: z.array(z.string()),
  /** Pairing id of the `command/run` event that caused the change. */
  commandId: z.string().min(1),
}).strict()

const stateSchema = z.object({
  sessionId: z.string().min(1),
  inheritedEventCount: z.number().int().nonnegative(),
  usedServers: z.array(z.string()),
  /** Whether the session is a tree root (a top-level chat or an ordinary fork). */
  isTreeRoot: z.boolean(),
  selection: z.array(z.string()).optional(),
  flip: flipSchema.optional(),
}).strict()

const groupEntrySchema = z.object({
  id: z.string(),
  servers: z.array(z.string()),
}).strict()

const viewSchema = z.object({
  servers: z.record(z.string(), z.boolean()),
  used: z.array(z.string()),
  tokens: z.array(z.string()).optional(),
  groups: z.array(groupEntrySchema).optional(),
  states: z.record(z.string(), z.string()).optional(),
}).strict()

/**
 * Build the event fold for one host instance. The fold filters tokens
 * through `knownTokens` (live group ids plus server names plus `all`), so
 * the callback must reflect the configuration current at fold time.
 * @param {() => Set<string>} knownTokens - tokens the fold accepts.
 * @returns the pure, synchronous `apply(state, event)` fold.
 */
export function createToggleFold(knownTokens) {
  return function applyToggleEvent(state, event) {
    if (event.type === 'tool/call' || event.type === 'tool/ptc-dispatch') {
      const server = serverOfToolName(event.data?.name)
      if (server !== undefined && !state.usedServers.includes(server)) {
        return { ...state, usedServers: [...state.usedServers, server].sort() }
      }
      return state
    }
    if (event.type === 'command/run') {
      // A forked-in prefix belongs to the parent chat; the fork starts unselected.
      if (typeof event.seq === 'number' && event.seq < state.inheritedEventCount) return state
      const data = event.data
      if (data?.name !== COMMAND_NAME) return state
      const parsed = parseCommandInput(typeof data.args === 'string' ? data.args : '')
      if (parsed.kind === 'status' || parsed.kind === 'invalid') return state
      let next
      if (parsed.kind === 'toggle') {
        const previousOn = state.selection !== undefined
          ? state.selection.length > 0
          : state.usedServers.length > 0
        next = previousOn ? [] : [ALL_TOKEN]
      } else {
        // Unknown tokens drop; an invocation whose tokens all drop is
        // ignored entirely, so a typo never destroys an existing pin.
        next = parsed.tokens.filter((token) => knownTokens().has(token))
        if (next.length === 0 && parsed.tokens.length > 0) return state
        next = [...new Set(next)].sort()
      }
      // Repeating the same pinned tokens allocates nothing and flips nothing.
      if (state.selection !== undefined && arraysEqual(state.selection, next)) return state
      const commandId = typeof data?.commandId === 'string' && data.commandId !== ''
        ? data.commandId
        : undefined
      const flip = commandId !== undefined
        ? { from: state.selection ?? null, to: next, commandId }
        : state.flip
      return { ...state, selection: next, ...(flip === undefined ? {} : { flip }) }
    }
    return state
  }
}

function arraysEqual(left, right) {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false
  }
  return true
}

/**
 * Host callbacks the projection needs; all are live configuration reads.
 * @typedef {object} ProjectionHost
 * @property {() => Set<string>} knownTokens - accepted pin tokens.
 * @property {(tokens: string[]) => Set<string>} resolveTokens - tokens to server names.
 * @property {() => Set<string>} liveServerNames - every live MCP server.
 * @property {() => Map<string, string>} [serverStates] - per manager-fleet
 *   server, its runtime state (live read; optional for older hosts).
 * @property {() => Array<{ id: string, servers: string[] }>} groups - configured groups.
 */

/**
 * Build the projection definition for the host plugin.
 * @param {ProjectionHost} host - live configuration callbacks.
 * @returns the projection definition to pass to `ctx.sessionProjections.register`.
 */
export function createMcpToggleProjection(host) {
  const apply = createToggleFold(host.knownTokens)
  /** Single-slot view cache: the drive compares views with `Object.is`. */
  let cachedKey = ''
  let cachedView = undefined
  return {
    key: 'mcpTools',
    stateVersion: 4,
    stateSchema,
    init(header, inheritedEventCount = 0) {
      return {
        sessionId: header.id,
        inheritedEventCount,
        usedServers: [],
        // Durable and available the instant a resumed agent is announced:
        // delegation children carry `origin: 'subagent'`, top-level chats and
        // ordinary forks do not.
        isTreeRoot: header.origin !== 'subagent',
      }
    },
    apply,
    wire: {
      viewSchema,
      // Session-list summaries do not need this value; opened sessions keep it.
      summary: false,
      view(state) {
        const available = state.selection !== undefined
          ? host.resolveTokens(state.selection)
          : state.isTreeRoot
            ? new Set(state.usedServers)
            : new Set()
        const live = [...host.liveServerNames()].sort()
        const servers = {}
        for (const name of live) servers[name] = available.has(name)
        const states = typeof host.serverStates === 'function' ? host.serverStates() : new Map()
        const stateEntries = live
          .map((name) => [name, states.get(name)])
          .filter(([, value]) => typeof value === 'string' && value !== '')
        const groups = host.groups()
        const key = JSON.stringify([
          state.selection ?? null,
          live,
          [...available].sort(),
          state.usedServers,
          groups.map((group) => [group.id, group.servers]),
          stateEntries,
        ])
        if (key !== cachedKey || cachedView === undefined) {
          cachedView = {
            servers,
            used: state.usedServers,
            ...(state.selection !== undefined ? { tokens: state.selection } : {}),
            ...(groups.length > 0 ? { groups } : {}),
            ...(stateEntries.length > 0 ? { states: Object.fromEntries(stateEntries) } : {}),
          }
          cachedKey = key
        }
        return cachedView
      },
    },
  }
}
