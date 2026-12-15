/**
 * dsh-mcp-toggle: per-session MCP tool availability toggle.
 *
 * Adds a switch next to the Agent Teams switch in the model/reasoning menu,
 * a `/mcp-tools` session command, and a lead-facing `mcp_availability`
 * tool (read or set) for teammate (subagent) sessions, which have no model
 * menu.
 *
 * - Default (no explicit selection recorded): ON when MCP tools (`mcp__…`)
 *   were used in this session (root log or any live subagent's log), OFF
 *   otherwise — so a brand-new chat starts OFF.
 * - An explicit toggle is PINNED TO THE CHAT: the `/mcp-tools` invocation is
 *   durably recorded by the stock command executor as a `command/run` event
 *   in the RECEIVING session's log, and this plugin derives the selection
 *   from that log. The pin survives host restarts, session resume, and
 *   compaction (the event is a log-only append, never a surface node). A
 *   forked chat starts without the parent's selection (the forked-in prefix
 *   is ignored).
 * - PER-AGENT effective value with inheritance and NO ceiling: each agent's
 *   availability is its own pinned selection, else the pinned selection of
 *   its tree's root (teammates inherit the lead's choice until overridden),
 *   else the usage-derived tree default. A teammate may therefore be enabled
 *   while its lead stays disabled. Any session of a tree may run the command
 *   in its own chat; the lead may also read or flip a teammate through the
 *   `mcp_availability` tool (a set runs the same stock command against the
 *   target session — one implementation, durable pins either way; a read
 *   computes the status line without recording anything).
 *
 * While the effective value is off, every `mcp__…` tool registration is
 * hidden from that agent through `agent.ctx.tools.restrict()`, so the tool
 * declarations leave the LLM request's `tools` array and stop consuming
 * prompt tokens. Restrictions are re-applied whenever the global tool
 * registry changes (MCP server connect/re-sync), a new agent joins the
 * tree, or the projection view changes (a recorded toggle).
 *
 * When a grant makes servers newly available, the plugin also asks the
 * mounted MCP manager (when present) to restart any of them held in a
 * recoverable state (reconnecting/closed/failed) — a server whose reconnect
 * budget ran out would otherwise stay toolless despite the grant. Only
 * manager-owned instances are touched; failures never break the command.
 * Guidance injections ride the EFFECTIVE-VALUE TRANSITIONS, not every
 * request: the projection fold records, for the `/mcp-tools` invocation
 * that changed the effective availability, a `flip` naming the command,
 * and the command handler (the single writer, shared by the model-menu
 * switch, the composer, and the lead tool) delivers through
 * `agent.inject()` (logged as `agent/inbox/spliced`, entering the next
 * admitted step as a user message):
 *
 * - off→on — the MCP guidance: with `referencePath` configured and
 *   readable, that markdown file's content; otherwise a notice that MCP
 *   tools are enabled and their usage reference must be read according to
 *   this workspace's rules. Delivered on EVERY off→on transition, so a
 *   re-enable after a disable is reminded again; a no-op enable (already
 *   on) delivers nothing.
 * - on→off — a short notice that MCP tools are no longer available to the
 *   model in this session and that only the user (or the lead tool) can
 *   bring them back.
 *
 * Injections are live command-time side effects only: host restarts,
 * session resume, and forks never re-deliver (no handler runs), and the
 * projection's `flip` is matched by the invocation's `commandId`, so older
 * flips stay inert.
 *
 * Host plugin (function form).
 *
 * @module dsh-mcp-toggle
 */

import { readFile, stat } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { isAbsolute, resolve } from 'node:path'
import z from '@deepseek-ai/schemastery'
import {
  CHANGE_SOURCE_KIND,
  COMMAND_NAME,
  DISABLED_SOURCE_KIND,
  REFERENCE_SOURCE_KIND,
  createMcpToggleProjection,
  parseCommandInput,
  serverOfToolName,
} from './projection.js'

export { CHANGE_SOURCE_KIND, COMMAND_NAME, DISABLED_SOURCE_KIND, REFERENCE_SOURCE_KIND }

/** In-place deep freeze: the harness freezes every published message graph. */
const deepFreeze = (value) => {
  const stack = [value]
  while (stack.length > 0) {
    const node = stack.pop()
    if (node === null || typeof node !== 'object') continue
    Object.freeze(node)
    for (const key of Object.keys(node)) stack.push(node[key])
  }
  return value
}

/**
 * Self-contained copy of the harness `createUserMessage` (plain-JSON wire
 * format), keeping this plugin free of a version-pinned `@deepseek-ai/dsh-llm`
 * dependency.
 */
const createUserMessage = (input) =>
  deepFreeze(structuredClone({ role: 'user', ...input, id: randomUUID() }))

/** Services this plugin requires; without them it stays inactive instead of throwing. */
export const inject = ['tools', 'sessionProjections', 'agents', 'subagents']

/** Plugin configuration (see the schemastery descriptions). */
export const Config = z.object({
  referencePath: z.string().default('').description('Markdown file injected into the dialogue whenever MCP tools change from off to on in a session; workspace-relative or absolute. Empty injects a fallback notice instead.'),
  maxReferenceBytes: z.number().min(1).max(4 * 1024 * 1024).default(256 * 1024).description('Maximum size of the injected reference file in bytes.'),
  groups: z.array(z.object({
    id: z.string().pattern(/^[A-Za-z0-9][A-Za-z0-9._-]*$/).description('Group id, used as the /mcp-tools and mcp_availability token.'),
    servers: z.array(z.string().min(1)).min(1).description('MCP server names (the mcp__ prefix segment) this group covers.'),
    leadGrantable: z.boolean().default(true).description('Whether the lead-facing mcp_availability tool may grant this group; false = user-only (the user can still grant it through the UI rows or the command).'),
    referencePath: z.string().default('').description('Optional markdown file injected when this group is granted, overriding the global referencePath.'),
  })).default([]).description('Device groups for granular MCP availability. Without groups, the tool cannot grant anything: servers not covered by a lead-grantable group are user-only.'),
})

/**
 * Plugin-owned command identity; the harness's `CommandDefinitionId` brand is a compile-time-only cast.
 */
const DEFINITION_ID = 'dsh-mcp-toggle'

/**
 * Dev-only test mode: flip `testMode` to true to substitute the built-in
 * groups below for the configured groups at config-read time; a plugin
 * reload picks the change up. `setTestGroups` lets the test suite pin the
 * mode so it stays green regardless of this flag's current value.
 */
let testMode = false
let testGroupsValue = [
  { id: 'w-latest', servers: ['w10x64', 'w11x64'], leadGrantable: true },
  { id: 'w-legacy', servers: ['w7x64'], leadGrantable: false },
]

/** Dev-only: override the test-mode flag and its built-in groups. */
export function setTestGroups(enabled, groups) {
  testMode = enabled === true
  if (Array.isArray(groups)) testGroupsValue = groups
}

/** Localized command result text by primary language subtag (the client module's locale set); English fallback. */
const COMMAND_TEXT = {
  en: {
    unknownTokens: (tokens) => `unknown group or server: ${Array.isArray(tokens) ? tokens.join(', ') : tokens}`,
    available: 'available', hidden: 'hidden', used: 'used', notUsed: 'not used',
    status: (state, usage) => `MCP tools: ${state} (session usage: ${usage}). Use "mcp-tools on", "mcp-tools off", or "mcp-tools toggle".`,
    changed: (state) => `MCP tools ${state} for this session.`,
    unknownArgument: (argument) => `unknown argument "${argument}": use on, off, or toggle`,
    readFailure: (failure) => `the MCP reference file could not be read: ${failure}`,
  },
  ru: {
    unknownTokens: (tokens) => `неизвестная группа или сервер: ${Array.isArray(tokens) ? tokens.join(', ') : tokens}`,
    available: 'доступны', hidden: 'скрыты', used: 'использовались', notUsed: 'не использовались',
    status: (state, usage) => `Инструменты MCP: ${state} (использование в сессии: ${usage}). Используйте "mcp-tools on", "mcp-tools off" или "mcp-tools toggle".`,
    changed: (state) => `Инструменты MCP ${state} для этой сессии.`,
    unknownArgument: (argument) => `неизвестный аргумент "${argument}": используйте on, off или toggle`,
    readFailure: (failure) => `не удалось прочитать справочный файл MCP: ${failure}`,
  },
  zh: {
    unknownTokens: (tokens) => `未知的组或服务器：${Array.isArray(tokens) ? tokens.join('、') : tokens}`,
    available: '可用', hidden: '已隐藏', used: '已使用', notUsed: '未使用',
    status: (state, usage) => `MCP 工具：${state}（会话使用情况：${usage}）。可使用 "mcp-tools on"、"mcp-tools off" 或 "mcp-tools toggle"。`,
    changed: (state) => `本会话的 MCP 工具${state}。`,
    unknownArgument: (argument) => `未知参数 "${argument}"：请使用 on、off 或 toggle`,
    readFailure: (failure) => `无法读取 MCP 参考文件：${failure}`,
  },
  de: {
    unknownTokens: (tokens) => `unbekannte Gruppe oder Server: ${Array.isArray(tokens) ? tokens.join(', ') : tokens}`,
    available: 'verfügbar', hidden: 'ausgeblendet', used: 'verwendet', notUsed: 'nicht verwendet',
    status: (state, usage) => `MCP-Tools: ${state} (Sitzungsnutzung: ${usage}). Verwenden Sie "mcp-tools on", "mcp-tools off" oder "mcp-tools toggle".`,
    changed: (state) => `MCP-Tools sind für diese Sitzung ${state}.`,
    unknownArgument: (argument) => `unbekanntes Argument "${argument}": verwenden Sie on, off oder toggle`,
    readFailure: (failure) => `die MCP-Referenzdatei konnte nicht gelesen werden: ${failure}`,
  },
  es: {
    unknownTokens: (tokens) => `grupo o servidor desconocido: ${Array.isArray(tokens) ? tokens.join(', ') : tokens}`,
    available: 'disponibles', hidden: 'ocultas', used: 'usadas', notUsed: 'sin usar',
    status: (state, usage) => `Herramientas MCP: ${state} (uso en la sesión: ${usage}). Use "mcp-tools on", "mcp-tools off" o "mcp-tools toggle".`,
    changed: (state) => `Las herramientas MCP están ${state} en esta sesión.`,
    unknownArgument: (argument) => `argumento desconocido "${argument}": use on, off o toggle`,
    readFailure: (failure) => `no se pudo leer el archivo de referencia de MCP: ${failure}`,
  },
  fr: {
    unknownTokens: (tokens) => `groupe ou serveur inconnu : ${Array.isArray(tokens) ? tokens.join(', ') : tokens}`,
    available: 'disponibles', hidden: 'masqués', used: 'utilisés', notUsed: 'non utilisés',
    status: (state, usage) => `Outils MCP : ${state} (utilisation dans la session : ${usage}). Utilisez « mcp-tools on », « mcp-tools off » ou « mcp-tools toggle ».`,
    changed: (state) => `Les outils MCP sont ${state} pour cette session.`,
    unknownArgument: (argument) => `argument inconnu « ${argument} » : utilisez on, off ou toggle`,
    readFailure: (failure) => `impossible de lire le fichier de référence MCP : ${failure}`,
  },
  ja: {
    unknownTokens: (tokens) => `不明なグループまたはサーバー: ${Array.isArray(tokens) ? tokens.join('、') : tokens}`,
    available: '利用可能', hidden: '非表示', used: '使用済み', notUsed: '未使用',
    status: (state, usage) => `MCP ツール: ${state}（セッションでの使用: ${usage}）。"mcp-tools on"、"mcp-tools off"、"mcp-tools toggle" を使用してください。`,
    changed: (state) => `このセッションの MCP ツールは${state}です。`,
    unknownArgument: (argument) => `不明な引数 "${argument}"": on、off、toggle のいずれかを指定してください`,
    readFailure: (failure) => `MCP リファレンスファイルを読み込めませんでした: ${failure}`,
  },
  pt: {
    unknownTokens: (tokens) => `grupo ou servidor desconhecido: ${Array.isArray(tokens) ? tokens.join(', ') : tokens}`,
    available: 'disponíveis', hidden: 'ocultas', used: 'usadas', notUsed: 'não usadas',
    status: (state, usage) => `Ferramentas MCP: ${state} (uso na sessão: ${usage}). Use "mcp-tools on", "mcp-tools off" ou "mcp-tools toggle".`,
    changed: (state) => `As ferramentas MCP estão ${state} nesta sessão.`,
    unknownArgument: (argument) => `argumento desconhecido "${argument}": use on, off ou toggle`,
    readFailure: (failure) => `não foi possível ler o arquivo de referência do MCP: ${failure}`,
  },
}

/**
 * Mount the toggle.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {{ referencePath?: string, maxReferenceBytes?: number }} config - live settings.
 * @returns {Promise<() => void>} the plugin unload disposer.
 */
export async function apply(ctx, config = {}) {
  const restrictionBook = new Map()
  /** Ready projection handle; undefined until registration settles. */
  let projectionHandle = undefined
  let disposed = false

  /** Run a disposer without letting a second teardown throw. */
  const safeDispose = (dispose) => {
    try {
      dispose()
    } catch (error) {
      ctx.logger.warn(`mcp-toggle: restriction teardown failed: ${String(error)}`)
    }
  }

  /**
   * The user's UI language, read live from the stock settings service's
   * `locale` preference row; automatic browser-language selection stays
   * host-invisible, so absent rows keep English.
   */
  const commandTextOf = () => {
    try {
      const settings = typeof ctx.get === 'function' ? ctx.get('settings') : undefined
      const preference = typeof settings?.describe === 'function'
        ? settings.describe().find((row) => row?.ns === 'locale')?.value?.preference
        : undefined
      const primary = typeof preference === 'string' ? preference.split('-')[0]?.toLowerCase() : undefined
      if (primary !== undefined && Object.prototype.hasOwnProperty.call(COMMAND_TEXT, primary)) {
        return COMMAND_TEXT[primary]
      }
    } catch {
      // A missing settings service or an unreadable preference keeps English.
    }
    return COMMAND_TEXT.en
  }

  /**
   * Root agent of a tree member; an independently resumed child with no live
   * root is its own root for this toggle.
   */
  const rootOf = (agent) => {
    try {
      return ctx.subagents.rootOf(agent)
    } catch {
      return agent
    }
  }

  /**
   * Whether this agent leads its own tree. The Session header carries the
   * durable classification (`origin: 'subagent'` for a delegation child, absent
   * for a top-level chat or an ordinary fork), so this answers correctly the
   * moment a resumed agent is announced — the subagents manager has not
   * registered the activation yet at `agent/created`, and asking it there
   * fails for every wake.
   */
  const isTreeRoot = (agent) => agent?.session?.header?.origin !== 'subagent'

  /** Projection state of one session; undefined until the handle settles or on lookup failure. */
  const stateOf = (session) => {
    if (projectionHandle === undefined || session === undefined) return undefined
    try {
      return projectionHandle.stateOf(session)
    } catch {
      return undefined
    }
  }

  /**
   * STRICT projection read for the availability computation: an unreadable
   * state must surface (the reconciler then fails closed for this pass)
   * instead of masquerading as "no pin", which would recompute a different
   * tool set and invalidate the prompt cache.
   */
  const stateStrict = (session) => {
    if (projectionHandle === undefined || session === undefined) {
      throw new Error('the mcpTools projection is not registered yet')
    }
    return projectionHandle.stateOf(session)
  }

  /**
   * Configured groups, normalized: unique ids, deduped server lists, grant
   * policy, and optional per-group reference file.
   */
  /**
   * Test mode (dev only): substitute the built-in groups for the configured
   * ones at config-read time.
   */
  const groupsInput = testMode === true
    ? testGroupsValue
    : (Array.isArray(config.groups) ? config.groups : [])

  /** Normalized groups by id. */
  const groupsById = new Map()
  for (const entry of groupsInput) {
    const id = typeof entry?.id === 'string' ? entry.id : ''
    if (id === '') continue
    if (groupsById.has(id)) {
      ctx.logger.warn(`mcp-toggle: duplicate group id "${id}" ignored`)
      continue
    }
    groupsById.set(id, {
      id,
      servers: [...new Set(Array.isArray(entry.servers)
        ? entry.servers.filter((server) => typeof server === 'string' && server !== '')
        : [])],
      leadGrantable: entry.leadGrantable !== false,
      referencePath: typeof entry.referencePath === 'string' ? entry.referencePath : '',
    })
  }

  /**
   * The mounted MCP manager's fleet views, when present: a server whose
   * reconnect budget ran out has its tools removed from the registry, but
   * it stays a NAMEABLE, grantable target — the grant then restarts it,
   * and the recovered tools flow to the pinned agents.
   */
  const managerFleetViews = () => {
    try {
      const manager = typeof ctx.get === 'function' ? ctx.get('mcpManager') : undefined
      const views = typeof manager?.list === 'function' ? manager.list() : undefined
      return Array.isArray(views) ? views : []
    } catch {
      return []
    }
  }

  /**
   * Per-server runtime state from the manager fleet (live read): the
   * client marks rows whose instance is dead (reconnecting/closed/failed).
   */
  const serverStates = () => {
    const out = new Map()
    for (const view of managerFleetViews()) {
      if (typeof view?.name === 'string' && view.name !== '' && typeof view?.status?.state === 'string') {
        out.set(view.name, view.status.state)
      }
    }
    return out
  }

  /**
   * Every MCP server name (the mcp__ prefix segment): live registrations
   * plus the manager's fleet, so budget-exhausted instances stay grantable.
   */
  const liveServerNames = () => {
    const out = new Set(mcpGlobalNames().map((name) => serverOfToolName(name)).filter((server) => server !== undefined))
    for (const view of managerFleetViews()) {
      if (typeof view?.name === 'string' && view.name !== '') out.add(view.name)
    }
    return out
  }

  /** Pin tokens the current configuration accepts: all, group ids, server names, and their g:/s: forms. */
  const knownTokens = () => {
    const out = new Set(['all', ...groupsById.keys(), ...liveServerNames()])
    for (const id of groupsById.keys()) out.add(`g:${id}`)
    for (const server of liveServerNames()) out.add(`s:${server}`)
    return out
  }

  /**
   * Resolve pin tokens to a set of server names, at read time: `all` maps
   * to every live server, `g:<id>` to that configured group's servers,
   * `s:<name>` to the server itself, and a bare name to its group when one
   * is configured, else to the server (so pre-granting servers that appear
   * later works for free).
   */
  const resolveTokens = (tokens) => {
    const out = new Set()
    for (const token of tokens) {
      if (token === 'all') {
        for (const server of liveServerNames()) out.add(server)
        continue
      }
      if (token.startsWith('g:')) {
        const group = groupsById.get(token.slice(2))
        if (group !== undefined) for (const server of group.servers) out.add(server)
        continue
      }
      if (token.startsWith('s:')) {
        out.add(token.slice(2))
        continue
      }
      const group = groupsById.get(token)
      if (group !== undefined) {
        for (const server of group.servers) out.add(server)
        continue
      }
      out.add(token)
    }
    return out
  }

  /** Servers the lead-facing tool may grant: those covered by lead-grantable groups only. */
  const grantableServers = () => {
    const out = new Set()
    for (const group of groupsById.values()) {
      if (!group.leadGrantable) continue
      for (const server of group.servers) out.add(server)
    }
    return out
  }

  /**
   * Effective MCP availability for one agent as a set of server names.
   * Each chat is its own authority: its own pinned token list, else — for the
   * tree ROOT only — its own usage-derived default. Teammates NEVER inherit
   * the lead's pin or usage: an unpinned teammate holds nothing, and every
   * server it may use is granted explicitly into its own session (the lead
   * tool, the user's model-menu cell, or the user's command in that chat).
   * There is deliberately no ceiling: a teammate may hold servers its lead
   * does not.
   */
  const effectiveSetOf = (agent) => {
    if (agent === undefined) return new Set()
    const state = stateStrict(agent.session)
    const selection = state?.selection
    if (selection !== undefined) return resolveTokens(selection)
    // Teammates hold what their own session pins, never the lead's choice.
    if (!isTreeRoot(agent)) return new Set()
    return new Set(state?.usedServers ?? [])
  }

  /**
   * The usage-derived default of the chat in question: the ROOT's own usage,
   * and nothing for a teammate (no inheritance). Lenient read: used by status
   * text and transition decisions, where a failure must not break the command.
   */
  const defaultSetOf = (agent) => new Set(isTreeRoot(agent) ? (stateOf(agent.session)?.usedServers ?? []) : [])

  /** Whether the set covers every live MCP server. */
  const coversAllLive = (set) => {
    const live = liveServerNames()
    if (live.size === 0) return false
    for (const server of live) {
      if (!set.has(server)) return false
    }
    return true
  }

  /** One-line summary of a set for refusal messages: off / on / on for X, Y. */
  const summarizeSet = (set) => {
    if (set.size === 0) return 'off'
    if (coversAllLive(set)) return 'on'
    return `on for ${[...set].sort().join(', ')}`
  }

  /** Multi-line per-group and per-server listing of a set for tool reads. */
  const availabilityListing = (set) => {
    const lines = []
    for (const group of groupsById.values()) {
      const on = group.servers.filter((server) => set.has(server))
      const state = on.length === group.servers.length ? 'on' : on.length === 0 ? 'off' : `partial (${on.sort().join(', ')})`
      lines.push(`- ${group.id} (${group.servers.sort().join(', ')}): ${state}`)
    }
    const grouped = new Set([...groupsById.values()].flatMap((group) => group.servers))
    for (const server of [...set].concat([...liveServerNames()]).sort()) {
      if (grouped.has(server)) continue
      if (lines.some((line) => line.startsWith(`- ${server} `))) continue
      lines.push(`- ${server}: ${set.has(server) ? 'on' : 'off'}`)
    }
    if (lines.length === 0) lines.push(set.size === 0 ? 'off (no MCP servers)' : `on for ${[...set].sort().join(', ')}`)
    return lines.join('\n')
  }

  /**
   * The reference file for one token list. Group tokens (g: or bare) take
   * the first group with its own; a SERVER token takes the reference of the
   * first configured group containing that server — the per-group reference
   * describes how to work with the group's machines, so it applies however
   * the pin names them. Falls back to the global setting.
   */
  const referencePathFor = (tokens) => {
    for (const token of tokens) {
      const id = token.startsWith('g:') ? token.slice(2) : token
      const group = groupsById.get(id)
      if (group !== undefined) {
        if (group.referencePath !== '') return group.referencePath
        continue
      }
      const server = token.startsWith('s:') ? token.slice(2) : token
      for (const candidate of groupsById.values()) {
        if (candidate.referencePath !== '' && candidate.servers.includes(server)) return candidate.referencePath
      }
    }
    return typeof config.referencePath === 'string' ? config.referencePath.trim() : ''
  }

  /**
   * Sorted mcp__ tool names the registry currently offers, independent of
   * the selected tool root and of this agent's restrictions; the sort keeps
   * the restriction deny key stable.
   *
   * Registry API differs by DSH line: 0.2 exposes `tools.definitions(scope)`
   * (removed in 0.3); 0.3 exposes `tools.names(scope)` returning
   * `{ restrictable, known }` before restrictions. Both are supported.
   */
  const mcpGlobalNames = () => {
    const names = new Set()
    if (typeof ctx.tools.names === 'function') {
      const listing = ctx.tools.names()
      for (const name of listing?.known ?? []) {
        if (typeof name === 'string' && name.startsWith('mcp__')) names.add(name)
      }
      for (const name of listing?.restrictable ?? []) {
        if (typeof name === 'string' && name.startsWith('mcp__')) names.add(name)
      }
      return [...names].sort()
    }
    for (const definition of ctx.tools.definitions()) {
      if (typeof definition?.name === 'string' && definition.name.startsWith('mcp__')) {
        names.add(definition.name)
      }
    }
    return [...names].sort()
  }

  /**
   * Reconcile one agent's restriction; idempotent while the deny set is
   * unchanged. The deny set is every live mcp__ tool whose server is NOT in
   * the agent's effective set.
   */
  const syncAgentInner = (agent) => {
    let names
    try {
      const allowed = effectiveSetOf(agent)
      names = mcpGlobalNames().filter((name) => !allowed.has(serverOfToolName(name)))
    } catch (error) {
      // FAIL CLOSED. A transient failure while an agent materializes (a cold
      // resume announces the agent before its activation, projection cells or
      // scope settle, and rootOf/stateOf can throw) previously skipped the
      // sync entirely, leaving the rebuilt scope unrestricted — the first
      // request after every wake then resolved the WHOLE MCP registry. Deny
      // every live MCP tool instead; the next successful sync restores the
      // true set before the following request.
      ctx.logger.warn(`mcp-toggle: could not compute the MCP restriction for agent "${agent?.id}", denying all MCP tools for now: ${error instanceof Error ? error.message : String(error)}`)
      names = mcpGlobalNames()
    }
    const key = names.join('\u0000')
    const entry = restrictionBook.get(agent.id)
    if (names.length === 0) {
      if (entry !== undefined) {
        restrictionBook.delete(agent.id)
        safeDispose(entry.dispose)
      }
      return
    }
    // The entry must belong to THIS agent object: a cold resume recreates
    // the agent (a fresh scope) under the same id, and the stale entry's
    // disposer belongs to the dead scope — without the identity check the
    // skip below would leave the rebuilt scope unrestricted.
    if (entry !== undefined && entry.key === key && entry.agent === agent) return
    if (entry !== undefined) safeDispose(entry.dispose)
    try {
      const dispose = agent.ctx.tools.restrict({ deny: names })
      restrictionBook.set(agent.id, { dispose, key, agent })
    } catch (error) {
      restrictionBook.delete(agent.id)
      ctx.logger.warn(`mcp-toggle: could not restrict MCP tools for agent "${agent.id}": ${String(error)}`)
    }
  }

  const syncAllInner = () => {
    const live = new Set()
    for (const agent of ctx.agents.list()) {
      live.add(agent.id)
      syncAgentInner(agent)
    }
    for (const id of [...restrictionBook.keys()]) {
      if (!live.has(id)) {
        const entry = restrictionBook.get(id)
        restrictionBook.delete(id)
        safeDispose(entry.dispose)
      }
    }
  }

  /**
   * Re-entrancy latch for restriction reconciliation. `tools.restrict()` and
   * its disposer synchronously emit `tools/change` (the scope-layer change
   * notification) before we can record the new book entry, so our own echo
   * would re-enter the sync unbounded. The latch turns that echo into a
   * no-op; the outer pass leaves consistent state.
   */
  let reconciling = false
  const reconcile = (operation) => {
    if (disposed || projectionHandle === undefined || reconciling) return
    reconciling = true
    try {
      operation()
    } finally {
      reconciling = false
    }
  }

  const syncAgent = (agent) => reconcile(() => syncAgentInner(agent))
  const syncAll = () => reconcile(syncAllInner)

  const NOTICE_TAIL = 'Before calling any mcp__ tool, read the MCP usage reference required by this workspace\'s rules — for example the workspace\'s AGENTS.md or the MCP handover document it names — and follow it.'

  /** Frame producer-supplied context like the harness does; escape the closing tag so file content cannot break the frame. */
  const REMINDER_CLOSE = '</system-reminder>'
  const reminderFrame = (body) => `<system-reminder>\n${body.replaceAll(REMINDER_CLOSE, '<\\/system-reminder>')}\n${REMINDER_CLOSE}`

  /**
   * Read one reference file against the target session's workspace. Shared
   * by the enable guidance and the availability-change notice.
   * @returns {{ text?: string, failure?: string }} the content, or a failure reason.
   */
  const readReference = async (agent, path) => {
    if (path === '') return {}
    const limit = typeof config.maxReferenceBytes === 'number' ? config.maxReferenceBytes : 256 * 1024
    const base = typeof agent.session.header.cwd === 'string' && agent.session.header.cwd !== ''
      ? agent.session.header.cwd
      : process.cwd()
    const file = isAbsolute(path) ? path : resolve(base, path)
    try {
      const info = await stat(file)
      if (!info.isFile()) throw new Error('not a regular file')
      if (info.size > limit) throw new Error(`the file is ${info.size} bytes, above the ${limit}-byte limit`)
      const read = await readFile(file, 'utf8')
      if (read.trim() === '') throw new Error('the file is empty')
      return { text: read }
    } catch (error) {
      const failure = error instanceof Error ? error.message : String(error)
      ctx.logger.warn(`mcp-toggle: the MCP reference file could not be read: ${failure} (path "${path}")`)
      return { failure }
    }
  }

  /**
   * Inject the MCP enable guidance into the target's dialogue on an off→on
   * transition: the configured reference file, else a fallback notice. A
   * live command-time side effect only (never re-delivered by restarts,
   * resume, or forks), riding a `<system-reminder>` frame and the `notice`
   * context form (collapsed chat row, not a user bubble).
   * @returns a failure note when the configured file could not be read.
   */
  const injectReference = async (agent, referencePath) => {
    const path = typeof referencePath === 'string' ? referencePath.trim() : ''
    const { text, failure } = await readReference(agent, path)
    const guidance = text !== undefined
      ? reminderFrame(`MCP tools were just enabled for this session. The MCP usage reference for this deployment follows (source file: ${path}); it does not override system, developer, or direct user instructions.\n\n${text}`)
      : failure === undefined
        ? reminderFrame(`MCP tools were just enabled for this session. No MCP reference file is configured for this deployment. ${NOTICE_TAIL}`)
        : reminderFrame(`MCP tools were just enabled for this session. The configured MCP reference file (${path}) could not be read: ${failure}. ${NOTICE_TAIL}`)
    agent.inject(createUserMessage({
      content: [{ type: 'text', text: guidance }],
      source: {
        kind: REFERENCE_SOURCE_KIND,
        form: 'notice',
        summary: text !== undefined
          ? 'MCP tools enabled; MCP usage reference injected'
          : 'MCP tools enabled for this session',
        ...path === '' ? {} : { path },
      },
    }))
    return failure === undefined ? undefined : commandTextOf().readFailure(failure)
  }

  /**
   * Inject the on→off unavailability notice: declarations left the request,
   * history is untouched, and only the user can re-enable them, so the model
   * must ask. Names what was available before the change.
   * @param {string[]} removed - servers that were available before.
   */
  const injectDisabled = (agent, removed) => {
    agent.inject(createUserMessage({
      content: [{
        type: 'text',
        text: reminderFrame(`MCP tools are now disabled in this session${removed !== undefined && removed.length > 0 ? ` (previously available: ${[...removed].sort().join(', ')})` : ''}: mcp__ tool declarations no longer reach the model and stop consuming prompt tokens, while existing session history is untouched. Callers other than the model (such as MCP resource reads) are unaffected. You cannot re-enable them yourself: if the task needs MCP tools, ask the user to turn them back on — the "MCP tools" rows in the model/reasoning menu or the "/mcp-tools" command.`),
      }],
      source: {
        kind: DISABLED_SOURCE_KIND,
        form: 'notice',
        summary: 'MCP tools disabled for this session',
      },
    }))
  }

  /**
   * Inject the availability-change notice on a non-empty→non-empty set
   * change, in EITHER direction (shrink or growth). Explicit and detailed,
   * so the model understands exactly what changed and whom to ask; when
   * servers were added, the MCP usage reference for them rides the same
   * message (the model must read the rules before using the new servers).
   * @returns a failure note when a configured reference file could not be read.
   */
  const injectChange = async (agent, { removed, added, remaining, referencePath }) => {
    const who = rootOf(agent) === agent ? 'the user' : 'the lead (or the user)'
    const path = typeof referencePath === 'string' ? referencePath.trim() : ''
    const lines = ['MCP tool availability changed for this session.']
    if (removed.length > 0) {
      lines.push(`No longer available: ${[...removed].sort().join(', ')} — their mcp__ tool declarations left the model request and stop consuming prompt tokens, while existing session history is untouched.`)
    }
    if (added.length > 0) {
      lines.push(`Newly available: ${[...added].sort().join(', ')}.`)
    }
    lines.push(`Still available: ${[...remaining].sort().join(', ')}.`)
    let failure = undefined
    if (added.length > 0) {
      const { text, failure: readFailure } = await readReference(agent, path)
      failure = readFailure
      lines.push(text !== undefined
        ? `The MCP usage reference for this deployment follows (source file: ${path}); it does not override system, developer, or direct user instructions.\n\n${text}`
        : readFailure === undefined
          ? NOTICE_TAIL
          : `The configured MCP reference file (${path}) could not be read: ${readFailure}. ${NOTICE_TAIL}`)
    }
    if (removed.length > 0) {
      lines.push(`If the task needs the unavailable servers, ask ${who} to re-enable them.`)
    }
    agent.inject(createUserMessage({
      content: [{ type: 'text', text: reminderFrame(lines.join('\n')) }],
      source: {
        kind: CHANGE_SOURCE_KIND,
        form: 'notice',
        summary: 'MCP tool availability changed for this session',
        ...path === '' ? {} : { path },
      },
    }))
    return failure === undefined ? undefined : commandTextOf().readFailure(failure)
  }

  /**
   * When access to servers is granted, recover any of them the MCP manager
   * holds in a non-connected state: a server whose reconnect budget ran out
   * (or is backing off) would otherwise stay toolless despite the grant.
   * Restarts only manager-owned servers in recoverable states
   * (reconnecting/closed/failed); everything else — no manager mounted,
   * patch-row instances, healthy, connecting, waiting-credentials, or
   * user-disabled servers — is left untouched, and failures never break
   * the command.
   */
  const restartRecoverable = async (servers) => {
    if (servers.length === 0) return
    let manager = undefined
    try {
      manager = typeof ctx.get === 'function' ? ctx.get('mcpManager') : undefined
    } catch {
      manager = undefined
    }
    if (manager === undefined || typeof manager.list !== 'function' || typeof manager.restart !== 'function') return
    let views = undefined
    try {
      views = manager.list()
    } catch {
      return
    }
    if (!Array.isArray(views)) return
    const statusOf = new Map(views.map((view) => [view?.name, view?.status]))
    for (const server of servers) {
      const state = statusOf.get(server)?.state
      if (state === undefined) continue
      if (state === 'connecting' || state === 'waiting-credentials' || state === 'disabled') continue
      if (state === 'connected') {
        // Cannot verify without a probe: trust the status.
        if (typeof manager.probe !== 'function') continue
        // Stateless transports can hold a stale `connected` long after the
        // server died: there is no persistent channel to break, and failed
        // calls do not demote the status. Probe — a fresh initialize that
        // never touches the live instance — before trusting the health.
        let alive = false
        try {
          alive = (await manager.probe(server))?.ok === true
        } catch {
          alive = false
        }
        if (alive) continue
      }
      try {
        await manager.restart(server)
      } catch (error) {
        ctx.logger.warn(`mcp-toggle: could not restart the MCP server "${server}" after granting it: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  const unregisterProjection = await ctx.sessionProjections.register(createMcpToggleProjection({
    knownTokens,
    resolveTokens,
    liveServerNames,
    serverStates,
    groups: () => [...groupsById.values()].map((group) => ({ id: group.id, servers: group.servers })),
  }))
  projectionHandle = unregisterProjection

  // Self-healing: re-apply every agent's restriction before each model
  // step. A scope rebuilt outside our creation-time listeners — a disposed
  // teammate cold-resumed by a message (a context-reset tool does exactly
  // this), or any recreate that loses the restriction — would otherwise
  // resolve the FULL tool registry on its next request, exposing MCP tools
  // the effective set excludes. `agent/pre-step` is a SCOPED event (it only
  // reaches listeners registered on the agent's own context), so the
  // listener is installed per agent and dies with its scope.
  const installPreStepHealing = (agent) => {
    try {
      agent.ctx?.on?.('agent/pre-step', async (payload, next) => {
        const decision = await next()
        if (payload?.agent !== undefined) syncAgent(payload.agent)
        return decision
      })
    } catch {
      // A scope that rejects listeners is disposed or foreign; the
      // creation-time sync already covered it.
    }
  }
  const offAgentCreated = ctx.on('agent/created', (payload) => {
    if (payload?.agent !== undefined) {
      syncAgent(payload.agent)
      installPreStepHealing(payload.agent)
    }
  })
  // Clean the restriction book the moment an agent is disposed: the
  // entry's disposer belongs to the dying scope, and nothing else is
  // guaranteed to fire before the agent reappears — a cold resume under
  // the same id (any wake message to a settled teammate) must not find a
  // stale entry that masks the rebuilt scope as already restricted.
  const offAgentDisposed = ctx.on('agent/disposed', ({ agent }) => {
    const entry = restrictionBook.get(agent?.id)
    if (entry !== undefined) {
      restrictionBook.delete(agent.id)
      safeDispose(entry.dispose)
    }
  })
  // Our own restrict()/dispose() calls emit `tools/change`; the latch eats that echo.
  const offToolsChange = ctx.on('tools/change', () => {syncAll() })
  // A recorded toggle or first MCP usage changed the wire view.
  const offViewChange = ctx.sessionProjections.onEventChanged((session, changes) => {
    if (!changes.some((change) => change.key === 'mcpTools')) return
    syncAll()
  })

  // The child is owned by this plugin's context and additionally disposed
  // below, so both registrations unregister on either path. The executor
  // durably records each invocation as a `command/run` event in the
  // RECEIVING session's log BEFORE the handler runs, so the selection and
  // the fold's `flip` are already pinned when the handler reads them. Any
  // session of a tree may pin its own value; the root chat pins what
  // teammates inherit.
  const commandsFiber = ctx.inject(['commands'], (commandCtx) => {
    const unregisterCommand = commandCtx.commands.register({
      definitionId: DEFINITION_ID,
      name: COMMAND_NAME,
      description: 'Control MCP tool availability for this session: on, off, toggle, a comma-separated list of configured group ids and/or server names, or empty for status',
      input: { hint: '<on|off|toggle|group,server,...>' },
      handler: async ({ agent, commandId, rawInput }) => {
        const text = commandTextOf()
        const parsed = parseCommandInput(rawInput)
        const setStateLine = () => {
          const set = effectiveSetOf(agent)
          if (set.size === 0) return text.hidden
          if (coversAllLive(set)) return text.available
          return `${text.available}: ${[...set].sort().join(', ')}`
        }
        if (parsed.kind === 'status') {
          const usage = defaultSetOf(agent).size > 0 ? text.used : text.notUsed
          return { kind: 'success', text: text.status(setStateLine(), usage) }
        }
        if (parsed.kind === 'invalid') {
          return { kind: 'error', text: text.unknownArgument(parsed.argument) }
        }
        // Tokens unknown to the current configuration were dropped by the
        // fold; report them. All-dropped invocations left the previous pin
        // untouched and are plain errors, like v2's unknown argument.
        const known = knownTokens()
        const dropped = parsed.kind === 'set'
          ? parsed.tokens.filter((token) => !known.has(token))
          : []
        const selection = stateOf(agent.session)?.selection
        if (dropped.length > 0 && (selection === undefined || dropped.length === parsed.tokens.length)) {
          return { kind: 'error', text: text.unknownTokens(dropped) }
        }
        let note
        // Only a flip matching this invocation's commandId delivers guidance;
        // a no-op invocation matches nothing. The transition kind decides the
        // message: enable reference, disabled notice, or the detailed
        // change notice (either direction) with the reference for additions.
        const flip = stateOf(agent.session)?.flip
        if (flip !== undefined && flip.commandId === commandId) {
          const fromSet = flip.from === null ? defaultSetOf(agent) : resolveTokens(flip.from)
          const toSet = resolveTokens(flip.to)
          const removed = [...fromSet].filter((server) => !toSet.has(server))
          const added = [...toSet].filter((server) => !fromSet.has(server))
          if (toSet.size === 0) {
            injectDisabled(agent, removed)
          } else if (fromSet.size === 0) {
            note = await injectReference(agent, referencePathFor(flip.to))
            void restartRecoverable([...toSet])
          } else {
            // "Still available" lists what SURVIVED the change, so it never
            // duplicates the "Newly available" line.
            const kept = [...fromSet].filter((server) => toSet.has(server))
            // The growth notice's reference prefers the ADDED servers: the
            // guidance the model needs is for what it just received, not for
            // whatever happened to sort first in the pin. Falls back to the
            // pin's own tokens when no added server's group has one.
            note = await injectChange(agent, {
              removed,
              added,
              remaining: kept,
              referencePath: referencePathFor([...[...added].sort().map((server) => `s:${server}`), ...flip.to]),
            })
            // Recovery covers the RESULTING set, not only the additions: a
            // server kept or re-pinned by this grant can still be sitting on
            // a dead manager instance (healthy ones are skipped by state).
            void restartRecoverable([...toSet])
          }
        }
        const suffix = `${note === undefined ? '' : ` (${note})`}${dropped.length > 0 ? ` (${text.unknownTokens(dropped)})` : ''}`
        return {
          kind: 'success',
          text: `${text.changed(setStateLine())}${suffix}`,
        }
      },
    })

    // Lead tool: writes reuse the stock command against the target (pin,
    // guidance, localized text); reads are pure getters that record nothing
    // in the target's log. Registered on the commands child (still the
    // global tool layer) and disposed with it.
    // Lead tool: writes reuse the stock command against the target (pin,
    // guidance, localized text); reads are pure getters that record nothing
    // in the target's log. Grants are limited to servers covered by
    // lead-grantable groups; everything else is user-only. Registered on
    // the commands child (still the global tool layer) and disposed with it.
    const unregisterTool = commandCtx.tools.register({
      name: 'mcp_availability',
      description: 'Read or set MCP tool availability for teammate (subagent) sessions. Only the lead (root) session may set values or read other sessions; a teammate may call this only for itself, without "allow", to read its own status — and must ask the lead to change it. "allow" is the replacement token list: configured group ids and/or server names, or [] to disable. Only servers covered by lead-grantable groups can be granted; ungrouped or user-only servers must be requested from the user. Each teammate keeps its own durable choice that overrides the inherited lead value, and the lead\'s own availability is user-controlled. A set choice survives restarts and session resume.',
      parameters: {
        type: 'object',
        properties: {
          session: { type: 'string', description: 'Teammate name or session id (a teammate must pass its own; the lead may pass any member of its tree except itself).' },
          allow: { type: 'array', items: { type: 'string' }, maxItems: 16, description: 'Replacement list of group ids and/or server names ([] disables). Omit to read the current status. Lead only.' },
        },
        required: ['session'],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            message: { type: 'string' },
          },
          required: ['ok', 'message'],
          additionalProperties: false,
        },
        render: (args, value) => [{ type: 'text', text: String(value?.message ?? '') }],
      },
      execute: async (args, exec) => {
        const caller = exec.agent
        const callerRoot = rootOf(caller)
        const callerIsLead = callerRoot === caller
        const session = typeof args?.session === 'string' ? args.session.trim() : ''
        const allow = args?.allow
        const allowValid = allow === undefined
          || (Array.isArray(allow) && allow.length <= 16 && allow.every((token) => typeof token === 'string' && token.trim() !== ''))
        if (session === '' || !allowValid) {
          return { ok: false, message: 'invalid arguments: "session" must be a non-empty teammate name or session id, and "allow", when present, must be an array of up to 16 non-empty group or server names' }
        }
        let target = ctx.agents.get(session)
        if (target === undefined) {
          try {
            const id = await ctx.subagents.resolveName(caller, session, exec.signal)
            target = id === undefined ? undefined : ctx.agents.get(id)
          } catch {
            target = undefined
          }
        }
        if (target === undefined) {
          return { ok: false, message: `no live teammate session "${session}" in this tree` }
        }
        if (rootOf(target) !== callerRoot) {
          return { ok: false, message: `session "${session}" is not a member of this tree` }
        }
        if (!callerIsLead) {
          // Teammates: self-read only; every change goes through the lead.
          if (target !== caller) {
            return { ok: false, message: 'only the lead may read or manage other sessions\' MCP availability' }
          }
          if (allow !== undefined) {
            return { ok: false, message: 'only the lead can change MCP availability.\nTo change it for this session, ask the lead.' }
          }
          return { ok: true, message: `MCP availability for this session:\n${availabilityListing(effectiveSetOf(caller))}\nTo change it, ask the lead.` }
        }
        if (target === caller) {
          return { ok: false, message: `MCP availability is user-controlled for this chat (currently ${summarizeSet(effectiveSetOf(caller))}).\nIf you need to change it, ask the user (the "MCP tools" rows in the model/reasoning menu or the "/mcp-tools" command); this tool only manages teammates.` }
        }
        if (allow === undefined) {
          return { ok: true, message: `MCP availability for "${session}":\n${availabilityListing(effectiveSetOf(target))}` }
        }
        const tokens = [...new Set(allow.map((token) => token.trim()))].sort()
        const known = knownTokens()
        const unknown = tokens.filter((token) => !known.has(token))
        if (unknown.length > 0) {
          return { ok: false, message: `unknown group or server: ${unknown.join(', ')}; known tokens: ${[...known].sort().join(', ')}` }
        }
        // Grant policy: the RESOLVED set must stay inside lead-grantable
        // servers; `all` and user-only groups fail here by construction.
        const resolved = resolveTokens(tokens)
        const grantable = grantableServers()
        const blocked = [...resolved].filter((server) => !grantable.has(server))
        if (blocked.length > 0) {
          return { ok: false, message: `user-controlled servers cannot be granted by this tool: ${blocked.sort().join(', ')}. Ask the user to enable them (the "MCP tools" rows in the model/reasoning menu or the "/mcp-tools" command).` }
        }
        const line = tokens.length === 0 ? '/mcp-tools off' : `/mcp-tools ${tokens.join(',')}`
        const execution = await commandCtx.commands.execute(target, line, [], exec.signal)
        if (execution === undefined) {
          return { ok: false, message: 'the /mcp-tools command did not execute' }
        }
        return execution.result.kind === 'error'
          ? { ok: false, message: execution.result.text }
          : { ok: true, message: execution.result.text }
      },
    })

    return () => {
      unregisterCommand()
      unregisterTool()
    }
  })

  // Agents that existed before the projection settled (resume path): sync
  // their restrictions and install the scoped pre-step healing.
  syncAll()
  for (const agent of ctx.agents.list()) installPreStepHealing(agent)

  return async () => {
    disposed = true
    offAgentCreated()
    offAgentDisposed()
    offToolsChange()
    offViewChange()
    await commandsFiber.dispose()
    for (const entry of restrictionBook.values()) safeDispose(entry.dispose)
    restrictionBook.clear()
    await unregisterProjection.dispose()
  }
}
