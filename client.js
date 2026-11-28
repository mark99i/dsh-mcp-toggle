/**
 * dsh-mcp-toggle browser module.
 *
 * Registers the MCP tools switch into the model/reasoning menu
 * (`conversation.input.model.options`), next to the Agent Teams switch.
 * Reading state goes through the session projection wire view
 * (`useProjection('mcpTools')`); writing goes through the stock client
 * commands Remote (`ctx.remote.commands.execute`) running the host-side
 * `/mcp-tools` command registered by this plugin's host entry.
 *
 * Controls are self-contained copies of the host's native patterns (the
 * model-menu switch row, the ghost info button, and the tooltip popover),
 * per DSH client plugin practices: no harness Client package is imported
 * as a module; markup, CSS, and behavior are copied from the compiled host
 * controls and renamed under this plugin's prefix, keeping only
 * `--dsw-alias-*` theme-token references.
 */
window.__ModuleLoader__.load({
  id: 'dsh-mcp-toggle',
  factory(require) {
    const React = require('react')
    const ReactDOM = require('react-dom')
    const { useState, useRef, useEffect, cloneElement } = React
    const h = React.createElement
    const Fragment = React.Fragment

    const NS = 'mcp-toggle'
    const PROJECTION_KEY = 'mcpTools'

    const dictionaries = {
      en: {
        label: 'MCP tools',
        infoLabel: 'About MCP tools',
        description: 'While off, MCP server tools stay out of the model request and stop consuming prompt tokens. The default is on when this session has already used MCP tools. Your choice is pinned to this chat.',
        failed: 'Could not change the MCP tools setting. Try again: {message}',
      },
      ru: {
        label: 'Инструменты MCP',
        infoLabel: 'Об инструментах MCP',
        description: 'Пока выключено, инструменты MCP-серверов не попадают в запрос к модели и не расходуют токены промпта. По умолчанию включено, если в этой сессии уже использовались инструменты MCP. Ваш выбор закрепляется за этим чатом.',
        failed: 'Не удалось изменить настройку инструментов MCP. Повторите попытку: {message}',
      },
      zh: {
        label: 'MCP 工具',
        infoLabel: '关于 MCP 工具',
        description: '关闭时，MCP 服务器的工具不会进入模型请求，也不再消耗提示词 token。本会话已使用过 MCP 工具时默认开启。你的选择会固定在此会话。',
        failed: '无法更改 MCP 工具设置，请重试：{message}',
      },
      de: {
        label: 'MCP-Tools',
        infoLabel: 'Info zu MCP-Tools',
        description: 'Ausgeschaltet bleiben MCP-Server-Werkzeuge außerhalb der Modellanfrage und verbrauchen keine Prompt-Tokens. Standardmäßig aktiv, wenn diese Sitzung bereits MCP-Tools verwendet hat. Ihre Wahl ist an diesen Chat gebunden.',
        failed: 'Die MCP-Tools-Einstellung konnte nicht geändert werden. Erneut versuchen: {message}',
      },
      es: {
        label: 'Herramientas MCP',
        infoLabel: 'Acerca de las herramientas MCP',
        description: 'Mientras estén desactivadas, las herramientas de los servidores MCP quedan fuera de la solicitud del modelo y dejan de consumir tokens del prompt. Por defecto están activadas si esta sesión ya usó herramientas MCP. Tu elección queda fijada a este chat.',
        failed: 'No se pudo cambiar la configuración de herramientas MCP. Inténtalo de nuevo: {message}',
      },
      fr: {
        label: 'Outils MCP',
        infoLabel: 'À propos des outils MCP',
        description: 'Désactivés, les outils des serveurs MCP restent hors de la requête du modèle et ne consomment plus de tokens de prompt. Activés par défaut si cette session a déjà utilisé des outils MCP. Votre choix reste épinglé à cette conversation.',
        failed: 'Impossible de modifier le réglage des outils MCP. Réessayez : {message}',
      },
      ja: {
        label: 'MCP ツール',
        infoLabel: 'MCP ツールについて',
        description: 'オフの間、MCP サーバーのツールはモデルリクエストに含まれず、プロンプトトークンを消費しません。このセッションで MCP ツールを既に使用している場合は既定でオンになります。選択はこのチャットに固定されます。',
        failed: 'MCP ツール設定を変更できませんでした。再試行してください: {message}',
      },
      pt: {
        label: 'Ferramentas MCP',
        infoLabel: 'Sobre as ferramentas MCP',
        description: 'Enquanto desativadas, as ferramentas dos servidores MCP ficam fora da solicitação do modelo e deixam de consumir tokens do prompt. Ativadas por padrão se esta sessão já usou ferramentas MCP. Sua escolha fica fixada nesta conversa.',
        failed: 'Não foi possível alterar a configuração das ferramentas MCP. Tente novamente: {message}',
      },
    }

    const CSS = `
.dsh-mcp-toggle-row{position:relative;display:flex;align-items:center;justify-content:space-between;gap:16px;min-height:34px;padding:0 8px;border-radius:var(--dsw-radius-md);color:var(--dsw-alias-label-primary);font-size:13px;line-height:20px}
.dsh-mcp-toggle-label{display:inline-flex;align-items:center;gap:4px;min-width:0}
.dsh-mcp-toggle-switch{box-sizing:border-box;position:relative;flex:0 0 auto;width:36px;height:20px;padding:2px;border:0;border-radius:999px;corner-shape:round;background:var(--dsw-alias-border-l3);cursor:pointer}
.dsh-mcp-toggle-row .dsh-mcp-toggle-switch{position:static}
.dsh-mcp-toggle-switch[aria-checked=true]{background:var(--dsw-alias-brand-primary)}
.dsh-mcp-toggle-switch:disabled{cursor:default;opacity:.5}
.dsh-mcp-toggle-switch:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}
.dsh-mcp-toggle-thumb{display:block;width:16px;height:16px;border-radius:50%;corner-shape:round;background:var(--dsw-alias-label-primary-foreground);transition:transform .12s ease}
.dsh-mcp-toggle-switch[aria-checked=false] .dsh-mcp-toggle-thumb{background:var(--dsw-alias-switch-thumb)}
.dsh-mcp-toggle-switch[aria-checked=true] .dsh-mcp-toggle-thumb{transform:translate(16px)}
.dsh-mcp-toggle-switch::after{content:"";border-radius:var(--dsw-radius-md);position:absolute;inset:0}
.dsh-mcp-toggle-row:has(.dsh-mcp-toggle-switch:focus-visible){background:var(--dsw-alias-interactive-bg-hover)}
.dsh-mcp-toggle-row:has(.dsh-mcp-toggle-switch:not(:disabled)):hover{background:var(--dsw-alias-interactive-bg-hover)}
.dsh-mcp-toggle-info{box-sizing:border-box;position:relative;z-index:1;flex:none;display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;padding:0;border:none;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-caption);cursor:pointer;-webkit-app-region:no-drag}
.dsh-mcp-toggle-info:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.dsh-mcp-toggle-info:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active)}
.dsh-mcp-toggle-info:focus-visible{outline:1px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}
.dsh-mcp-toggle-bubble{display:inline-flex;align-items:safe center;gap:8px;position:fixed;z-index:100;width:max-content;box-sizing:border-box;max-width:min(50vw,calc(100vw - 24px));max-height:calc(100vh - 24px);overflow:auto;padding:3px 7px;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-tooltip-bg);color:var(--dsw-alias-tooltip-label);font-size:13px;line-height:20px;white-space:pre-line;overflow-wrap:break-word;pointer-events:none;animation:dsh-mcp-toggle-tooltip-in 150ms var(--ds-ease-in-out);-webkit-app-region:no-drag}
.dsh-mcp-toggle-bubble[data-portal]{z-index:1100}
.dsh-mcp-toggle-bubble[data-pinned]{pointer-events:auto}
.dsh-mcp-toggle-bubble[data-side=right],.dsh-mcp-toggle-bubble[data-side=left]{transform:translateY(-50%)}
.dsh-mcp-toggle-bubble[data-side=bottom]{transform:translate(-50%)}
.dsh-mcp-toggle-bubble[data-side=top]{transform:translate(-50%,-100%)}
.dsh-mcp-toggle-bubble[data-side=bottom][data-align=end]{transform:translate(-100%)}
.dsh-mcp-toggle-bubble[data-side=top][data-align=end]{transform:translate(-100%,-100%)}
@keyframes dsh-mcp-toggle-tooltip-in{0%{opacity:0}}
@media (prefers-reduced-motion:reduce){.dsh-mcp-toggle-bubble{animation:none}}
.dsh-mcp-toggle-bubble-label{min-width:0}
`

    /**
     * The host's `info-outline` icon (14×14 outline circle, dot, stem),
     * copied path-for-path from the shell's icon table and rendered at 11px
     * like the native Agent Teams info glyph.
     */
    function InfoGlyph() {
      return h('svg', {
        viewBox: '0 0 14 14', width: 11, height: 11, 'aria-hidden': 'true',
      },
        h('path', {
          fill: 'currentColor',
          d: 'M12.5757 7.00012C12.5757 3.92085 10.0794 1.42463 7.00012 1.42456C3.9208 1.42456 1.42456 3.9208 1.42456 7.00012C1.42463 10.0794 3.92085 12.5757 7.00012 12.5757C10.0793 12.5756 12.5756 10.0793 12.5757 7.00012ZM13.8002 7.00012C13.8001 10.7559 10.7559 13.8001 7.00012 13.8002C3.2443 13.8002 0.199291 10.7559 0.199219 7.00012C0.199219 3.24426 3.24426 0.199219 7.00012 0.199219C10.7559 0.199291 13.8002 3.2443 13.8002 7.00012Z',
        }),
        h('path', { fill: 'currentColor', d: 'M7.6127 3.18921V4.55986H6.38735V3.18921H7.6127Z' }),
        h('path', { fill: 'currentColor', d: 'M7.6127 5.68921V10.8109H6.38735V5.68921H7.6127Z' }))
    }

    /** Native-switch copy: the button IS the track (36×20 pill, 16px thumb sliding 16px), theme tokens only. */
    function Switch({ checked, disabled, label, onChange }) {
      return h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': checked === true,
        'aria-label': label,
        disabled: disabled === true,
        className: 'dsh-mcp-toggle-switch',
        onClick: () => { if (disabled !== true) onChange(!checked) },
      }, h('span', { className: 'dsh-mcp-toggle-thumb' }))
    }

    /** Whether the last user input came from a pointer (host input-modality copy). */
    let lastInputWasPointer = false
    let modalityHandlers = undefined

    function bindInputModality() {
      if (modalityHandlers !== undefined || typeof window === 'undefined') return
      const onPointerDown = () => { lastInputWasPointer = true }
      const onKeyDown = () => { lastInputWasPointer = false }
      window.addEventListener('pointerdown', onPointerDown, true)
      window.addEventListener('keydown', onKeyDown, true)
      modalityHandlers = () => {
        window.removeEventListener('pointerdown', onPointerDown, true)
        window.removeEventListener('keydown', onKeyDown, true)
        modalityHandlers = undefined
        lastInputWasPointer = false
      }
    }

    /** Opposite side for the tooltip's viewport flip. */
    const OPPOSITE_SIDE = { top: 'bottom', bottom: 'top', left: 'right', right: 'left' }

    /**
     * Resolve the bubble's position for one anchor rectangle: the host's
     * flip order (preferred side, its opposite, then the perpendicular
     * sides), 12px viewport margins, and clamping as the fallback.
     */
    function placeBubble(anchor, width, height, side, align, gap) {
      const margin = 12
      const viewportWidth = window.innerWidth
      const viewportHeight = window.innerHeight
      width = Math.min(width, Math.max(0, viewportWidth - margin * 2))
      height = Math.min(height, Math.max(0, viewportHeight - margin * 2))
      const clampX = (value) => Math.max(margin, Math.min(value, viewportWidth - margin - width))
      const clampY = (value) => Math.max(margin, Math.min(value, viewportHeight - margin - height))
      const vertical = side === 'top' || side === 'bottom'
      const order = [side, OPPOSITE_SIDE[side], ...(vertical ? ['right', 'left'] : ['bottom', 'top'])]
      const center = align === 'end' ? anchor.right - width : (anchor.left + anchor.right - width) / 2
      const candidates = {
        right: { left: anchor.right + 10, top: clampY((anchor.top + anchor.bottom - height) / 2) },
        left: { left: anchor.left - 10 - width, top: clampY((anchor.top + anchor.bottom - height) / 2) },
        bottom: { left: clampX(center), top: anchor.bottom + gap },
        top: { left: clampX(center), top: anchor.top - gap - height },
      }
      for (const candidate of order) {
        const spot = candidates[candidate]
        if (spot.left >= margin && spot.top >= margin
          && spot.left + width <= viewportWidth - margin && spot.top + height <= viewportHeight - margin) {
          return { ...spot, side: candidate }
        }
      }
      const fallback = candidates[side]
      return { left: clampX(fallback.left), top: clampY(fallback.top), side }
    }

    /**
     * Self-contained copy of the host Tooltip primitive's behavior: hover
     * with a delay, focus opening, click-to-pin (`openOnClick`), viewport
     * flipping, portal mounting, Escape/Tab dismissal, and outside-pointer
     * dismissal. Styled through the host's tooltip theme tokens.
     */
    function Tooltip({
      label, side = 'top', align = 'center', delayMs = 0, focusDelayMs = 0,
      gap = 8, maxWidth, portal = false, openOnClick = false, disabled = false, children,
    }) {
      const tooltipId = typeof React.useId === 'function' ? React.useId() : 'dsh-mcp-toggle-tip'
      const [pinned, setPinned] = useState(false)
      const [anchorRect, setAnchorRect] = useState(null)
      const anchorRef = useRef(null)
      const bubbleRef = useRef(null)
      const timerRef = useRef(null)
      const modalityRef = useRef({ hover: false, focus: false })
      const childProps = children.props
      const open = anchorRect !== null && !disabled
      const text = typeof label === 'function' ? label() : label

      const clearTimer = () => {
        if (timerRef.current !== null) {
          clearTimeout(timerRef.current)
          timerRef.current = null
        }
      }
      useEffect(() => clearTimer, [])

      const close = () => { setPinned(false); setAnchorRect(null) }

      const openNow = () => {
        const anchor = anchorRef.current
        if (anchor !== null) setAnchorRect(anchor.getBoundingClientRect())
      }
      const schedule = (delay) => {
        clearTimer()
        if (delay <= 0) { openNow(); return }
        timerRef.current = setTimeout(() => { timerRef.current = null; openNow() }, delay)
      }

      // Place the bubble whenever it (re)opens: measure, flip, clamp, show.
      useEffect(() => {
        const bubble = bubbleRef.current
        if (anchorRect === null || !open || bubble === null) return
        const place = () => {
          const anchor = anchorRef.current
          if (anchor === null) return
          const spot = placeBubble(anchor.getBoundingClientRect(), bubble.offsetWidth, bubble.offsetHeight, side, align, gap)
          const vertical = spot.side === 'top' || spot.side === 'bottom'
          const shiftX = vertical ? (align === 'end' ? bubble.offsetWidth : bubble.offsetWidth / 2) : 0
          const shiftY = vertical ? (spot.side === 'top' ? bubble.offsetHeight : 0) : bubble.offsetHeight / 2
          bubble.style.left = `${spot.left + shiftX}px`
          bubble.style.top = `${spot.top + shiftY}px`
          bubble.dataset.side = spot.side
          bubble.style.visibility = 'visible'
        }
        place()
        const observer = new ResizeObserver(place)
        observer.observe(bubble, { box: 'border-box' })
        window.addEventListener('resize', place)
        return () => {
          observer.disconnect()
          window.removeEventListener('resize', place)
        }
      }, [anchorRect, side, align, gap, open, pinned])

      // A pin requires click mode; a disabled tooltip drops all state.
      useEffect(() => {
        if (pinned && (disabled || !openOnClick)) setPinned(false)
        if (disabled) {
          clearTimer()
          modalityRef.current = { hover: false, focus: false }
          setAnchorRect(null)
        }
      }, [disabled, openOnClick, pinned])

      // While pinned, a pointerdown outside both elements dismisses.
      useEffect(() => {
        if (!(openOnClick && open)) return
        const onPointerDown = (event) => {
          if (!(event.target instanceof Node)) return
          if (anchorRef.current?.contains(event.target) !== true && bubbleRef.current?.contains(event.target) !== true) close()
        }
        document.addEventListener('pointerdown', onPointerDown)
        return () => document.removeEventListener('pointerdown', onPointerDown)
      }, [open, openOnClick])

      // While pinned, Escape (and Tab) dismiss; Escape stays contained.
      useEffect(() => {
        if (!(openOnClick && open)) return
        const onKeyDown = (event) => {
          if (event.key !== 'Escape' && event.key !== 'Tab') return
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
          }
          close()
        }
        document.addEventListener('keydown', onKeyDown, true)
        return () => document.removeEventListener('keydown', onKeyDown, true)
      }, [open, openOnClick])

      const bubble = !open ? false : h('span', {
        ref: bubbleRef,
        id: openOnClick ? tooltipId : undefined,
        className: 'dsh-mcp-toggle-bubble',
        'data-side': side,
        'data-portal': portal || undefined,
        'data-pinned': pinned || undefined,
        'data-align': align,
        role: 'tooltip',
        style: {
          left: `${anchorRect.left}px`,
          top: `${anchorRect.top}px`,
          visibility: 'hidden',
          ...maxWidth === undefined ? {} : { maxWidth: `min(${maxWidth}px, calc(100vw - 24px))` },
        },
      }, h('span', { className: 'dsh-mcp-toggle-bubble-label' }, text))

      const trigger = cloneElement(children, {
        ref: anchorRef,
        'aria-describedby': openOnClick && open
          ? [childProps['aria-describedby'], tooltipId].filter(Boolean).join(' ')
          : childProps['aria-describedby'],
        onPointerEnter: (event) => {
          childProps.onPointerEnter?.(event)
          if (event.pointerType === 'touch') return
          if (event.pointerType === 'mouse' && !window.matchMedia('(any-hover: hover)').matches) return
          modalityRef.current.hover = true
          schedule(delayMs)
        },
        onPointerLeave: (event) => {
          childProps.onPointerLeave?.(event)
          modalityRef.current.hover = false
          clearTimer()
          if (!pinned) close()
        },
        onPointerDown: (event) => {
          childProps.onPointerDown?.(event)
          if (event.pointerType === 'touch' && !pinned) close()
        },
        onClick: (event) => {
          childProps.onClick?.(event)
          modalityRef.current.focus = false
          clearTimer()
          if (openOnClick && !disabled && !pinned) {
            setPinned(true)
            openNow()
          } else {
            close()
          }
        },
        onFocus: (event) => {
          childProps.onFocus?.(event)
          if (!lastInputWasPointer) {
            modalityRef.current.focus = true
            schedule(focusDelayMs)
          }
        },
        onBlur: (event) => {
          childProps.onBlur?.(event)
          modalityRef.current.focus = false
          if (!modalityRef.current.hover && !modalityRef.current.focus && !pinned) close()
        },
      })

      return h(Fragment, null,
        trigger,
        portal
          ? bubble !== false && ReactDOM.createPortal(bubble, document.body)
          : bubble)
    }

    /**
     * The menu row. Renders nothing until the projection view arrives and in
     * sessions addressed to a subagent (parity with the Agent Teams switch).
     */
    function McpModeToggle(props) {
      const addressedChild = props.useSession(snapshot => snapshot.subagent !== null)
      const listedChild = props.useSessions(state => state.byId[props.sessionId]?.origin === 'subagent')
      if (addressedChild || listedChild) return null
      return h(RootMcpModeToggle, props)
    }

    /** Read and change the selection only for root sessions. */
    function RootMcpModeToggle({ useProjection, locked, reportFailure, t, select }) {
      const view = useProjection(PROJECTION_KEY)
      const [pending, setPending] = useState(false)
      if (view === undefined) return null
      const change = (enabled) => {
        setPending(true)
        void Promise.resolve(select(enabled)).then((failure) => {
          if (failure !== null && failure !== undefined) reportFailure(t('failed', { message: failure }))
        }, (error) => {
          reportFailure(t('failed', { message: error instanceof Error ? error.message : String(error) }))
        }).finally(() => { setPending(false) })
      }
      return h('div', { className: 'dsh-mcp-toggle-row' },
        h('style', null, CSS),
        h('span', { className: 'dsh-mcp-toggle-label' },
          h('span', null, t('label')),
          h(Tooltip, {
            label: t('description'),
            side: 'top',
            delayMs: 300,
            maxWidth: 300,
            portal: true,
            openOnClick: true,
          },
            h('button', {
              type: 'button',
              className: 'dsh-mcp-toggle-info',
              'aria-label': t('infoLabel'),
            }, h(InfoGlyph)))),
        h(Switch, {
          checked: view.available === true,
          disabled: locked === true || pending,
          label: t('label'),
          onChange: change,
        }))
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => {
          bindInputModality()
          return () => modalityHandlers?.()
        }, 'mcp-toggle: input modality')
        ctx.effect(() => ctx.locale.register(NS, dictionaries), 'mcp-toggle: dictionaries')
        ctx.inject(['remote', 'remote.commands'], (scope) => {
          scope.slots.inject('conversation.input.model.options', () => scope.slots.register({
            name: 'conversation.input.model.options',
            id: 'dsh-mcp-toggle',
            locale: NS,
            inject: (sessionId) => ({
              /** Save the selection through the host `/mcp-tools` command. */
              select: async (enabled) => {
                const response = await scope.remote.commands.execute(
                  sessionId,
                  `/mcp-tools ${enabled ? 'on' : 'off'}`,
                  [],
                )
                if (!response.ok) return response.error.message
                const execution = response.value
                if (execution === undefined || execution === null) return 'the command did not execute'
                if (execution.result?.kind === 'error') return execution.result.text
                return null
              },
            }),
          }, McpModeToggle))
        })
      },
    }
  },
})
