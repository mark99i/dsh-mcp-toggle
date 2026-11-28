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
import { COMMAND_NAME, DISABLED_SOURCE_KIND, REFERENCE_SOURCE_KIND, createMcpToggleProjection } from './projection.js'

export { COMMAND_NAME, DISABLED_SOURCE_KIND, REFERENCE_SOURCE_KIND }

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
})

/** Plugin-owned command identity; the harness's `CommandDefinitionId` brand is a compile-time-only cast. */
const DEFINITION_ID = 'dsh-mcp-toggle'

/** Localized command result text by primary language subtag (the client module's locale set); English fallback. */
const COMMAND_TEXT = {
  en: {
    available: 'available', hidden: 'hidden', used: 'used', notUsed: 'not used',
    status: (state, usage) => `MCP tools: ${state} (session usage: ${usage}). Use "mcp-tools on", "mcp-tools off", or "mcp-tools toggle".`,
    changed: (state) => `MCP tools ${state} for this session.`,
    unknownArgument: (argument) => `unknown argument "${argument}": use on, off, or toggle`,
    readFailure: (failure) => `the MCP reference file could not be read: ${failure}`,
  },
  ru: {
    available: 'доступны', hidden: 'скрыты', used: 'использовались', notUsed: 'не использовались',
    status: (state, usage) => `Инструменты MCP: ${state} (использование в сессии: ${usage}). Используйте "mcp-tools on", "mcp-tools off" или "mcp-tools toggle".`,
    changed: (state) => `Инструменты MCP ${state} для этой сессии.`,
    unknownArgument: (argument) => `неизвестный аргумент "${argument}": используйте on, off или toggle`,
    readFailure: (failure) => `не удалось прочитать справочный файл MCP: ${failure}`,
  },
  zh: {
    available: '可用', hidden: '已隐藏', used: '已使用', notUsed: '未使用',
    status: (state, usage) => `MCP 工具：${state}（会话使用情况：${usage}）。可使用 "mcp-tools on"、"mcp-tools off" 或 "mcp-tools toggle"。`,
    changed: (state) => `本会话的 MCP 工具${state}。`,
    unknownArgument: (argument) => `未知参数 "${argument}"：请使用 on、off 或 toggle`,
    readFailure: (failure) => `无法读取 MCP 参考文件：${failure}`,
  },
  de: {
    available: 'verfügbar', hidden: 'ausgeblendet', used: 'verwendet', notUsed: 'nicht verwendet',
    status: (state, usage) => `MCP-Tools: ${state} (Sitzungsnutzung: ${usage}). Verwenden Sie "mcp-tools on", "mcp-tools off" oder "mcp-tools toggle".`,
    changed: (state) => `MCP-Tools sind für diese Sitzung ${state}.`,
    unknownArgument: (argument) => `unbekanntes Argument "${argument}": verwenden Sie on, off oder toggle`,
    readFailure: (failure) => `die MCP-Referenzdatei konnte nicht gelesen werden: ${failure}`,
  },
  es: {
    available: 'disponibles', hidden: 'ocultas', used: 'usadas', notUsed: 'sin usar',
    status: (state, usage) => `Herramientas MCP: ${state} (uso en la sesión: ${usage}). Use "mcp-tools on", "mcp-tools off" o "mcp-tools toggle".`,
    changed: (state) => `Las herramientas MCP están ${state} en esta sesión.`,
    unknownArgument: (argument) => `argumento desconocido "${argument}": use on, off o toggle`,
    readFailure: (failure) => `no se pudo leer el archivo de referencia de MCP: ${failure}`,
  },
  fr: {
    available: 'disponibles', hidden: 'masqués', used: 'utilisés', notUsed: 'non utilisés',
    status: (state, usage) => `Outils MCP : ${state} (utilisation dans la session : ${usage}). Utilisez « mcp-tools on », « mcp-tools off » ou « mcp-tools toggle ».`,
    changed: (state) => `Les outils MCP sont ${state} pour cette session.`,
    unknownArgument: (argument) => `argument inconnu « ${argument} » : utilisez on, off ou toggle`,
    readFailure: (failure) => `impossible de lire le fichier de référence MCP : ${failure}`,
  },
  ja: {
    available: '利用可能', hidden: '非表示', used: '使用済み', notUsed: '未使用',
    status: (state, usage) => `MCP ツール: ${state}（セッションでの使用: ${usage}）。"mcp-tools on"、"mcp-tools off"、"mcp-tools toggle" を使用してください。`,
    changed: (state) => `このセッションの MCP ツールは${state}です。`,
    unknownArgument: (argument) => `不明な引数 "${argument}"": on、off、toggle のいずれかを指定してください`,
    readFailure: (failure) => `MCP リファレンスファイルを読み込めませんでした: ${failure}`,
  },
  pt: {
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

  /** Projection state of one session; undefined until the handle settles or on lookup failure. */
  const stateOf = (session) => {
    if (projectionHandle === undefined || session === undefined) return undefined
    try {
      return projectionHandle.stateOf(session)
    } catch {
      return undefined
    }
  }

  /** Whether any live tree member called an `mcp__…` tool; subagent calls live in the children's own logs. */
  const mcpUsedInTree = (rootId) => {
    for (const agent of ctx.agents.list()) {
      const root = rootOf(agent)
      if (root.session.id !== rootId) continue
      if (stateOf(agent.session)?.mcpUsed === true) return true
    }
    return false
  }

  /**
   * Effective MCP availability for one agent, per-session with inheritance:
   * the agent's own pinned `/mcp-tools` selection first, else the pinned
   * selection of its tree's root (new teammates inherit the lead's choice),
   * else the usage-derived tree default. There is deliberately NO ceiling:
   * a teammate may be enabled while its lead stays disabled.
   */
  const effectiveOfAgent = (agent) => {
    if (agent === undefined) return false
    const own = stateOf(agent.session)?.selection
    if (own !== undefined) return own
    const root = rootOf(agent)
    if (root !== agent) {
      const inherited = stateOf(root.session)?.selection
      if (inherited !== undefined) return inherited
    }
    return mcpUsedInTree(root.session.id)
  }

  /** Sorted mcp__ tool names; the sort keeps the restriction deny key stable. */
  const mcpGlobalNames = () => {
    const names = []
    for (const definition of ctx.tools.definitions()) {
      if (typeof definition?.name === 'string' && definition.name.startsWith('mcp__')) {
        names.push(definition.name)
      }
    }
    return names.sort()
  }

  /** Reconcile one agent's restriction; idempotent while the deny set is unchanged. */
  const syncAgentInner = (agent) => {
    const hide = effectiveOfAgent(agent) === false
    const names = hide ? mcpGlobalNames() : []
    const key = names.join('\u0000')
    const entry = restrictionBook.get(agent.id)
    if (names.length === 0) {
      if (entry !== undefined) {
        restrictionBook.delete(agent.id)
        safeDispose(entry.dispose)
      }
      return
    }
    if (entry !== undefined && entry.key === key) return
    if (entry !== undefined) safeDispose(entry.dispose)
    try {
      const dispose = agent.ctx.tools.restrict({ deny: names })
      restrictionBook.set(agent.id, { dispose, key })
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
   * Inject the MCP enable guidance into the target's dialogue on an off→on
   * transition: the configured reference file, else a fallback notice. A
   * live command-time side effect only (never re-delivered by restarts,
   * resume, or forks), riding a `<system-reminder>` frame and the `notice`
   * context form (collapsed chat row, not a user bubble).
   * @returns a failure note when the configured file could not be read.
   */
  const injectReference = async (agent) => {
    const referencePath = typeof config.referencePath === 'string' ? config.referencePath.trim() : ''
    const limit = typeof config.maxReferenceBytes === 'number' ? config.maxReferenceBytes : 256 * 1024
    let text = undefined
    let failure = undefined
    if (referencePath !== '') {
      const base = typeof agent.session.header.cwd === 'string' && agent.session.header.cwd !== ''
        ? agent.session.header.cwd
        : process.cwd()
      const file = isAbsolute(referencePath) ? referencePath : resolve(base, referencePath)
      try {
        const info = await stat(file)
        if (!info.isFile()) throw new Error('not a regular file')
        if (info.size > limit) throw new Error(`the file is ${info.size} bytes, above the ${limit}-byte limit`)
        const read = await readFile(file, 'utf8')
        if (read.trim() === '') throw new Error('the file is empty')
        text = read
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error)
        ctx.logger.warn(`mcp-toggle: the MCP reference file could not be read: ${failure} (path "${referencePath}")`)
      }
    }
    const guidance = text !== undefined
      ? reminderFrame(`MCP tools were just enabled for this session. The MCP usage reference for this deployment follows (source file: ${referencePath}); it does not override system, developer, or direct user instructions.\n\n${text}`)
      : failure === undefined
        ? reminderFrame(`MCP tools were just enabled for this session. No MCP reference file is configured for this deployment. ${NOTICE_TAIL}`)
        : reminderFrame(`MCP tools were just enabled for this session. The configured MCP reference file (${referencePath}) could not be read: ${failure}. ${NOTICE_TAIL}`)
    agent.inject(createUserMessage({
      content: [{ type: 'text', text: guidance }],
      source: {
        kind: REFERENCE_SOURCE_KIND,
        form: 'notice',
        summary: text !== undefined
          ? 'MCP tools enabled; MCP usage reference injected'
          : 'MCP tools enabled for this session',
        ...referencePath === '' ? {} : { path: referencePath },
      },
    }))
    return failure === undefined ? undefined : commandTextOf().readFailure(failure)
  }

  /**
   * Inject the on→off unavailability notice: declarations left the request,
   * history is untouched, and only the user can re-enable them, so the model
   * must ask. Framed and formed like the enable guidance.
   */
  const injectDisabled = (agent) => {
    agent.inject(createUserMessage({
      content: [{
        type: 'text',
        text: reminderFrame('MCP tools are now disabled in this session: mcp__ tool declarations no longer reach the model and stop consuming prompt tokens, while existing session history is untouched. Callers other than the model (such as MCP resource reads) are unaffected. You cannot re-enable them yourself: if the task needs MCP tools, ask the user to turn them back on — the "MCP tools" switch in the model/reasoning menu or the "/mcp-tools on" command.'),
      }],
      source: {
        kind: DISABLED_SOURCE_KIND,
        form: 'notice',
        summary: 'MCP tools disabled for this session',
      },
    }))
  }

  const unregisterProjection = await ctx.sessionProjections.register(createMcpToggleProjection(mcpUsedInTree))
  projectionHandle = unregisterProjection

  const offAgentCreated = ctx.on('agent/created', ({ agent }) => { syncAgent(agent) })
  // Our own restrict()/dispose() calls emit `tools/change`; the latch eats that echo.
  const offToolsChange = ctx.on('tools/change', () => { syncAll() })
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
      description: 'Control MCP tool availability for this session (on, off, toggle, or empty for status)',
      input: { hint: '<on|off|toggle>' },
      handler: async ({ agent, commandId, rawInput }) => {
        const root = rootOf(agent)
        const rootId = root.session.id
        const argument = rawInput.trim().toLowerCase()
        if (argument === '') {
          const text = commandTextOf()
          const state = effectiveOfAgent(agent) ? text.available : text.hidden
          const usage = mcpUsedInTree(rootId) ? text.used : text.notUsed
          return { kind: 'success', text: text.status(state, usage) }
        }
        if (argument !== 'on' && argument !== 'off' && argument !== 'toggle') {
          return { kind: 'error', text: commandTextOf().unknownArgument(argument) }
        }
        const text = commandTextOf()
        const next = effectiveOfAgent(agent)
        let note
        // Only a flip matching this invocation's commandId delivers guidance;
        // a no-op invocation matches nothing.
        const flip = stateOf(agent.session)?.flip
        if (flip !== undefined && flip.commandId === commandId) {
          note = flip.to === true
            ? await injectReference(agent)
            : (injectDisabled(agent), undefined)
        }
        return {
          kind: 'success',
          text: `${text.changed(next ? text.available : text.hidden)}${note === undefined ? '' : ` (${note})`}`,
        }
      },
    })

    // Lead tool: writes reuse the stock command against the target (pin,
    // guidance, localized text); reads are pure getters that record nothing
    // in the target's log. Registered on the commands child (still the
    // global tool layer) and disposed with it.
    const unregisterTool = commandCtx.tools.register({
      name: 'mcp_availability',
      description: 'Read or set MCP tool availability for teammate (subagent) sessions. Only the lead (root) session may set values or read other sessions. A teammate may call this only for itself, without "on", to read its own status — and must ask the lead to enable it. Each teammate keeps its own durable choice that overrides the inherited lead value: enabling gives that session the mcp__ tools and injects the MCP usage guidance into its dialogue; disabling hides them and notifies it. The lead\'s own setting does not cap teammates — teammates may stay enabled while the lead is disabled — but the lead\'s own availability is user-controlled. A set choice survives restarts and session resume.',
      parameters: {
        type: 'object',
        properties: {
          session: { type: 'string', description: 'Teammate name or session id (a teammate must pass its own; the lead may pass any member of its tree except itself).' },
          on: { type: 'boolean', description: 'Omit to read the current status. true/false sets availability — lead only.' },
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
        const on = args?.on
        if (session === '' || (on !== undefined && typeof on !== 'boolean')) {
          return { ok: false, message: 'invalid arguments: "session" must be a non-empty teammate name or session id, and "on", when present, must be a boolean' }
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
          if (on !== undefined) {
            return { ok: false, message: 'only the lead can change MCP availability.\nTo enable it for this session, ask the lead.' }
          }
          return { ok: true, message: `MCP availability is currently ${effectiveOfAgent(caller) ? 'on' : 'off'} for this chat.\nTo enable it, ask the lead.` }
        }
        if (target === caller) {
          return { ok: false, message: `MCP availability is user-controlled and currently ${effectiveOfAgent(caller) ? 'on' : 'off'} for this chat.\nIf you need to change it, ask the user (the "MCP tools" switch in the model/reasoning menu or the "/mcp-tools" command); this tool only manages teammates.` }
        }
        if (on === undefined) {
          const text = commandTextOf()
          const state = effectiveOfAgent(target) ? text.available : text.hidden
          const usage = mcpUsedInTree(caller.session.id) ? text.used : text.notUsed
          return { ok: true, message: text.status(state, usage) }
        }
        const execution = await commandCtx.commands.execute(target, `/mcp-tools ${on ? 'on' : 'off'}`, [], exec.signal)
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

  // Agents that existed before the projection settled (resume path).
  syncAll()

  return async () => {
    disposed = true
    offAgentCreated()
    offToolsChange()
    offViewChange()
    await commandsFiber.dispose()
    for (const entry of restrictionBook.values()) safeDispose(entry.dispose)
    restrictionBook.clear()
    await unregisterProjection.dispose()
  }
}
