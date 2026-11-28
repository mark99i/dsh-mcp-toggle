/**
 * dsh-mcp-toggle: per-session MCP tool availability toggle.
 *
 * Adds a switch next to the Agent Teams switch in the model/reasoning menu
 * and a `/mcp-tools` session command.
 *
 * - Default (no explicit selection recorded): ON when MCP tools (`mcp__…`)
 *   were used in this session (root log or any live subagent's log), OFF
 *   otherwise — so a brand-new chat starts OFF.
 * - An explicit toggle is PINNED TO THE CHAT: the `/mcp-tools` invocation is
 *   durably recorded by the stock command executor as a `command/run` event
 *   in the session log, and this plugin derives the selection from that log.
 *   The pin survives host restarts, session resume, and compaction (the
 *   event is a log-only append, never a surface node). A forked chat starts
 *   without the parent's selection (the forked-in prefix is ignored).
 *
 * While the effective value is off, every `mcp__…` tool registration is
 * hidden from every agent of the session tree through
 * `agent.ctx.tools.restrict()`, so the tool declarations leave the LLM
 * request's `tools` array and stop consuming prompt tokens. Restrictions
 * are re-applied whenever the global tool registry changes (MCP server
 * connect/re-sync), a new agent joins the tree, or the projection view
 * changes (a recorded toggle).
 *
 * Guidance injections ride the EFFECTIVE-VALUE TRANSITIONS, not every
 * request: the projection fold records, for the `/mcp-tools` invocation
 * that changed the effective availability, a `flip` naming the command,
 * and the command handler (the single writer, shared by the model-menu
 * switch and the composer) delivers through `agent.inject()` (logged as
 * `agent/inbox/spliced`, entering the next admitted step as a user
 * message):
 *
 * - off→on — the MCP guidance: with `referencePath` configured and
 *   readable, that markdown file's content; otherwise a notice that MCP
 *   tools are enabled and their usage reference must be read according to
 *   this workspace's rules. Delivered on EVERY off→on transition, so a
 *   re-enable after a disable is reminded again; a no-op enable (already
 *   on) delivers nothing.
 * - on→off — a short notice that MCP tools are no longer available to the
 *   model in this session (declarations left the request; history is
 *   untouched) and how to enable them again.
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

/** Re-exported for consumers and tests. */
export { COMMAND_NAME, DISABLED_SOURCE_KIND, REFERENCE_SOURCE_KIND }

/**
 * Deep-freeze a plain-JSON message graph in place (the harness freezes every
 * published message; our injected content carries no live objects).
 * @param {unknown} value - graph root.
 * @returns the same root after every reachable enumerable child is frozen.
 */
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
 * Self-contained copy of the harness's `createUserMessage`: one identified,
 * deeply frozen user message. The durable wire format the Session validates
 * (non-empty `id`, `role: "user"`, `source.kind`, `content` blocks) is plain
 * JSON, so minting it here keeps this plugin free of a version-pinned
 * `@deepseek-ai/dsh-llm` dependency.
 * @param {{ content: unknown, source: unknown }} input - message content and producer source.
 * @returns the frozen user message with a fresh UUID identity.
 */
const createUserMessage = (input) =>
  deepFreeze(structuredClone({ role: 'user', ...input, id: randomUUID() }))

/** Services this plugin requires; without them it stays inactive instead of throwing. */
export const inject = ['tools', 'sessionProjections', 'agents', 'subagents']

/**
 * Plugin configuration.
 * @property {string} referencePath - workspace-relative (or absolute) path
 * of a markdown file injected into the dialogue on every off→on transition
 * of MCP tools in a chat; empty disables the file (a fallback notice is
 * injected instead).
 * @property {number} maxReferenceBytes - upper size limit for the file.
 */
export const Config = z.object({
  referencePath: z.string().default('').description('Markdown file injected into the dialogue whenever MCP tools change from off to on in a session; workspace-relative or absolute. Empty injects a fallback notice instead.'),
  maxReferenceBytes: z.number().min(1).max(4 * 1024 * 1024).default(256 * 1024).description('Maximum size of the injected reference file in bytes.'),
})

/**
 * Stable plugin-owned identity for the command definition (the harness's
 * `CommandDefinitionId` brand is a compile-time-only cast; at runtime the
 * plain string is the same value).
 */
const DEFINITION_ID = 'dsh-mcp-toggle'

/**
 * Localized user-facing result text for the `/mcp-tools` command, keyed by
 * primary language subtag (mirrors the client module's locale set). The
 * durable `command/done` record stores the text in the user's language at
 * execution time. English is the fallback.
 */
const COMMAND_TEXT = {
  en: {
    available: 'available', hidden: 'hidden', used: 'used', notUsed: 'not used',
    status: (state, usage) => `MCP tools: ${state} (session usage: ${usage}). Use "mcp-tools on", "mcp-tools off", or "mcp-tools toggle".`,
    changed: (state) => `MCP tools ${state} for this session.`,
    rootOnly: 'run "/mcp-tools" from the root session',
    unknownArgument: (argument) => `unknown argument "${argument}": use on, off, or toggle`,
    readFailure: (failure) => `the MCP reference file could not be read: ${failure}`,
  },
  ru: {
    available: 'доступны', hidden: 'скрыты', used: 'использовались', notUsed: 'не использовались',
    status: (state, usage) => `Инструменты MCP: ${state} (использование в сессии: ${usage}). Используйте "mcp-tools on", "mcp-tools off" или "mcp-tools toggle".`,
    changed: (state) => `Инструменты MCP ${state} для этой сессии.`,
    rootOnly: 'выполните "/mcp-tools" из корневой сессии',
    unknownArgument: (argument) => `неизвестный аргумент "${argument}": используйте on, off или toggle`,
    readFailure: (failure) => `не удалось прочитать справочный файл MCP: ${failure}`,
  },
  zh: {
    available: '可用', hidden: '已隐藏', used: '已使用', notUsed: '未使用',
    status: (state, usage) => `MCP 工具：${state}（会话使用情况：${usage}）。可使用 "mcp-tools on"、"mcp-tools off" 或 "mcp-tools toggle"。`,
    changed: (state) => `本会话的 MCP 工具${state}。`,
    rootOnly: '请在根会话中运行 "/mcp-tools"',
    unknownArgument: (argument) => `未知参数 "${argument}"：请使用 on、off 或 toggle`,
    readFailure: (failure) => `无法读取 MCP 参考文件：${failure}`,
  },
  de: {
    available: 'verfügbar', hidden: 'ausgeblendet', used: 'verwendet', notUsed: 'nicht verwendet',
    status: (state, usage) => `MCP-Tools: ${state} (Sitzungsnutzung: ${usage}). Verwenden Sie "mcp-tools on", "mcp-tools off" oder "mcp-tools toggle".`,
    changed: (state) => `MCP-Tools sind für diese Sitzung ${state}.`,
    rootOnly: 'führen Sie "/mcp-tools" aus der Root-Sitzung aus',
    unknownArgument: (argument) => `unbekanntes Argument "${argument}": verwenden Sie on, off oder toggle`,
    readFailure: (failure) => `die MCP-Referenzdatei konnte nicht gelesen werden: ${failure}`,
  },
  es: {
    available: 'disponibles', hidden: 'ocultas', used: 'usadas', notUsed: 'sin usar',
    status: (state, usage) => `Herramientas MCP: ${state} (uso en la sesión: ${usage}). Use "mcp-tools on", "mcp-tools off" o "mcp-tools toggle".`,
    changed: (state) => `Las herramientas MCP están ${state} en esta sesión.`,
    rootOnly: 'ejecute "/mcp-tools" desde la sesión raíz',
    unknownArgument: (argument) => `argumento desconocido "${argument}": use on, off o toggle`,
    readFailure: (failure) => `no se pudo leer el archivo de referencia de MCP: ${failure}`,
  },
  fr: {
    available: 'disponibles', hidden: 'masqués', used: 'utilisés', notUsed: 'non utilisés',
    status: (state, usage) => `Outils MCP : ${state} (utilisation dans la session : ${usage}). Utilisez « mcp-tools on », « mcp-tools off » ou « mcp-tools toggle ».`,
    changed: (state) => `Les outils MCP sont ${state} pour cette session.`,
    rootOnly: 'exécutez "/mcp-tools" depuis la session racine',
    unknownArgument: (argument) => `argument inconnu « ${argument} » : utilisez on, off ou toggle`,
    readFailure: (failure) => `impossible de lire le fichier de référence MCP : ${failure}`,
  },
  ja: {
    available: '利用可能', hidden: '非表示', used: '使用済み', notUsed: '未使用',
    status: (state, usage) => `MCP ツール: ${state}（セッションでの使用: ${usage}）。"mcp-tools on"、"mcp-tools off"、"mcp-tools toggle" を使用してください。`,
    changed: (state) => `このセッションの MCP ツールは${state}です。`,
    rootOnly: 'ルートセッションから "/mcp-tools" を実行してください',
    unknownArgument: (argument) => `不明な引数 "${argument}"": on、off、toggle のいずれかを指定してください`,
    readFailure: (failure) => `MCP リファレンスファイルを読み込めませんでした: ${failure}`,
  },
  pt: {
    available: 'disponíveis', hidden: 'ocultas', used: 'usadas', notUsed: 'não usadas',
    status: (state, usage) => `Ferramentas MCP: ${state} (uso na sessão: ${usage}). Use "mcp-tools on", "mcp-tools off" ou "mcp-tools toggle".`,
    changed: (state) => `As ferramentas MCP estão ${state} nesta sessão.`,
    rootOnly: 'execute "/mcp-tools" a partir da sessão raiz',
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
  /** Current per-agent restriction disposers keyed by agent id. */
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
   * The user's UI language for command result text, read live from the
   * stock settings service (the `locale` preference row the browser locale
   * plugin projects). English when the service, the row, or the preference
   * is absent (automatic browser-language selection stays host-invisible).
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

  /** Projection state of one session, or undefined before the handle is ready. */
  const stateOf = (session) => {
    if (projectionHandle === undefined || session === undefined) return undefined
    try {
      return projectionHandle.stateOf(session)
    } catch {
      return undefined
    }
  }

  /**
   * Whether any live member of the root's agent tree has called an `mcp__…`
   * tool (root usage included). Subagent tool calls live in the children's
   * own session logs, so the default inspects every live tree member.
   */
  const mcpUsedInTree = (rootId) => {
    for (const agent of ctx.agents.list()) {
      const root = rootOf(agent)
      if (root.session.id !== rootId) continue
      if (stateOf(agent.session)?.mcpUsed === true) return true
    }
    return false
  }

  /**
   * The chat's pinned selection, read from the root session's own projection
   * state (agent ids equal their session ids). Undefined without a recorded
   * `/mcp-tools on|off|toggle` invocation.
   */
  const selectionOf = (rootId) => {
    const root = ctx.agents.get(rootId)
    return stateOf(root?.session)?.selection
  }

  /**
   * Effective availability for one root session: the chat's pinned selection
   * when present, otherwise the session default ("used in session" → on).
   */
  const effectiveOf = (rootId) => {
    const selection = selectionOf(rootId)
    if (selection !== undefined) return selection
    return mcpUsedInTree(rootId)
  }

  /** Sorted names of every globally registered MCP tool right now. */
  const mcpGlobalNames = () => {
    const names = []
    for (const definition of ctx.tools.definitions()) {
      if (typeof definition?.name === 'string' && definition.name.startsWith('mcp__')) {
        names.push(definition.name)
      }
    }
    return names.sort()
  }

  /**
   * Reconcile one agent's restriction with the current effective state and
   * the current global MCP tool set. Idempotent: an unchanged restriction is
   * left alone.
   */
  const syncAgentInner = (agent) => {
    const rootId = rootOf(agent).session.id
    const hide = effectiveOf(rootId) === false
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

  /** Sync every live agent and forget agents that are no longer live. */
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

  /** Latched single-agent sync (event listeners). */
  const syncAgent = (agent) => reconcile(() => syncAgentInner(agent))
  /** Latched full sync (event listeners and the initial pass). */
  const syncAll = () => reconcile(syncAllInner)

  /**
   * Shared tail of the fallback notice injected when no reference file
   * could be delivered.
   */
  const NOTICE_TAIL = 'Before calling any mcp__ tool, read the MCP usage reference required by this workspace\'s rules — for example the workspace\'s AGENTS.md or the MCP handover document it names — and follow it.'

  /**
   * Wrap one injected guidance body in a complete `<system-reminder>` frame,
   * the harness's own convention for producer-supplied context riding a
   * user-role message (AGENTS.md baselines and runtime-context snapshots use
   * the same frame). A literal closing tag inside the body is escaped the
   * same way the harness escapes it, so file content cannot break the frame.
   */
  const REMINDER_CLOSE = '</system-reminder>'
  const reminderFrame = (body) => `<system-reminder>\n${body.replaceAll(REMINDER_CLOSE, '<\\/system-reminder>')}\n${REMINDER_CLOSE}`

  /**
   * Inject the MCP enable guidance into a root session's dialogue on an
   * off→on transition: the configured reference file's content when it is
   * readable, otherwise a notice that MCP tools are enabled and that their
   * usage reference must be read according to this workspace's rules.
   * Delivered on EVERY off→on transition (a no-op enable delivers nothing),
   * and never re-delivered by restarts, resume, or forks: the injection is
   * a live command-time side effect only. The text rides a
   * `<system-reminder>` frame and the source declares the chat's `notice`
   * context form with a one-line summary, so the model reads it as system
   * guidance and the chat renders it as a collapsed context row instead of
   * a user bubble.
   * @param {import('@deepseek-ai/dsh-agent').Agent} root - exact live root agent.
   * @returns {Promise<string | undefined>} a failure note when the configured
   * file could not be read, or undefined on success.
   */
  const injectReference = async (root) => {
    const referencePath = typeof config.referencePath === 'string' ? config.referencePath.trim() : ''
    const limit = typeof config.maxReferenceBytes === 'number' ? config.maxReferenceBytes : 256 * 1024
    let text = undefined
    let failure = undefined
    if (referencePath !== '') {
      const base = typeof root.session.header.cwd === 'string' && root.session.header.cwd !== ''
        ? root.session.header.cwd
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
    root.inject(createUserMessage({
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
   * Inject the MCP unavailability notice into a root session's dialogue on
   * an on→off transition: mcp__ tool declarations left the model request
   * (and stopped consuming prompt tokens), existing history is untouched,
   * and — since only the user can re-enable them — the model must ask the
   * user when a task needs MCP tools. Framed and formed like the enable
   * guidance: a `<system-reminder>` body the model reads as system
   * guidance, and a `notice` context form with a one-line summary the
   * collapsed chat row shows.
   * @param {import('@deepseek-ai/dsh-agent').Agent} root - exact live root agent.
   */
  const injectDisabled = (root) => {
    root.inject(createUserMessage({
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
  // Our own restrict()/dispose() calls emit `tools/change`; the reconcile
  // latch makes that echo a no-op instead of a loop.
  const offToolsChange = ctx.on('tools/change', () => { syncAll() })
  // A recorded toggle (or first MCP usage) changes the wire view; re-sync
  // the tree's restrictions from the new effective value. The listener runs
  // synchronously inside the committed event's session/event handling.
  const offViewChange = ctx.sessionProjections.onEventChanged((session, changes) => {
    if (!changes.some((change) => change.key === 'mcpTools')) return
    syncAll()
  })

  // The injected child is owned by this plugin's context and additionally
  // disposed explicitly below, so the command unregisters on either path.
  // The command executor durably records every invocation as a
  // `command/run` event in the session log BEFORE this handler runs, so the
  // selection (and, when the effective value changed, the fold's `flip`
  // naming this invocation's `commandId`) is already pinned when the
  // handler reads it; the handler validates, reports, and delivers the
  // transition guidance.
  const commandsFiber = ctx.inject(['commands'], (commandCtx) => commandCtx.commands.register({
    definitionId: DEFINITION_ID,
    name: COMMAND_NAME,
    description: 'Control MCP tool availability for this session (on, off, toggle, or empty for status)',
    input: { hint: '<on|off|toggle>' },
    handler: async ({ agent, commandId, rawInput }) => {
      const root = rootOf(agent)
      // The pin is a command/run event in the receiving session's log; only a
      // root invocation pins the tree it governs (the model-menu switch and
      // the root composer both address the root agent).
      if (root !== agent) {
        return { kind: 'error', text: commandTextOf().rootOnly }
      }
      const rootId = root.session.id
      const argument = rawInput.trim().toLowerCase()
      if (argument === '') {
        const text = commandTextOf()
        const state = effectiveOf(rootId) ? text.available : text.hidden
        const usage = mcpUsedInTree(rootId) ? text.used : text.notUsed
        return { kind: 'success', text: text.status(state, usage) }
      }
      if (argument !== 'on' && argument !== 'off' && argument !== 'toggle') {
        return { kind: 'error', text: commandTextOf().unknownArgument(argument) }
      }
      const text = commandTextOf()
      const next = effectiveOf(rootId)
      let note
      // This invocation changed the effective availability: deliver the
      // matching guidance — the MCP reference (or its fallback notice) on
      // off→on, the unavailability notice on on→off. A no-op invocation
      // (already in the target state) matches no flip and delivers nothing.
      const flip = stateOf(root.session)?.flip
      if (flip !== undefined && flip.commandId === commandId) {
        note = flip.to === true
          ? await injectReference(root)
          : (injectDisabled(root), undefined)
      }
      return {
        kind: 'success',
        text: `${text.changed(next ? text.available : text.hidden)}${note === undefined ? '' : ` (${note})`}`,
      }
    },
  }))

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
