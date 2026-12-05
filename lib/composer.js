/**
 * dsh-desktop-sidecar 的界面半边 —— 右侧栏「指挥台」。
 *
 * 干什么：长任务跑到一半你想改方向，就在这儿写一句、点发送（或 Ctrl+Enter）。
 * 句子写进 steer.txt，宿主那半边（lib/steer.mjs）在每一步之间读，读到就停下手上的活，
 * 按你说的改，然后继续。
 *
 * 为什么不用聊天框：模型跑一轮任务时看不到你新发的消息，只有落到磁盘上的文件才来得及。
 *
 * ⚠️ 整个模块包在 IIFE 里（DSH 把所有客户端插件拼成一个脚本，顶层 const 会撞名）。
 */
;(() => {
  const TAB_KIND = 'steer'
  const TAB_ID = 'dsh-desktop-sidecar:steer'
  const ROUTE = '/dsh-sidecar/steer'
  // 强制发送给模型看的说明：这句只讲「用户补充」，不暗示电脑操作。
  // 旧文案若写成「这是用户对电脑操作的补充要求」，模型在没操作电脑时会被误导。
  const FORCE_NOTE = '这是用户的补充要求：'

  window.__ModuleLoader__.load({
    id: 'dsh-desktop-sidecar',
    factory: (require) => {
      const React = require('react')
      const h = React.createElement
      const module = { exports: {} }
      const exports = module.exports

      const C = {
        bg: 'var(--dsw-alias-bg-base)',
        border: 'var(--dsw-alias-border-l1)',
        text: 'var(--dsw-alias-label-primary)',
        sub: 'var(--dsw-alias-label-secondary)',
        accent: 'var(--dsw-alias-brand-primary)',
      }

      function SteerPanel({ sessionId, forceSend }) {
        const [text, setText] = React.useState('')
        const [msg, setMsg] = React.useState('')
        const [busy, setBusy] = React.useState(false)
        const [forceBusy, setForceBusy] = React.useState(false)
        const [last, setLast] = React.useState('')
        const [pendingAt, setPendingAt] = React.useState(0)
        const [state, setState] = React.useState('')

        // 每 1.5 秒问一次“那句话被读走了吗”：已读 → 说明它真的停下照做了；
        // 没读 → 老实说“还躺着，等它下次动手才会看到”，不要让用户以为已经生效。
        React.useEffect(() => {
          let alive = true
          const ask = () => {
            fetch(ROUTE + '?t=' + Date.now())
              .then((r) => r.json())
              .then((d) => {
                if (!alive || !d) return
                if (d.ok && d.command) setLast(String(d.command))
                const c = d && d.consumed
                if (pendingAt && c && Number(c.at || 0) >= pendingAt) {
                  setState('read')
                  setMsg('它已经读到了，正在按你说的改')
                  setPendingAt(0)
                } else if (pendingAt) {
                  setState('waiting')
                } else if (c && c.command) {
                  setState('read')
                }
              })
              .catch(() => {})
          }
          ask()
          const t = setInterval(ask, 1500)
          return () => { alive = false; clearInterval(t) }
        }, [pendingAt])

        async function send() {
          const v = String(text || '').trim()
          if (!v || busy) return
          setBusy(true)
          try {
            const r = await fetch(ROUTE, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ command: v }),
            })
            const d = await r.json()
            if (d && d.ok) {
              setText('')
              setLast(v)
              setPendingAt(Date.now())
              setState('waiting')
              setMsg(d.working === false
                ? '写好了，但它现在没在操作电脑：下一次动手时才会看到这句'
                : '已交给它，下一步就会看到')
            } else {
              setMsg('没发出去：' + String((d && d.error) || '未知原因'))
            }
          } catch (e) {
            setMsg('连不上插件：' + String((e && e.message) || e))
          } finally {
            setBusy(false)
          }
        }

        // 强制发送走 DSH 自己的会话提示词通道：正在跑时用 steer（下一轮给模型返回时带上），
        // 空闲时用 queue（直接开下一轮）。不走 steer.txt，所以不做桌面操作也能送到模型。
        async function force() {
          const v = String(text || '').trim()
          if (!v || busy || forceBusy) return
          if (typeof forceSend !== 'function') { setMsg('强制发送不可用：当前界面拿不到会话通道'); return }
          setForceBusy(true)
          try {
            const d = await forceSend(sessionId, v)
            if (d && d.ok) {
              setText('')
              setMsg('已强制发给它：下一轮给模型返回时就会看到')
              setPendingAt(0)
              setState('')
            } else {
              setMsg('没发出去：' + String((d && d.error) || '未知原因'))
            }
          } catch (e) {
            setMsg('强制发送失败：' + String((e && e.message) || e))
          } finally {
            setForceBusy(false)
          }
        }

        function onKey(e) {
          if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey)) return
          e.preventDefault()
          if (e.shiftKey) force()
          else send()
        }

        return h(
          'div',
          { style: { padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 8, height: '100%', boxSizing: 'border-box', color: C.text } },
          h('div', { style: { fontSize: 12.5, color: C.sub, lineHeight: 1.5 } },
            '它正在操作电脑时，你在这儿写一句，它下一步就会停下来照你说的改。'),
          h('textarea', {
            value: text,
            onChange: (e) => { setText(e.target.value); if (msg) setMsg('') },
            onKeyDown: onKey,
            placeholder: '比如：第 3 题漏了，先补上再往下',
            rows: 4,
            style: {
              width: '100%', boxSizing: 'border-box', resize: 'vertical', minHeight: 76,
              padding: '8px 10px', fontSize: 13, lineHeight: 1.55, color: C.text,
              background: 'var(--dsw-alias-bg-elevated, transparent)',
              border: '1px solid ' + C.border, borderRadius: 8, outline: 'none', fontFamily: 'inherit',
            },
          }),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
            h('button', {
              onClick: send,
              disabled: busy || !String(text || '').trim(),
              style: {
                height: 30, padding: '0 14px', borderRadius: 8, border: 'none', cursor: 'pointer',
                fontSize: 13, fontWeight: 600,
                background: busy || !String(text || '').trim() ? 'var(--dsw-alias-border-l1)' : C.accent,
                color: busy || !String(text || '').trim() ? C.sub : '#fff',
              },
            }, busy ? '发送中…' : '发送'),
            h('span', { style: { fontSize: 12, color: C.sub } }, 'Ctrl+Enter'),
          ),
          // 强制发送：不打断当前操作，等下一轮把这句话交给模型。
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
            h('button', {
              onClick: force,
              disabled: busy || forceBusy || !String(text || '').trim(),
              style: {
                height: 30, padding: '0 14px', borderRadius: 8, cursor: 'pointer',
                fontSize: 13, fontWeight: 600,
                background: 'transparent',
                border: '1px solid ' + (busy || forceBusy || !String(text || '').trim() ? C.border : C.accent),
                color: busy || forceBusy || !String(text || '').trim() ? C.sub : C.accent,
              },
            }, forceBusy ? '发送中…' : '强制发送'),
            h('span', { style: { fontSize: 12, color: C.sub } }, 'Ctrl+Shift+Enter'),
            h('span', { style: { fontSize: 11.5, color: C.sub, opacity: 0.85 } }, '在下一轮给模型返回时自动发送'),
          ),
          msg ? h('div', { style: { fontSize: 12, color: msg.startsWith('已') ? C.accent : '#e5534b' } }, msg) : null,
          last ? h('div', { style: { fontSize: 11.5, color: C.sub, borderTop: '1px solid ' + C.border, paddingTop: 8, lineHeight: 1.5 } },
            '上一条：', h('span', { style: { color: C.text } }, last),
            state === 'read' ? h('span', { style: { color: C.accent } }, ' · 已被读到')
              : state === 'waiting' ? h('span', { style: { color: '#d29922' } }, ' · 还躺着，等它下一步')
              : null) : null,
        )
      }

      function SteerTitle() {
        return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
          h('span', { 'aria-hidden': 'true' }, '🎯'), h('span', null, '指挥台'))
      }

      const inject = ['slots', 'sidebarRightTabs', 'sidebarRight', 'sessions']

      function apply(ctx) {
        // 强制发送：把面板里这句话交给 DSH 的会话提示词通道。
        // 正在跑 → steer（随下一轮返回给模型）；空闲 → queue（直接开一轮）。
        const forceSend = async (sessionId, text) => {
          try {
            if (!sessionId) return { ok: false, error: '当前没有打开的会话' }
            const sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : ctx.sessions
            if (!sessions || typeof sessions.binding !== 'function') return { ok: false, error: '会话服务还没有准备好' }
            const binding = sessions.binding(sessionId)
            if (!binding || !binding.session || typeof binding.session.prompt !== 'function') {
              return { ok: false, error: '当前会话还没有连接上' }
            }
            let running = false
            try {
              const s = typeof binding.session.getSnapshot === 'function' ? binding.session.getSnapshot() : null
              running = !!(s && s.running)
            } catch (e) {}
            const r = await binding.session.prompt(
              [{ type: 'text', text: FORCE_NOTE + String.fromCharCode(10) + text }],
              running ? 'steer' : 'queue',
            )
            if (r && r.ok) return { ok: true, mode: running ? 'steer' : 'queue' }
            const err = r && r.error
            return { ok: false, error: String((err && (err.message || err.code)) || r || '模型没有接收') }
          } catch (e) {
            return { ok: false, error: String((e && e.message) || e) }
          }
        }
        try {
          ctx.inject(['sidebarRightTabs'], (scoped) => {
            const tabs = typeof scoped.get === 'function' ? scoped.get('sidebarRightTabs') : scoped.sidebarRightTabs
            if (!tabs || typeof tabs.register !== 'function') return
            tabs.register({
              id: TAB_ID,
              kind: TAB_KIND,
              keepMounted: true,
              priority: 'extension',
              title: () => '指挥台',
              guide: [{
                id: TAB_KIND,
                order: 160,
                title: () => '指挥台',
                description: () => '随时插话，让它按你说的改',
              }],
            })
          })
        } catch (e) {}
        // 自动开合：插件正在操作电脑时把「指挥台」摆出来，停手就收回去
        try {
          ctx.inject(['sidebarRight'], (scoped) => {
            const sr = typeof scoped.get === 'function' ? scoped.get('sidebarRight') : scoped.sidebarRight
            if (!sr || typeof sr.openTab !== 'function') return
            let opened = null       // 由我们自动打开的那一次（tab id 或 'pending'）
            let openedAt = 0
            let absent = 0
            let timer = null
            let openFailedAt = 0
            let closing = false     // 正在自动收起，别把它误判成“用户关的”
            let ignoring = false    // 用户亲手收起后，本轮不再抢着打开
            let wasShowing = false
            const idOf = () => {
              try {
                const a = sr.active()
                return a && (a.id || a.tabId) || null
              } catch (e) { return null }
            }
            const steerTabId = () => {
              try {
                const mounted = sr.mounted
                const sid = mounted && typeof mounted.getSnapshot === 'function' ? mounted.getSnapshot() : undefined
                if (sid === undefined || typeof sr.tabsIn !== 'function') return null
                const hit = (sr.tabsIn(sid) || []).find((t) => t && t.kind === TAB_KIND)
                return hit && (hit.id || null) || null
              } catch (e) { return null }
            }
            // 只有侧栏真的展开、且当前标签页就是指挥台，才算面板在屏幕上。
            const showing = () => {
              try {
                if (typeof sr.isExpanded === 'function' && !sr.isExpanded()) return false
                const a = sr.active()
                return !!(a && a.kind === TAB_KIND)
              } catch (e) { return false }
            }
            const tick = () => {
              const nowShowing = showing()
              if (wasShowing && !nowShowing && !closing) ignoring = true
              closing = false
              wasShowing = nowShowing
              // 用户收起/关掉了：把“我开着”这件事忘掉，下一次动手才能再打开。
              if (!nowShowing && opened !== null && Date.now() - openedAt > 1500) {
                opened = null
                openedAt = 0
                absent = 0
              }
              // 开合判断交给服务端（lib/panel.mjs）：这里只上报“我开着没、开了多久、连续空了几次”。
              const qs = '?open=' + (opened === null ? '0' : '1') + '&openedAt=' + openedAt + '&absent=' + absent
              fetch('/dsh-sidecar/active' + qs, { headers: { accept: 'application/json' } })
                .then((r) => r.json())
                .then((j) => {
                  if (!j) return
                  if (!j.active) { absent += 1; ignoring = false } else { absent = 0 }
                  const action = j.action ? j.action : (j.active ? 'open' : 'keep')
                  // 只在“它刚动过手”时才自动开：否则刚收起的面板会立刻又弹出来。
                  const justBusy = typeof j.idleMs === 'number' && j.idleMs >= 0 && j.idleMs < 8000
                  if (action === 'open' && opened === null && !ignoring && justBusy) {
                    try { sr.openTab(TAB_KIND) } catch (e) {
                      // 开不出来必须留痕：以前这里是静默 return，表现就是“指挥台永远不自己出来”。
                      if (!openFailedAt || Date.now() - openFailedAt > 30000) {
                        openFailedAt = Date.now()
                        console.warn('[dsh-desktop-sidecar] 指挥台自动打开失败：' + String((e && e.message) || e))
                      }
                      return
                    }
                    opened = steerTabId() || idOf() || 'pending'
                    openedAt = Date.now()
                    absent = 0
                    wasShowing = true
                  } else if (action === 'close' && opened !== null) {
                    const id = opened === 'pending' ? (steerTabId() || idOf()) : opened
                    closing = true
                    try {
                      // hide 只折叠右侧栏（标签页留着），下次 openTab 直接展开；close 会删掉标签页。
                      if (id && typeof sr.hide === 'function') sr.hide(id)
                      else if (id) sr.close(id)
                      else if (typeof sr.isExpanded === 'function' && sr.isExpanded()) sr.toggleExpanded()
                    } catch (e) { closing = false }
                    opened = null
                    openedAt = 0
                    absent = 0
                    wasShowing = false
                  }
                })
                .catch(() => {})
            }
            timer = setInterval(tick, 900)
            tick()
            return () => { if (timer) clearInterval(timer) }
          })
        } catch (e) {}
        try {
          ctx.inject(['slots'], (scoped) => {
            scoped.slots.inject('sidebar.right.pane.tab', () =>
              scoped.slots.register({ name: 'sidebar.right.pane.tab', key: TAB_ID },
                (props) => h(SteerPanel, { sessionId: props && props.sessionId, forceSend })))
            scoped.slots.inject('sidebar.right.pane.tab.title', () =>
              scoped.slots.register({ name: 'sidebar.right.pane.tab.title', key: TAB_ID }, SteerTitle))
          })
        } catch (e) {}
      }

      exports.inject = inject
      exports.apply = apply
      return module.exports
    },
  })
})()
