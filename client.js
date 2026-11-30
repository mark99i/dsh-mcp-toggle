/**
 * dsh-mcp-toggle browser module.
 *
 * Two entry points to one host command:
 *
 * - A cell in the model/reasoning menu (next to the Agent Teams switch):
 *   "MCP tools: <current> ▸" opens a SEPARATE anchored window (the same
 *   material the shell's own menus use: CSS anchor positioning, portal,
 *   elevation surface, position-try fallbacks) listing All, Off, every
 *   configured group, and every single server as MULTI-SELECT rows —
 *   checks accumulate (a group row adds its servers, a server row adds
 *   itself), partial group coverage shows a dash, All/Off are macros.
 * - The shell's native popupSelect decoration on the bare `/mcp-tools`
 *   invocation (single-pick with search, for quick changes).
 *
 * Both settle through the stock command (`/mcp-tools <tokens>`), so the
 * durable pin, the guidance injections, and the localized result text all
 * reuse the host implementation; combined sets also stay available
 * through the argued command. Rows read the `mcpTools` projection view.
 *
 * Controls are self-contained copies of the host's native patterns,
 * per DSH client plugin practices: no harness Client package is imported
 * as a module; markup, CSS, and icon paths are copied from the host
 * controls and renamed under this plugin's prefix, keeping only
 * `--dsw-alias-*` / `--dsw-*` design-token references.
 */
window.__ModuleLoader__.load({
  id: 'dsh-mcp-toggle',
  factory(require) {
    const React = require('react')
    const { useState, useRef, useEffect } = React
    const h = React.createElement

    const NS = 'mcp-toggle'
    const PROJECTION_KEY = 'mcpTools'
    const ANCHOR_NAME = '--dsh-mcp-toggle-anchor'

    const dictionaries = {
      en: {
        label: 'MCP tools',
        all: 'All',
        off: 'Off',
        allDetail: 'Every MCP server',
        groupsHeading: 'Groups',
        serversHeading: 'Servers',
        'search.placeholder': 'Search MCP servers…',
        'search.empty': 'No MCP servers are connected.',
        'search.noResults': 'No matching rows.',
        dead: 'Offline — reconnects when access is granted',
        failed: 'Could not change the MCP tools setting. Try again: {message}',
      },
      ru: {
        label: 'Инструменты MCP',
        all: 'Все',
        off: 'Выключено',
        allDetail: 'Все MCP-серверы',
        groupsHeading: 'Группы',
        serversHeading: 'Серверы',
        'search.placeholder': 'Поиск MCP-серверов…',
        'search.empty': 'MCP-серверы не подключены.',
        'search.noResults': 'Нет подходящих строк.',
        dead: 'Недоступен — переподключится при выдаче доступа',
        failed: 'Не удалось изменить настройку инструментов MCP. Повторите попытку: {message}',
      },
      zh: {
        label: 'MCP 工具',
        all: '全部',
        off: '关闭',
        allDetail: '所有 MCP 服务器',
        groupsHeading: '分组',
        serversHeading: '服务器',
        'search.placeholder': '搜索 MCP 服务器…',
        'search.empty': '未连接 MCP 服务器。',
        'search.noResults': '没有匹配的行。',
        dead: '离线 — 授权后将重新连接',
        failed: '无法更改 MCP 工具设置，请重试：{message}',
      },
      de: {
        label: 'MCP-Tools',
        all: 'Alle',
        off: 'Aus',
        allDetail: 'Alle MCP-Server',
        groupsHeading: 'Gruppen',
        serversHeading: 'Server',
        'search.placeholder': 'MCP-Server suchen…',
        'search.empty': 'Keine MCP-Server verbunden.',
        'search.noResults': 'Keine passenden Zeilen.',
        dead: 'Offline — verbindet sich bei Berechtigung neu',
        failed: 'Die MCP-Tools-Einstellung konnte nicht geändert werden. Erneut versuchen: {message}',
      },
      es: {
        label: 'Herramientas MCP',
        all: 'Todas',
        off: 'Apagado',
        allDetail: 'Todos los servidores MCP',
        groupsHeading: 'Grupos',
        serversHeading: 'Servidores',
        'search.placeholder': 'Buscar servidores MCP…',
        'search.empty': 'No hay servidores MCP conectados.',
        'search.noResults': 'No hay filas coincidentes.',
        dead: 'Sin conexión — se reconecta al conceder acceso',
        failed: 'No se pudo cambiar la configuración de herramientas MCP. Inténtalo de nuevo: {message}',
      },
      fr: {
        label: 'Outils MCP',
        all: 'Tout',
        off: 'Désactivé',
        allDetail: 'Tous les serveurs MCP',
        groupsHeading: 'Groupes',
        serversHeading: 'Serveurs',
        'search.placeholder': 'Rechercher des serveurs MCP…',
        'search.empty': 'Aucun serveur MCP connecté.',
        'search.noResults': 'Aucune ligne correspondante.',
        dead: 'Hors ligne — se reconnecte à l’attribution de l’accès',
        failed: 'Impossible de modifier le paramètre des outils MCP. Réessayer : {message}',
      },
      ja: {
        label: 'MCP ツール',
        all: 'すべて',
        off: 'オフ',
        allDetail: 'すべての MCP サーバー',
        groupsHeading: 'グループ',
        serversHeading: 'サーバー',
        'search.placeholder': 'MCP サーバーを検索…',
        'search.empty': 'MCP サーバーが接続されていません。',
        'search.noResults': '一致する行がありません。',
        dead: 'オフライン — 付与時に再接続します',
        failed: 'MCP ツール設定を変更できませんでした。再試行してください：{message}',
      },
      pt: {
        label: 'Ferramentas MCP',
        all: 'Tudo',
        off: 'Desligado',
        allDetail: 'Todos os servidores MCP',
        groupsHeading: 'Grupos',
        serversHeading: 'Servidores',
        'search.placeholder': 'Pesquisar servidores MCP…',
        'search.empty': 'Nenhum servidor MCP conectado.',
        'search.noResults': 'Nenhuma linha correspondente.',
        dead: 'Desconectado — reconecta ao conceder acesso',
        failed: 'Não foi possível alterar a configuração das ferramentas MCP. Tente novamente: {message}',
      },
    }

    /** Host icon copies (16×16 outline set). */
    const CheckIcon = () =>
      h('svg', { viewBox: '0 0 16 16', width: 14, height: 14, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.5, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' },
        h('path', { d: 'M2.25 8.5L5.49732 11.7473C5.90519 12.1552 6.57263 12.1344 6.95426 11.7018L13.75 4' }))
    const DashIcon = () =>
      h('svg', { viewBox: '0 0 16 16', width: 14, height: 14, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.5, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' },
        h('path', { d: 'M3 8h10' }))
    const ChevronRightIcon = ({ className }) =>
      h('svg', { viewBox: '0 0 16 16', width: 12, height: 12, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.5, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', className },
        h('path', { d: 'M6 12L9.29289 8.70711C9.68342 8.31658 9.68342 7.68342 9.29289 7.29289L6 4' }))

    /**
     * Styles copied from the host's model-menu cells, model option rows,
     * and the Menu primitive's anchored portal surface, renamed under this
     * plugin's prefix; only design tokens are referenced.
     */
    const CSS = `
.dsh-mcp-toggle-cell{box-sizing:border-box;display:flex;align-items:center;gap:6px;width:auto;min-width:100%;height:34px;padding:0 8px;border:none;border-radius:var(--dsw-radius-md);background:transparent;color:var(--dsw-alias-label-primary);font-size:13px;line-height:20px;text-align:left;cursor:pointer;outline:none;anchor-name:${ANCHOR_NAME}}
.dsh-mcp-toggle-cell:focus-visible{background:var(--dsw-alias-interactive-bg-hover)}
@media (hover:hover){.dsh-mcp-toggle-cell:hover{background:var(--dsw-alias-interactive-bg-hover)}}
.dsh-mcp-toggle-cell:disabled{cursor:default;opacity:.5}
.dsh-mcp-toggle-cell-label{flex:0 0 auto;white-space:nowrap}
.dsh-mcp-toggle-cell-value{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary)}
.dsh-mcp-toggle-cell-chevron{flex:0 0 auto;width:12px;height:12px;color:var(--dsw-alias-menu-icon,var(--dsw-alias-label-tertiary))}
.dsh-mcp-toggle-surface{--dsh-mcp-toggle-window-top:max(12px,var(--dsh-frame-overlay-top,12px));position:fixed;position-anchor:${ANCHOR_NAME};top:max(var(--dsh-mcp-toggle-window-top),calc(anchor(bottom) + 4px));bottom:12px;left:max(12px,anchor(left));right:12px;justify-self:start;align-self:start;margin:0;width:max-content;height:fit-content;min-width:min(240px,calc(100vw - 24px));max-width:min(420px,calc(100vw - 24px));max-height:min(360px,calc(100dvh - 96px));z-index:1150;box-sizing:border-box;display:flex;flex-direction:column;padding:4px;border:0;border-radius:var(--dsw-radius-lg);background:var(--dsw-menu-surface-fill);backdrop-filter:var(--dsw-menu-backdrop-filter);--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);box-shadow:var(--dsw-elevation-prominent);--dsh-scrollbar-thumb:var(--dsw-alias-scrollbar-bg-l2);--dsh-scrollbar-thumb-hover:var(--dsw-alias-scrollbar-hover-l2);isolation:isolate}
.dsh-mcp-toggle-surface[data-anchor-side=top]{top:var(--dsh-mcp-toggle-window-top);bottom:max(12px,calc(anchor(top) + 4px));align-self:end}
.dsh-mcp-toggle-pane{display:flex;flex-direction:column;min-height:0;overflow-x:hidden;overflow-y:auto}
.dsh-mcp-toggle-heading{flex:0 0 auto;padding:6px 8px 2px;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}
.dsh-mcp-toggle-option{box-sizing:border-box;display:flex;align-items:center;gap:6px;width:auto;min-width:100%;min-height:34px;padding:5px 7px;border:none;border-radius:var(--dsw-radius-md);outline:none;background:transparent;color:inherit;text-align:left;cursor:pointer}
.dsh-mcp-toggle-option:focus-visible{background:var(--dsw-alias-interactive-bg-hover)}
@media (hover:hover){.dsh-mcp-toggle-option:hover{background:var(--dsw-alias-interactive-bg-hover)}}
.dsh-mcp-toggle-option:disabled{color:var(--dsw-alias-label-dimmed);cursor:default}
.dsh-mcp-toggle-option-dead .dsh-mcp-toggle-option-name{color:var(--dsw-alias-state-error-primary)}
.dsh-mcp-toggle-option-dead .dsh-mcp-toggle-option-detail{color:var(--dsw-alias-state-error-primary);opacity:.8}
.dsh-mcp-toggle-option-copy{display:flex;flex:1;flex-direction:column;min-width:0}
.dsh-mcp-toggle-option-name{overflow:hidden;color:inherit;font-size:13px;line-height:18px;font-weight:400;text-overflow:ellipsis;white-space:nowrap}
.dsh-mcp-toggle-option-detail{overflow:hidden;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:16px;text-overflow:ellipsis;white-space:nowrap}
.dsh-mcp-toggle-check{display:grid;place-items:center;flex:0 0 14px;color:var(--dsw-alias-label-primary)}
@position-try --dsh-mcp-toggle-below{top:max(var(--dsh-mcp-toggle-window-top),calc(anchor(bottom) + 4px));bottom:12px;align-self:start}
@position-try --dsh-mcp-toggle-above{top:var(--dsh-mcp-toggle-window-top);bottom:max(12px,calc(anchor(top) + 4px));align-self:end}
.dsh-mcp-toggle-surface{position-try-fallbacks:--dsh-mcp-toggle-below,--dsh-mcp-toggle-above}
`

    /** Manager-fleet states whose instance is dead (marked red in the window). */
    const DEAD_STATES = new Set(['reconnecting', 'closed', 'failed'])

    /** Whether the view is the v3 server map (else a transient legacy boolean). */
    const isSetView = (view) => view !== undefined && view !== null && typeof view.servers === 'object'

    /** The menu cell's value line: the pin in short form. */
    const summaryOf = (view, t) => {
      if (!isSetView(view)) return view?.available === true ? t('all') : t('off')
      const live = Object.keys(view.servers)
      const available = live.filter((server) => view.servers[server] === true)
      if (Array.isArray(view.tokens)) {
        if (view.tokens.length === 0) return t('off')
        if (view.tokens.length === 1 && view.tokens[0] === 'all') return t('all')
        return view.tokens.map((token) => token.replace(/^(?:g|s):/, '')).join(', ')
      }
      if (available.length === 0) return t('off')
      if (available.length === live.length) return t('all')
      return available.sort().join(', ')
    }

    /**
     * The popupSelect decoration's rows (single pick): All and Off first,
     * then every configured group, then every single server. The row
     * matching the current pin is active; a multi-token pin matches no row.
     */
    const optionsOf = (view, t) => {
      const rows = []
      const tokens = isSetView(view) && Array.isArray(view.tokens) ? view.tokens : undefined
      const live = isSetView(view) ? Object.keys(view.servers) : []
      const coversAll = live.length > 0 && live.every((server) => view.servers[server] === true)
      const activeToken = (token) => tokens !== undefined && tokens.length === 1
        && (tokens[0] === token || tokens[0] === 'g:' + token || tokens[0] === 's:' + token)
      rows.push({ id: 'on', label: t('all'), detail: t('allDetail'), section: 'general', active: tokens !== undefined ? activeToken('all') : coversAll })
      rows.push({ id: 'off', label: t('off'), section: 'general', active: tokens !== undefined && tokens.length === 0 })
      for (const group of isSetView(view) && Array.isArray(view.groups) ? view.groups : []) {
        rows.push({ id: group.id, label: group.id, detail: group.servers.join(', '), section: 'groups', active: activeToken(group.id) })
      }
      for (const server of live.sort()) {
        rows.push({ id: server, label: server, section: 'servers', active: activeToken(server) })
      }
      return rows
    }

    /** One server-set row of the menu window: full / partial / empty coverage. */
    const rowStateOf = (servers, view) => {
      let on = 0
      for (const server of servers) if (view.servers[server] === true) on += 1
      return on === servers.length && servers.length > 0 ? 'on' : on === 0 ? 'off' : 'mixed'
    }

    /**
     * The menu cell. Renders nothing until the projection view arrives and
     * in sessions addressed to a subagent (parity with the Agent Teams
     * switch). Clicking the cell opens the anchored multi-select window;
     * row clicks accumulate servers into the pin (a result that exactly
     * matches one group keeps that group's token, so a group's own
     * reference file still applies).
     */
    function McpModeToggle(props) {
      const addressedChild = props.useSession(snapshot => snapshot.subagent !== null)
      const listedChild = props.useSessions(state => state.byId[props.sessionId]?.origin === 'subagent')
      const view = props.useProjection(PROJECTION_KEY)
      const [open, setOpen] = useState(false)
      const [pending, setPending] = useState(false)
      // Fleet states fetched from the host when the window opens: the
      // projection view re-derives only on session events, so its `states`
      // field can lag a dead or recovered instance; one backend request
      // refreshes them, applied lazily when the response arrives.
      const [fetchedStates, setFetchedStates] = useState(undefined)
      const cellRef = useRef(null)
      const surfaceRef = useRef(null)
      const child = addressedChild || listedChild

      // Every hook runs before any conditional return, so the hook count
      // never depends on view arrival or session role: a page reload that
      // mounts the cell before the projection loads must not crash React.
      // While the window is open: Escape closes it (contained), a
      // pointerdown outside both the window and the cell closes it.
      useEffect(() => {
        if (!open) return undefined
        const onKey = (event) => {
          if (event.key !== 'Escape') return
          event.stopPropagation()
          setOpen(false)
        }
        const onPointer = (event) => {
          const target = event.target
          if (surfaceRef.current?.contains(target) || cellRef.current?.contains(target)) return
          setOpen(false)
        }
        document.addEventListener('keydown', onKey, true)
        document.addEventListener('pointerdown', onPointer, true)
        return () => {
          document.removeEventListener('keydown', onKey, true)
          document.removeEventListener('pointerdown', onPointer, true)
        }
      }, [open])

      if (child) return null
      if (view === undefined) return null
      const t = props.t
      const disabled = pending || props.locked === true
      const run = (arg) => {
        setPending(true)
        void Promise.resolve(props.apply(arg)).then((failure) => {
          if (failure !== null && failure !== undefined) props.reportFailure(t('failed', { message: failure }))
        }, (error) => {
          props.reportFailure(t('failed', { message: error instanceof Error ? error.message : String(error) }))
        }).finally(() => { setPending(false) })
      }

      const live = isSetView(view) ? Object.keys(view.servers).sort() : []
      const groups = isSetView(view) && Array.isArray(view.groups) ? view.groups : []
      const groupsById = new Map(groups.map((group) => [group.id, group]))
      const currentSet = () => {
        if (!isSetView(view)) return new Set()
        if (view.tokens === undefined || view.tokens === null) {
          return new Set(live.filter((server) => view.servers[server] === true))
        }
        const out = new Set()
        for (const token of view.tokens) {
          if (token === 'all') { for (const server of live) out.add(server); continue }
          if (token.startsWith('g:')) {
            const group = groupsById.get(token.slice(2))
            if (group !== undefined) { for (const server of group.servers) out.add(server); continue }
            continue
          }
          if (token.startsWith('s:')) { out.add(token.slice(2)); continue }
          const group = groupsById.get(token)
          if (group !== undefined) { for (const server of group.servers) out.add(server); continue }
          out.add(token)
        }
        return out
      }
      const sendSet = (next) => {
        if (next.size === 0) return run('off')
        if (live.length > 0 && live.every((server) => next.has(server))) return run('on')
        for (const group of groups) {
          if (group.servers.length === next.size && group.servers.every((server) => next.has(server))) return run('g:' + group.id)
        }
        run([...next].sort().map((server) => 's:' + server).join(','))
      }
      const toggleRow = (servers, turnOn) => {
        const base = currentSet()
        for (const server of servers) {
          if (turnOn) base.add(server)
          else base.delete(server)
        }
        sendSet(base)
      }

      // (The open-window Escape / outside-pointer effect runs before the
      // conditional returns above, keeping the hook order stable across
      // view arrival.)

      // Opening the window asks the host for the CURRENT fleet statuses
      // (one backend request) and applies them lazily when the response
      // arrives; the rows-section `states` const sits below the
      // closed-window early return, so the merge source is computed inline.
      const openWindow = () => {
        setOpen(true)
        setFetchedStates(undefined)
        if (typeof props.fetchStates !== 'function') return
        void props.fetchStates().then((states) => {
          if (states !== undefined && states !== null) setFetchedStates(states)
        }, () => { /* keep the projection-derived states */ })
      }
      const cell = h('button', {
        type: 'button',
        ref: cellRef,
        className: 'dsh-mcp-toggle-cell',
        disabled,
        'aria-haspopup': 'menu',
        'aria-expanded': open,
        onClick: () => { open ? setOpen(false) : openWindow() },
      },
        h('span', { className: 'dsh-mcp-toggle-cell-label' }, t('label')),
        h('span', { className: 'dsh-mcp-toggle-cell-value' }, summaryOf(view, t)),
        h(ChevronRightIcon, { className: 'dsh-mcp-toggle-cell-chevron' }))

      if (!open || !isSetView(view)) {
        return h('div', { className: 'dsh-mcp-toggle-block' }, h('style', null, CSS), cell)
      }

      const allState = rowStateOf(live, view)
      const sectionLabel = { general: t('all'), groups: t('groupsHeading'), servers: t('serversHeading') }
      const states = fetchedStates !== undefined ? fetchedStates
        : isSetView(view) && view.states !== undefined && view.states !== null ? view.states : {}
      const dead = (server) => DEAD_STATES.has(states[server])
      const rows = []
      rows.push({ key: 'on', label: t('all'), detail: t('allDetail'), state: allState, toggle: () => run('on') })
      rows.push({ key: 'off', label: t('off'), state: rowStateOf([], view) === 'off' ? 'off' : 'off', toggle: () => run('off') })
      for (const group of groups) {
        const groupDead = group.servers.length > 0 && group.servers.every(dead)
        rows.push({ key: group.id, label: group.id, detail: group.servers.join(', '), state: rowStateOf(group.servers, view), dead: groupDead, title: groupDead ? t('dead') : undefined, toggle: () => toggleRow(group.servers, rowStateOf(group.servers, view) !== 'on') })
      }
      for (const server of live) {
        rows.push({ key: server, label: server, state: rowStateOf([server], view), dead: dead(server), title: dead(server) ? t('dead') : undefined, toggle: () => toggleRow([server], view.servers[server] !== true) })
      }
      // The surface renders INSIDE the menu's DOM tree (like the shell's own
      // submenu lists, not a body portal): the parent menu then sees clicks
      // on it as inside itself and stays open, while position:fixed +
      // CSS anchoring still place it as a separate window above the rows.
      const window_ = h('div', { ref: surfaceRef, className: 'dsh-mcp-toggle-surface', role: 'menu', 'aria-label': t('label') },
        h('div', { className: 'dsh-mcp-toggle-pane' },
          rows.map((row, index) => {
            const heading = row.section !== undefined && row.section !== rows[index - 1]?.section
              ? h('div', { className: 'dsh-mcp-toggle-heading' }, sectionLabel[row.section])
              : null
            return h(React.Fragment, { key: row.key },
              heading,
              h('button', {
                type: 'button',
                role: 'menuitemcheckbox',
                'aria-checked': row.state === 'on' ? true : row.state === 'mixed' ? 'mixed' : false,
                className: row.dead === true ? 'dsh-mcp-toggle-option dsh-mcp-toggle-option-dead' : 'dsh-mcp-toggle-option',
                disabled,
                title: row.title,
                onClick: row.toggle,
              },
                h('span', { className: 'dsh-mcp-toggle-option-copy' },
                  h('span', { className: 'dsh-mcp-toggle-option-name' }, row.label),
                  row.detail === undefined ? null : h('span', { className: 'dsh-mcp-toggle-option-detail' }, row.detail)),
                row.state === 'on' ? h('span', { className: 'dsh-mcp-toggle-check' }, h(CheckIcon))
                  : row.state === 'mixed' ? h('span', { className: 'dsh-mcp-toggle-check' }, h(DashIcon)) : null))
          })))
      return h('div', { className: 'dsh-mcp-toggle-block' }, h('style', null, CSS), cell, window_)
    }

    return {
      inject: ['commandUi', 'locale', 'remote', 'remote.commands', 'sessions', 'slots'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, dictionaries), 'mcp-toggle: dictionaries')
        const t = ctx.locale.bind(NS)
        ctx.inject(['commandUi', 'sessions'], (scope) => {
          const sessions = scope.sessions
          scope.effect(() => scope.commandUi.decorate({
            name: 'mcp-tools',
            available: (session) => sessions.subagentAddress(session.sessionId) === undefined,
            ui: {
              kind: 'popupSelect',
              searchMode: 'substring',
              searchLabels: () => ({
                placeholder: t('search.placeholder'),
                empty: t('search.empty'),
                noResults: t('search.noResults'),
              }),
              options: async (session) => optionsOf(
                sessions.binding(session.sessionId)?.session?.projections?.faceOf(PROJECTION_KEY)?.getSnapshot(),
                t,
              ),
              onSelect: async (option, session) => {
                const live = sessions.binding(session.sessionId)?.session
                if (live === undefined) throw new Error('this session is not materialized yet')
                const result = await live.command(`/mcp-tools ${option.id}`)
                if (!result.ok) {
                  throw new Error(`the MCP tools switch failed: ${result.error.code}: ${result.error.message}`)
                }
                if (!result.value.matched) throw new Error('the host offers no /mcp-tools command')
              },
            },
          }), 'mcp-toggle: /mcp-tools popup decoration')
        })
        ctx.inject(['remote', 'remote.commands', 'remote.session', 'sessions', 'slots'], (scope) => {
          scope.slots.inject('conversation.input.model.options', () => scope.slots.register({
            name: 'conversation.input.model.options',
            id: 'dsh-mcp-toggle',
            locale: NS,
            inject: (sessionId) => ({
              /** Set the pin through the host `/mcp-tools` command: 'on', 'off', or a token list. */
              apply: async (arg) => {
                const line = arg === 'on' || arg === 'off' ? `/mcp-tools ${arg}` : `/mcp-tools ${String(arg)}`
                const response = await scope.remote.commands.execute(sessionId, line, [])
                if (!response.ok) return response.error.message
                const execution = response.value
                if (execution === undefined || execution === null) return 'the command did not execute'
                if (execution.result?.kind === 'error') return execution.result.text
                return null
              },
              /**
               * Fetch the CURRENT fleet statuses from the host: one backend
               * request (`remote.session.projections`, injected as the
               * `remote.session` namespace service) that re-derives the
               * projection view live — its `states` field is read from the
               * MCP manager at derivation time, so it is always fresher than
               * the last pushed row. Returns the per-server state map, or
               * undefined when nothing conclusive came back (the rows then
               * keep the pushed view's states).
               * @returns {Promise<Record<string, string> | undefined>}
               */
              fetchStates: async () => {
                let read = undefined
                try { read = scope.remote?.session?.projections } catch { read = undefined }
                if (typeof read !== 'function') return undefined
                try {
                  const response = await read({ sessionId })
                  if (response?.ok !== true) return undefined
                  const value = response.value
                  if (value?.kind !== 'sequenced') return undefined
                  const fetched = value.values?.[PROJECTION_KEY]
                  if (fetched === undefined || fetched === null || typeof fetched !== 'object') return undefined
                  const states = fetched.states
                  if (states === undefined || states === null || typeof states !== 'object') return {}
                  return states
                } catch {
                  return undefined
                }
              },
            }),
          }, McpModeToggle))
        })
      },
    }
  },
})
