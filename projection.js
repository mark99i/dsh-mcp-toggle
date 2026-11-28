/**
 * Pure projection unit for the MCP tool toggle.
 *
 * The unit folds ONLY existing session event types — no new event vocabulary
 * is written to any session log, so logs stay readable by any DSH build:
 *
 * - `tool/call` / `tool/ptc-dispatch` with an `mcp__…` tool name sets
 *   `mcpUsed: true` — "MCP tools were used in this session".
 * - `command/run` of this plugin's own `/mcp-tools` command sets `selection`:
 *   the stock command executor records the invocation (with its `on`/`off`/
 *   `toggle` argument and pairing `commandId`) durably in the session log
 *   BEFORE the handler runs, so an explicit toggle is pinned to the chat and
 *   survives host restarts, session resume, and compaction (the event is a
 *   log-only append, never a surface node). Events below
 *   `inheritedEventCount` (a forked-in prefix) are ignored, so a forked chat
 *   starts without an inherited selection.
 * - When such an invocation changes the EFFECTIVE availability (`selection`
 *   ?? the usage-derived default), the fold records `flip` — the new value
 *   plus the invocation's `commandId` — so the host handler delivers the
 *   matching guidance on every off→on transition (the MCP reference or the
 *   configured-file fallback notice) and an unavailability notice on every
 *   on→off transition. Matching by `commandId` keeps older flips inert.
 *
 * The wire view is `{ available, used }`:
 * - `used` — MCP tools were called somewhere in this session's log.
 * - `available` — the chat's pinned selection when present, otherwise
 *   `mcpUsedInTree(sessionId)` supplied by the host plugin (the session
 *   default: "used in this session, root or live subagents" → on).
 *
 * @module dsh-mcp-toggle/projection
 */

import { z } from 'zod'

/** Model-facing namespace prefix of every MCP-bridged tool (dsh-mcp-client contract). */
export const MCP_TOOL_PREFIX = 'mcp__'

/** The `/` command name this plugin registers (no builtin collision). */
export const COMMAND_NAME = 'mcp-tools'

/** Producer source kind of the injected MCP enable guidance message. */
export const REFERENCE_SOURCE_KIND = 'mcp-toggle/reference'

/** Producer source kind of the injected MCP-disabled notice message. */
export const DISABLED_SOURCE_KIND = 'mcp-toggle/disabled'

/** Selection arguments the fold understands. */
const ON = 'on'
const OFF = 'off'
const TOGGLE = 'toggle'

/**
 * Whether one tool-call event name counts as MCP usage.
 * @param {unknown} name - the `name` field of a `tool/call` / `tool/ptc-dispatch` event.
 * @returns {boolean} true for `mcp__…` names.
 */
export function isMcpToolName(name) {
  return typeof name === 'string' && name.startsWith(MCP_TOOL_PREFIX)
}

/**
 * Normalize one recorded command argument.
 * @param {unknown} args - the `args` field of a `command/run` event.
 * @returns {string} the trimmed lowercase argument, or `''`.
 */
export function normalizeCommandArgument(args) {
  return typeof args === 'string' ? args.trim().toLowerCase() : ''
}

/** One effective-availability change caused by an explicit `/mcp-tools` invocation. */
const flipSchema = z.object({
  /** The effective availability after the change. */
  to: z.boolean(),
  /** Pairing id of the `command/run` event that caused the change. */
  commandId: z.string().min(1),
}).strict()

const stateSchema = z.object({
  sessionId: z.string().min(1),
  inheritedEventCount: z.number().int().nonnegative(),
  mcpUsed: z.boolean(),
  selection: z.boolean().optional(),
  flip: flipSchema.optional(),
}).strict()

const viewSchema = z.object({
  available: z.boolean(),
  used: z.boolean(),
}).strict()

/**
 * Apply one committed session event. Pure and synchronous; returns the same
 * reference for events the unit ignores.
 * @param {import('./projection.js').McpToggleState} state - state covering all prior events.
 * @param {{ type: string, seq?: number, data?: unknown }} event - the next committed session event.
 * @returns {import('./projection.js').McpToggleState} the next state.
 */
export function applyToggleEvent(state, event) {
  if (event.type === 'tool/call' || event.type === 'tool/ptc-dispatch') {
    const data = event.data
    if (state.mcpUsed !== true && isMcpToolName(data?.name)) {
      return { ...state, mcpUsed: true }
    }
    return state
  }
  if (event.type === 'command/run') {
    // A forked-in prefix belongs to the parent chat; the fork starts unselected.
    if (typeof event.seq === 'number' && event.seq < state.inheritedEventCount) return state
    const data = event.data
    if (data?.name !== COMMAND_NAME) return state
    const argument = normalizeCommandArgument(data.args)
    if (argument !== ON && argument !== OFF && argument !== TOGGLE) {
      // A status invocation or an invalid argument records no selection.
      return state
    }
    const commandId = typeof data?.commandId === 'string' && data.commandId !== ''
      ? data.commandId
      : undefined
    // Effective availability before this invocation: the pinned selection,
    // else the usage-derived default.
    const previous = state.selection ?? state.mcpUsed
    const next = argument === TOGGLE ? !previous : argument === ON
    // Repeating the same pinned value allocates nothing and flips nothing.
    if (state.selection === next) return state
    // A flip is recorded only when the EFFECTIVE value changed, and only when
    // the pairing id is usable; otherwise the previous flip stays inert.
    const flip = next !== previous && commandId !== undefined
      ? { to: next, commandId }
      : state.flip
    return { ...state, selection: next, ...(flip === undefined ? {} : { flip }) }
  }
  return state
}

/**
 * Build the projection definition for the host plugin.
 * @param {(sessionId: string) => boolean} mcpUsedInTree - resolves the
 * session-derived default for one root session id (usage in the root log or
 * any live subagent's log).
 * @returns the projection definition to pass to `ctx.sessionProjections.register`.
 */
export function createMcpToggleProjection(mcpUsedInTree) {
  /** Single-slot view cache: the drive compares views with `Object.is`. */
  let cachedKey = ''
  let cachedView = undefined
  return {
    key: 'mcpTools',
    stateVersion: 2,
    stateSchema,
    init(header, inheritedEventCount = 0) {
      return { sessionId: header.id, inheritedEventCount, mcpUsed: false }
    },
    apply: applyToggleEvent,
    wire: {
      viewSchema,
      // Session-list summaries do not need this value; opened sessions keep it.
      summary: false,
      view(state) {
        const available = state.selection !== undefined
          ? state.selection
          : mcpUsedInTree(state.sessionId) === true
        const key = `${state.sessionId}\u0000${available ? 1 : 0}\u0000${state.mcpUsed ? 1 : 0}`
        if (key !== cachedKey || cachedView === undefined) {
          cachedView = { available, used: state.mcpUsed === true }
          cachedKey = key
        }
        return cachedView
      },
    },
  }
}
