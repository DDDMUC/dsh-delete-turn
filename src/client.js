// dsh-delete-turn - browser half.
//
// Two entry points:
//
//   * the assistant reply action, mounted through the official
//     `conversation.chat.assistant-actions` list slot (the owner hands it the
//     durable message id);
//   * a per-session controller mounted through `conversation.input.overlay`
//     that renders the confirmation dialog and enhances the rows the host UI
//     exposes no action slot for: user messages, injected context rows, tool
//     cards, process rows and failure rows.
//
// Row targeting reads the official `useChat` standard hook (the ChatSnapshot
// keyed by the same `data-chat-flow-key` the DOM publishes) plus the official
// `data-chat-flow-*` anchors. No React fiber introspection and no CSS-module
// class hashing are involved, so a host UI refactor cannot silently detach the
// actions.
//
// The module is a classic client bundle (client-modules protocol): it
// registers a factory with window.__ModuleLoader__ and returns apply().
window.__ModuleLoader__.load({
  id: 'dsh-delete-turn',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const react = require('react')
    const jsxRuntime = require('react/jsx-runtime')
    const primitives = require('@deepseek-ai/dsh-client-ui-primitives')
    const { jsx, jsxs, Fragment } = jsxRuntime

    const NS = 'dsh-delete-turn'
    const ROUTE_PREFIX = '/dsh-delete-turn'
    // Minimum gap between automatic snapshot refreshes while a transcript grows.
    // The floor is 3 s; the actual gap backs off to 4x the last measured round
    // trip, so a host that is struggling is not polled harder the worse it gets.
    const REFRESH_INTERVAL_MS = 3000
    const REFRESH_BACKOFF_FACTOR = 4
    // A forced pass this often, whatever the gate says. Some things a pass reads
    // change without a childList mutation it can see: a rail mark whose row
    // collapsed by CSS, a host swept by a reload racing this instance. One cheap
    // pass per interval keeps the page self-healing without letting the cost
    // follow any event rate.
    // Self-healing backstop: re-run a pass even when no mutation woke us, for the
    // host change our observer cannot see. 2 s (0.5 Hz) was unnecessarily eager
    // for that: with the writes below now guarded, a tick that finds nothing to
    // change still walks every row and forces layout, so the interval is the
    // background cost. 15 s keeps the safety net without paying for it 30x a
    // minute.
    const PASS_SAFETY_INTERVAL_MS = 15000

    // --- preferences ----------------------------------------------------------
    //
    // One client-side preference: whether a deletion opens the confirmation
    // dialog first. It lives in localStorage - the same store the official
    // client plugins keep their view options in - so it survives reloads with no
    // host round-trip, and a subscription keeps the settings page and the delete
    // paths on one value.

    const PREFS_KEY = 'dsh-delete-turn:prefs'
    const DEFAULT_ASK = true
    // The message row's action strip is the host's own CSS-module class, so it
    // is matched by the stable fragment `_actions` rather than a hash. A plugin
    // that SHADOWS the user slot draws its own strip with its own name (issue
    // #3: `dsh-plugin-message-edit` publishes `.mtx-actions`), and then the host
    // fragment matches nothing - the host falls back to absolute positioning and
    // parks the trash above the edit button, or on the editor box itself while a
    // row is being edited.
    //
    // The list is a preference rather than a hardcoded chain so a shadow plugin's
    // author can add their own selector without patching this file: an entry
    // matches when the row contains it, and the FIRST match wins. Order matters
    // - a shadowing strip must be tried before the host's, or the host fragment
    // would win on the rows the shadower drew as well.
    const DEFAULT_ACTION_ANCHORS = ['[class*="mtx-actions"]', '[class*="_actions"]']
    const MAX_ANCHOR_ENTRIES = 8
    const MAX_ANCHOR_LENGTH = 120

    function normalizeAnchorList(value) {
      if (!Array.isArray(value)) return DEFAULT_ACTION_ANCHORS
      const out = []
      for (const entry of value) {
        if (typeof entry !== 'string') continue
        const selector = entry.trim()
        // An empty selector would match every row and move the trash onto the
        // row body; a selector that throws inside querySelector would break the
        // whole pass. Neither is allowed in from storage.
        if (selector === '' || selector.length > MAX_ANCHOR_LENGTH) continue
        if (out.includes(selector)) continue
        out.push(selector)
        if (out.length >= MAX_ANCHOR_ENTRIES) break
      }
      return out.length > 0 ? out : DEFAULT_ACTION_ANCHORS
    }

    function readStoredPrefs() {
      const fallback = { ask: DEFAULT_ASK, actionAnchors: DEFAULT_ACTION_ANCHORS }
      try {
        if (typeof window === 'undefined' || !window.localStorage) return fallback
        const raw = window.localStorage.getItem(PREFS_KEY)
        if (raw === null) return fallback
        const parsed = JSON.parse(raw)
        if (!parsed) return fallback
        return {
          ask: typeof parsed.ask === 'boolean' ? parsed.ask : DEFAULT_ASK,
          actionAnchors: normalizeAnchorList(parsed.actionAnchors),
        }
      } catch {
        // A missing or malformed entry falls back to the shipped defaults rather
        // than breaking the host: the dialog path is the safe behaviour.
        return fallback
      }
    }

    const stored = readStoredPrefs()
    let askBeforeDelete = stored.ask
    let actionAnchors = stored.actionAnchors
    const prefListeners = new Set()

    function getPrefs() {
      return { ask: askBeforeDelete, actionAnchors }
    }

    function writePrefs() {
      try {
        if (typeof window !== 'undefined' && window.localStorage) {
          window.localStorage.setItem(PREFS_KEY, JSON.stringify({ ask: askBeforeDelete, actionAnchors }))
        }
      } catch {
        // Storage that refuses writes (private mode) must not break the toggle.
      }
      for (const listener of prefListeners) {
        try {
          listener()
        } catch (error) {
          console.error('[dsh-delete-turn] preference subscriber threw:', error)
        }
      }
    }

    function setAskBeforeDelete(value) {
      const ask = value === true
      if (askBeforeDelete === ask) return
      askBeforeDelete = ask
      writePrefs()
    }

    function setActionAnchors(value) {
      const next = normalizeAnchorList(value)
      if (next.length === actionAnchors.length && next.every((entry, index) => entry === actionAnchors[index])) return
      actionAnchors = next
      writePrefs()
    }

    // The strip a row's action should land in: the first configured selector the
    // row answers to, or null when the row carries none (the caller then falls
    // back to absolute positioning). The selector travels back with the node so
    // CSS can style the injected host to that strip's own metrics instead of the
    // host default.
    function actionAnchorFor(row) {
      if (row === null || typeof row.querySelector !== 'function') return null
      for (const selector of actionAnchors) {
        let found = null
        try {
          found = row.querySelector(selector)
        } catch {
          // A selector the DOM rejects (an entry typed by hand into storage) is
          // skipped instead of taking the whole apply pass down with it.
          continue
        }
        if (found !== null && found !== undefined) return { node: found, selector }
      }
      return null
    }

    // Is the row currently being edited in place? A shadow plugin swaps the strip
    // for an editor, and there is no anchor left to land in - parking the trash
    // on the editor's own corner is what issue #3 reported. The markers are the
    // shadow plugin's, plus a bare textarea for anything else that edits in place.
    const EDITING_ROW_SELECTORS = ['.mtx-editor', '.mtx-editor-actions', '.mtx-editor-outside', 'textarea']

    function rowIsBeingEdited(row) {
      if (row === null || typeof row.querySelector !== 'function') return false
      for (const selector of EDITING_ROW_SELECTORS) {
        let found = null
        try {
          found = row.querySelector(selector)
        } catch {
          continue
        }
        if (found !== null && found !== undefined) return true
      }
      return false
    }

    function subscribePrefs(listener) {
      prefListeners.add(listener)
      return () => {
        prefListeners.delete(listener)
      }
    }

    // --- copy -----------------------------------------------------------------

    const zh = {
      'action.tooltip.message': '删除这条消息',
      'action.tooltip.turn': '删除这一轮',
      'action.tooltip.step': '删除这一步',
      'action.tooltip.reply': '删除这条回复',
      'dialog.title.message': '删除这条消息？',
      'dialog.title.turn': '删除这一轮？',
      'dialog.title.step': '删除这一步？',
      'dialog.title.reply': '删除这条回复？',
      'dialog.desc.message': '这条消息将从模型上下文中移除，并从当前转录中隐藏。原始会话日志保持不变。',
      'dialog.desc.turn': '这一轮（含你的提问、注入上下文、全部回复与工具结果）将从模型上下文中移除；它之后的轮次原样保留，在对话视图里直接接上来。',
      'dialog.desc.step': '这一步的回复与它请求的工具结果将一并从模型上下文中移除，同一回合的其它步骤保留。',
      'dialog.desc.reply': '这条回复连同它的思考、工具调用与注入上下文将从模型上下文中移除，你的提问会保留。',
      'dialog.note': '删除只影响模型后续看到的内容，不会改写历史日志。',
      'dialog.busyWarning': '当前回复正在生成；删除会先停止它，再继续。',
      'dialog.extraWarning': '这段范围里还夹着别的内容；确认后会一并移除。',
      'dialog.confirmExtra': '一并删除',
      'dialog.cancel': '取消',
      'dialog.confirm': '删除',
      'dialog.pending': '删除中…',
      'dialog.retry': '重试',
      'dialog.title.batch': '删除选中的内容？',
      'dialog.desc.batch': '选中的消息、步骤与回复将从模型上下文中一并移除；没有被选中的内容保持原样。',
      'action.tooltip.select': '多选删除',
      'action.tooltip.selected': '已选中，再点一次取消',
      'select.count': '已选',
      'select.unit': '项',
      'select.delete': '删除选中',
      'select.cancel': '取消',
      'config.ask': '删除时询问',
      'config.hint.ask': '每次删除前都会弹出确认框。',
      'config.hint.auto': '删除会直接执行，不再询问。',
      'config.summary.ask': '删除前询问',
      'config.summary.auto': '直接删除',
      'config.anchors': '按钮落点选择器',
      'config.anchors.hint': '一行一个。删除按钮插进第一个匹配到的操作栏；都不匹配时悬浮在行右上角。别的插件自己画了操作栏（比如 message-edit 的 .mtx-actions）就把它的选择器加在第一位。',
      'config.anchors.reset': '恢复默认',
      'error.invalid': '请求无效，请刷新后重试。',
      'error.session-not-active': '这个会话当前未激活，请先打开该会话再删除。',
      'error.session-not-found': '找不到该会话的日志。',
      'error.busy': '该会话正在进行中，且当前无法自动停止（可能正在压缩），请稍后重试。',
      'error.stop-failed': '删除前没能停住正在生成的那一轮（原因见详情），内容没有被删。',
      'error.internal': '删除失败：插件内部出错，可能与当前内核不兼容；内容没有被删。',
      'error.stop-timeout': '已请求停止当前生成，但该回合没有及时停下；请稍后再试。',
      'error.already-deleted': '这条内容已经从上下文中删除了。',
      'error.not-deletable': '这个位置不支持删除。',
      'error.range-not-clean': '目标区间包含其它内容，已取消删除。',
      'error.nothing-to-delete': '这个回合没有可删除的回复内容。',
      'error.stale': '会话刚刚发生了变化，请重试。',
      'error.forbidden': '请求来源不被允许。',
      'error.generic': '删除失败，请重试。',
    }

    const en = {
      'action.tooltip.message': 'Delete this message',
      'action.tooltip.turn': 'Delete this turn',
      'action.tooltip.step': 'Delete this step',
      'action.tooltip.reply': 'Delete this reply',
      'dialog.title.message': 'Delete this message?',
      'dialog.title.turn': 'Delete this turn?',
      'dialog.title.step': 'Delete this step?',
      'dialog.title.reply': 'Delete this reply?',
      'dialog.desc.message': 'This message leaves the model context and is hidden from the current transcript. The original session log stays untouched.',
      'dialog.desc.turn': 'This turn (your prompt, injected context, every reply step and tool result) leaves the model context. Later turns stay exactly where they are and simply move up in the transcript.',
      'dialog.desc.step': 'This step and the tool results it requested leave the model context together; other steps in the same turn stay.',
      'dialog.desc.reply': 'This reply leaves the model context together with its reasoning, tool calls and injected context; your prompt stays.',
      'dialog.note': 'Deletion only changes what the model sees next; the append-only log is never rewritten.',
      'dialog.busyWarning': 'A reply is still generating; deleting will stop it first.',
      'dialog.extraWarning': 'This range also covers other content; confirming removes it as well.',
      'dialog.confirmExtra': 'Delete all of it',
      'dialog.cancel': 'Cancel',
      'dialog.confirm': 'Delete',
      'dialog.pending': 'Deleting...',
      'dialog.retry': 'Retry',
      'dialog.title.batch': 'Delete the selected items?',
      'dialog.desc.batch': 'The selected messages, steps and replies leave the model context together; everything not selected stays exactly as it is.',
      'action.tooltip.select': 'Select for multi-delete',
      'action.tooltip.selected': 'Selected - click again to unselect',
      'select.count': 'Selected',
      'select.unit': '',
      'select.delete': 'Delete selected',
      'select.cancel': 'Cancel',
      'config.ask': 'Ask before deleting',
      'config.hint.ask': 'Show a confirmation dialog before every deletion.',
      'config.hint.auto': 'Delete right away without asking.',
      'config.summary.ask': 'Ask before deleting',
      'config.summary.auto': 'Delete without asking',
      'config.anchors': 'Action strip selectors',
      'config.anchors.hint': 'One per line. The delete button lands in the first strip the row answers to; when none does it floats at the row corner. A plugin that draws its own strip (message-edit publishes .mtx-actions) goes first in this list.',
      'config.anchors.reset': 'Reset to defaults',
      'error.invalid': 'Invalid request; refresh and try again.',
      'error.session-not-active': 'This session is not open in DSH; open it first.',
      'error.session-not-found': 'No session log was found for this id.',
      'error.busy': 'This session is working and cannot be stopped right now (a compaction may be running); try again in a moment.',
      'error.stop-failed': 'The generating turn could not be stopped, so nothing was deleted.',
      'error.internal': 'Delete failed: internal error (possibly a kernel API change). Nothing was deleted.',
      'error.stop-timeout': 'The running turn did not stop in time; try again in a moment.',
      'error.already-deleted': 'This content is already removed from the context.',
      'error.not-deletable': 'This position cannot be deleted.',
      'error.range-not-clean': 'The target window contains unrelated content; the delete was cancelled.',
      'error.nothing-to-delete': 'This turn has no reply content to delete.',
      'error.stale': 'The session just changed; try again.',
      'error.forbidden': 'The request origin is not allowed.',
      'error.generic': 'Delete failed; try again.',
    }

    // --- style ----------------------------------------------------------------

    const CSS = [
      '.dshdt-action{width:calc(28px + var(--dsh-content-font-delta,0px));height:calc(28px + var(--dsh-content-font-delta,0px));padding:6px;display:inline-flex;align-items:center;justify-content:center;border:none;border-radius:28px;background:transparent;color:var(--dsw-alias-label-tertiary,#8a8f98);cursor:pointer;transition:background-color .12s,color .12s}',
      '.dshdt-action:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12));color:var(--dsw-alias-state-error-primary,#d54941)}',
      '.dshdt-action:focus-visible{outline:2px solid var(--dsw-alias-button-primary-fill,#4d6bfe);outline-offset:2px}',
      '.dshdt-action:disabled{cursor:default;opacity:.4}',
      '.dshdt-action svg{width:calc(16px + var(--dsh-content-font-delta,0px));height:calc(16px + var(--dsh-content-font-delta,0px))}',
      // 用户消息的操作入口住在宿主 0.3.0 的 `conversation.chat.user-actions`
      // 槽里 —— 和宿主自己的复制按钮同一个操作栏。尺寸/圆角跟宿主的
      // MessageIconActions 对齐（28px、--dsw-radius-sm），不再是 DOM 注入那种
      // 28px 圆。
      '.dshdt-user-actions{display:inline-flex;align-items:center;gap:2px}',
      '.dshdt-user-action{width:calc(28px + var(--dsh-content-font-delta,0px));height:calc(28px + var(--dsh-content-font-delta,0px));padding:6px;display:inline-flex;align-items:center;justify-content:center;border:none;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-tertiary,#8a8f98);cursor:pointer;transition:background-color .12s,color .12s}',
      '.dshdt-user-action:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12));color:var(--dsw-alias-state-error-primary,#d54941)}',
      '.dshdt-user-action:focus-visible{outline:2px solid var(--dsw-alias-button-primary-fill,#4d6bfe);outline-offset:2px}',
      '.dshdt-user-action:disabled{cursor:default;opacity:.4}',
      '.dshdt-user-action svg{width:calc(15px + var(--dsh-content-font-delta,0px));height:calc(15px + var(--dsh-content-font-delta,0px))}',
      '.dshdt-user-turn:hover:not(:disabled){color:var(--dsw-alias-button-primary-fill,#4d6bfe)}',
      '.dshdt-action-host{display:inline-flex;align-items:center;justify-content:center}',
      '.dshdt-row{position:relative}',
      '.dshdt-floating{position:absolute;top:2px;right:6px;z-index:2;opacity:0;transition:opacity .12s}',
      '.dshdt-row:hover .dshdt-floating,.dshdt-floating:focus-within{opacity:1}',
      // While rows are being picked, every toggle has to be reachable without a hover pass over each row.
      // In the mode the hover host would only sit as an empty box over the
      // badge, so it steps out entirely instead of fading in.
      '.dshdt-select-on .dshdt-floating{display:none}',
      '[data-variant="think"]{position:relative}',
      '.dshdt-think-action{position:absolute;top:0;right:4px;opacity:0;transition:opacity .12s}',
      '[data-variant="think"]:hover .dshdt-think-action,.dshdt-think-action:focus-within{opacity:1}',
      '.dshdt-collapsing{overflow:hidden;transition:height .2s ease,opacity .14s ease,margin .2s ease,padding .2s ease}',
      '[data-dshdt-hidden="1"]{display:none!important}',
      // The second row action: delete the whole turn (prompt included). It is
      // its own class so the trash action's selector, its counts and the
      // interop contract stay exactly as they were; the row attribute turns it
      // on only where the host can plan the operation.
      '.dshdt-turn{width:calc(28px + var(--dsh-content-font-delta,0px));height:calc(28px + var(--dsh-content-font-delta,0px));padding:6px;display:none;align-items:center;justify-content:center;border:none;border-radius:28px;background:transparent;color:var(--dsw-alias-label-tertiary,#8a8f98);cursor:pointer;transition:background-color .12s,color .12s}',
      '[data-dshdt-turn="1"] .dshdt-turn{display:inline-flex}',
      '.dshdt-turn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12));color:var(--dsw-alias-button-primary-fill,#4d6bfe)}',
      '.dshdt-turn:focus-visible{outline:2px solid var(--dsw-alias-button-primary-fill,#4d6bfe);outline-offset:2px}',
      '.dshdt-turn:disabled{cursor:default;opacity:.4}',
      '.dshdt-turn svg{width:calc(16px + var(--dsh-content-font-delta,0px));height:calc(16px + var(--dsh-content-font-delta,0px))}',
      '[data-dshdt-no-target="1"] .dshdt-action{display:none!important}',
      // In multi-select the toggle is a badge pinned to the row itself: the
      // action strip of a message row only exists while the pointer is on it,
      // so a toggle parked inside that strip is invisible exactly when the
      // mode needs it.
      '.dshdt-check{width:22px;height:22px;padding:0;display:none;align-items:center;justify-content:center;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.35));border-radius:999px;background:var(--dsw-alias-bg-elevated,#fff);color:var(--dsw-alias-label-tertiary,#8a8f98);cursor:pointer;box-shadow:0 1px 4px rgba(0,0,0,.14);transition:background-color .12s,color .12s}',
      '.dshdt-select-on{position:relative;opacity:1!important}',
      '.dshdt-select-on>.dshdt-check{display:inline-flex;position:absolute;top:6px;right:6px;z-index:5}',
      '.dshdt-check:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12));color:var(--dsw-alias-button-primary-fill,#4d6bfe)}',
      '.dshdt-check:focus-visible{outline:2px solid var(--dsw-alias-button-primary-fill,#4d6bfe);outline-offset:2px}',
      '.dshdt-check svg{width:13px;height:13px}',
      '.dshdt-checked .dshdt-check{color:var(--dsw-alias-button-primary-fill,#4d6bfe)}',
      '.dshdt-checked{outline:2px solid var(--dsw-alias-button-primary-fill,#4d6bfe);outline-offset:-2px;border-radius:14px}',
      '.dshdt-action-host[data-dshdt-badge-only="1"] .dshdt-action,.dshdt-action-host[data-dshdt-badge-only="1"] .dshdt-turn{display:none!important}',
      '.dshdt-action-host[data-dshdt-badge-only="1"]{pointer-events:none}',
      '.dshdt-action-host[data-dshdt-badge-only="1"]>.dshdt-check{pointer-events:auto}',
      '.dshdt-select-on .dshdt-action,.dshdt-select-on .dshdt-turn{display:none!important}',
      // The header entry sits among the Session utilities: the same 32px pill
      // the official utilities use, icon-only to stay compact.
      '.dshdt-header-select{display:inline-flex;align-items:center;justify-content:center;gap:4px;min-width:32px;height:32px;padding:0 8px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.24));border-radius:18px;background:transparent;color:var(--dsw-alias-label-primary,inherit);font-family:var(--dsw-font-family,inherit);font-size:13px;line-height:20px;cursor:pointer;transition:background-color .12s,color .12s,border-color .12s}',
      '.dshdt-header-select:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}',
      '.dshdt-header-select:disabled{color:var(--dsw-alias-label-dimmed,#9aa0aa);cursor:wait}',
      '.dshdt-header-select svg{flex:none}',
      '.dshdt-header-select-on{color:var(--dsw-alias-button-primary-fill,#4d6bfe);border-color:var(--dsw-alias-button-primary-fill,#4d6bfe);background:var(--dsw-alias-button-primary-ghost-fill,rgba(77,107,254,.08))}',
      '.dshdt-selectbar{position:fixed;right:24px;bottom:150px;z-index:60;display:flex;align-items:center;gap:8px;padding:5px 10px;border-radius:999px;background:var(--dsw-alias-bg-elevated,#fff);color:var(--dsw-alias-label-primary,inherit);border:1px solid var(--dsw-alias-border-secondary,rgba(127,127,127,.2));box-shadow:0 4px 14px rgba(0,0,0,.12);font-size:12px}',
      '.dshdt-selectbar-count{color:var(--dsw-alias-label-secondary,#5c6270);font-size:12px;white-space:nowrap}',
      '.dshdt-dialog-text{margin:0;color:var(--dsw-alias-label-primary,inherit);font-size:14px;line-height:22px}',
      '.dshdt-dialog-note{margin:10px 0 0;color:var(--dsw-alias-label-tertiary,#8a8f98);font-size:13px;line-height:20px}',
      '.dshdt-dialog-warn{margin:10px 0 0;color:var(--dsw-alias-state-warn-primary,#a15c00);font-size:13px;line-height:20px}',
      '.dshdt-dialog-error{margin:10px 0 0;color:var(--dsw-alias-state-error-primary,#d54941);font-size:13px;line-height:20px}',
      '.dshdt-config{display:flex;flex-direction:column;gap:8px}',
      '.dshdt-config-hint{margin:0;color:var(--dsw-alias-label-tertiary,#8a8f98);font-size:13px;line-height:20px}',
      // A shadow plugin that replaces the host action strip publishes its own
      // metrics; the injected host carries the selector it landed in, so the
      // 28px circle shrinks to the strip's 26px rounded square instead of
      // standing a size proud of its neighbours (issue #3).
      '.dshdt-action-host[data-dshdt-anchor*="mtx-actions"] .dshdt-action{width:26px;height:26px;border-radius:7px}',
      '.dshdt-action-host[data-dshdt-anchor*="mtx-actions"] .dshdt-action svg{width:16px;height:16px}',
      '.dshdt-action-host[data-dshdt-anchor*="mtx-actions"]{margin-left:0}',
      // The JS hide covers the pass the observer runs; this covers the frame
      // between the editor opening and that pass, so the trash never sits on the
      // editor box even briefly.
      '[data-chat-flow-key]:has(.mtx-editor) .dshdt-floating,[data-chat-flow-key]:has(.mtx-editor-actions) .dshdt-floating,[data-chat-flow-key]:has(.mtx-editor-outside) .dshdt-floating{display:none!important}',
      '.dshdt-config-label{color:var(--dsw-alias-label-secondary,#5c6270);font-size:13px;line-height:20px}',
      '.dshdt-config-area{width:100%;box-sizing:border-box;min-height:64px;padding:8px 10px;border:1px solid var(--dsw-alias-border-secondary,rgba(127,127,127,.2));border-radius:8px;background:var(--dsw-alias-bg-elevated,#fff);color:var(--dsw-alias-label-primary,inherit);font-family:var(--dsw-font-family-mono,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:12px;line-height:18px;resize:vertical}',
      '.dshdt-config-area:focus-visible{outline:2px solid var(--dsw-alias-button-primary-fill,#4d6bfe);outline-offset:1px}',
      '.dshdt-danger{background:var(--dsw-alias-state-error-primary,#d54941)!important;color:var(--dsw-alias-label-primary-foreground,#fff)!important}',
      '@media (prefers-reduced-motion:reduce){.dshdt-collapsing{transition:none}.dshdt-floating{transition:none}}',
    ].join('')

    const TAG_ID = 'dsh-delete-turn/delete-turn.css'
    if (typeof document !== 'undefined' && document.querySelector('style[data-plugin-css=' + JSON.stringify(TAG_ID) + ']') === null) {
      const tag = document.createElement('style')
      tag.dataset.plugin = NS
      tag.dataset.pluginCss = TAG_ID
      tag.textContent = CSS
      document.head.appendChild(tag)
    }

    // --- icon -----------------------------------------------------------------

    // Hand-drawn trash glyph: lid line, trapezoid body, two ribs.
    const ICON_PATHS = [
      'M6.4 2.6h3.2',
      'M2.9 4.6h10.2',
      'M4.4 4.6l.62 7.55A1.6 1.6 0 0 0 6.61 13.6h2.78a1.6 1.6 0 0 0 1.59-1.45l.62-7.55',
      'M6.8 7.1v3.6',
      'M9.2 7.1v3.6',
    ]
    const ICON_MARKUP =
      '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
      ICON_PATHS.map(
        (d) =>
          '<path d="' + d + '" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/>',
      ).join('') +
      '</svg>'

    // Collapse glyph: a centre rail with one arrow above and one below, both
    // pointing at it - "the neighbours move up into this one's place".
    const TURN_ICON_PATHS = [
      'M3.2 8h9.6',
      'M8 2.4v4',
      'M6.3 4.7L8 6.4l1.7-1.7',
      'M8 13.6v-4',
      'M6.3 11.3L8 9.6l1.7 1.7',
    ]
    const TURN_ICON_MARKUP =
      '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
      TURN_ICON_PATHS.map(
        (d) =>
          '<path d="' + d + '" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/>',
      ).join('') +
      '</svg>'

    // Multi-select glyph: a checkbox square with a tick.
    const CHECK_ICON_PATHS = ['M2.7 2.7h10.6v10.6H2.7z', 'M5.3 8.15l1.95 2 3.5-4.05']
    const CHECK_ICON_MARKUP =
      '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
      CHECK_ICON_PATHS.map(
        (d) =>
          '<path d="' + d + '" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/>',
      ).join('') +
      '</svg>'

    function TrashIcon() {
      return jsx('svg', {
        width: 16,
        height: 16,
        viewBox: '0 0 16 16',
        fill: 'none',
        'aria-hidden': true,
        children: ICON_PATHS.map((d, index) =>
          jsx('path', { d, stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round', strokeLinejoin: 'round' }, index),
        ),
      })
    }

    // The turn-delete glyph (same paths as the DOM-injected button's markup):
    // a centre rail with two arrows pointing at it.
    function TurnIcon() {
      return jsx('svg', {
        width: 16,
        height: 16,
        viewBox: '0 0 16 16',
        fill: 'none',
        'aria-hidden': true,
        children: TURN_ICON_PATHS.map((d, index) =>
          jsx('path', { d, stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round', strokeLinejoin: 'round' }, index),
        ),
      })
    }

    // The multi-select mark: a checkbox square with a tick, so the header entry
    // reads as "select rows" rather than "delete".
    function CheckIcon() {
      return jsx('svg', {
        width: 16,
        height: 16,
        viewBox: '0 0 16 16',
        fill: 'none',
        'aria-hidden': true,
        children: CHECK_ICON_PATHS.map((d, index) =>
          jsx('path', { d, stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round', strokeLinejoin: 'round' }, index),
        ),
      })
    }

    // --- controller -----------------------------------------------------------

    class DeletionController {
      constructor(sessionId) {
        this.sessionId = sessionId
        this.listeners = new Set()
        this.inflight = null
        this.animateOnce = false
        this.view = Object.freeze({
          hidden: new Map(),
          // replacement seq -> the seq it was recorded as shadowing. See hiddenViaOf.
          hiddenVia: new Map(),
          surface: new Set(),
          // The seqs the host would accept a turn-delete for (advertised, not
          // guessed): the entry appears only on those rows.
          turnSeqs: new Set(),
          replyTurns: new Set(),
          edits: new Map(),
          markerTurns: new Set(),
          surfaceReady: false,
          surfaceThrough: -1,
          // The host reports a running turn (or a compaction) so the dialog can
          // say that a delete will stop the generation first.
          busy: false,
          loaded: false,
          loadError: false,
          dialog: null,
          // Multi-select: while `selecting` is on every deletable row offers a
          // checkbox, and one request lands every checked window at once.
          selecting: false,
          // selectionKey -> target, so a row keeps its mark across refreshes.
          selected: new Map(),
          pending: false,
          failure: null,
          // How many unrelated nodes the last attempt reported it would also
          // remove (the forced-confirmation prompt).
          foreignCount: 0,
          revision: 0,
        })
      }

      getSnapshot = () => this.view

      subscribe = (listener) => {
        this.listeners.add(listener)
        return () => {
          this.listeners.delete(listener)
        }
      }

      publish(patch) {
        this.view = Object.freeze({ ...this.view, ...patch, revision: this.view.revision + 1 })
        for (const listener of this.listeners) {
          try {
            listener()
          } catch (error) {
            console.error('[dsh-delete-turn] subscriber threw:', error)
          }
        }
      }

      consumeAnimate() {
        const value = this.animateOnce === true
        this.animateOnce = false
        return value
      }

      // Refresh the snapshot when the transcript shows events newer than the
      // last read. Throttled: a streaming turn produces many new seqs, and one
      // read per interval is enough for the ledger and the gates.
      requestRefresh() {
        // A hidden tab draws no rows and no delete buttons, so the snapshot it
        // would refresh is invisible. Skipping the poll is the single cheapest
        // win: a backgrounded window used to keep decoding a 20 MB log forever.
        if (typeof document !== 'undefined' && document.hidden === true) return
        if (this.inflight !== null) return
        const gap = Math.max(REFRESH_INTERVAL_MS, (this.lastCost || 0) * REFRESH_BACKOFF_FACTOR)
        const since = typeof this.refreshedAt === 'number' ? Date.now() - this.refreshedAt : Infinity
        if (since < gap) return
        this.load(true)
      }

      load(force) {
        if (this.inflight !== null) return this.inflight
        if (this.view.loaded && force !== true) return Promise.resolve()
        this.refreshedAt = Date.now()
        const startedAt = Date.now()
        const url = `${ROUTE_PREFIX}/state?sessionId=${encodeURIComponent(this.sessionId)}`
        const pending = fetch(url, { headers: { accept: 'application/json' } })
          .then(async (res) => {
            const data = await res.json().catch(() => ({}))
            if (!res.ok || !data.ok) throw new Error(data && data.error ? String(data.error) : `HTTP ${res.status}`)
            const hidden = new Map()
            for (const item of Array.isArray(data.hidden) ? data.hidden : []) {
              if (item && typeof item.seq === 'number') hidden.set(item.seq, typeof item.mode === 'string' ? item.mode : 'message')
            }
            const hiddenVia = hiddenViaOf(data.hidden)
            const surface = new Set()
            for (const seq of Array.isArray(data.surface) ? data.surface : []) surface.add(seq)
            const turnSeqs = new Set()
            for (const seq of Array.isArray(data.turnSeqs) ? data.turnSeqs : []) turnSeqs.add(seq)
            const replyTurns = new Set()
            for (const turn of Array.isArray(data.replyTurns) ? data.replyTurns : []) replyTurns.add(turn)
            const edits = new Map()
            for (const pair of Array.isArray(data.edits) ? data.edits : []) {
              if (Array.isArray(pair) && typeof pair[0] === 'number' && typeof pair[1] === 'number') edits.set(pair[0], pair[1])
            }
            const markerTurns = new Set()
            for (const turn of Array.isArray(data.markerTurns) ? data.markerTurns : []) {
              if (typeof turn === 'number') markerTurns.add(turn)
            }
            // 消息 id → seq：snapshot 缺行时按 key 里的 id 反查（官方的复制在，
            // 我们的删除就也该在）。
            const ids = {}
            if (data.ids !== null && typeof data.ids === 'object') {
              for (const [id, seq] of Object.entries(data.ids)) {
                if (typeof seq === 'number') ids[id] = seq
              }
            }
            const surfaceThrough = typeof data.lastSeq === 'number' ? data.lastSeq : -1
            this.publish({ hidden, hiddenVia, surface, turnSeqs, replyTurns, edits, markerTurns, ids, busy: data.busy === true, surfaceReady: true, surfaceThrough, loaded: true, loadError: false })
          })
          .catch(() => {
            this.publish({ loadError: true })
          })
          .finally(() => {
            // Remember what this round trip cost: `requestRefresh` waits
            // max(3 s, 4x this) before asking again, so a host that is already
            // slow is not polled harder the slower it gets.
            this.lastCost = Date.now() - startedAt
            this.inflight = null
          })
        this.inflight = pending
        return pending
      }

      /**
       * 撤回一条还没落盘的排队消息（宿主的输入队列）。
       *
       * @param {string} key - 行的 flow key。
       * @returns {Promise<void>} 撤回完成。
       */
      async recallQueue(key) {
        const response = await fetch(`${ROUTE_PREFIX}/queue-remove`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: this.sessionId, key }),
        })
        const data = await response.json().catch(() => ({}))
        if (!response.ok || !data.ok) throw new Error(data && data.error ? String(data.error) : `HTTP ${response.status}`)
      }

      // Entering/leaving multi-select. Leaving drops the selection, so a later
      // entry never starts with rows the user no longer sees as marked.
      setSelecting(on) {
        if (this.view.pending) return
        const selecting = on === true
        if (selecting === this.view.selecting) return
        this.publish({ selecting, selected: selecting ? this.view.selected : new Map(), dialog: null, failure: null, foreignCount: 0 })
      }

      toggleSelected(key, target) {
        if (this.view.pending || typeof key !== 'string' || key === '' || target === null || target === undefined) return
        const selected = new Map(this.view.selected)
        if (selected.has(key)) selected.delete(key)
        else selected.set(key, target)
        this.publish({ selected })
      }

      // The batch entry: with "ask" on it opens the confirmation dialog, with it
      // off it deletes straight away and only surfaces a dialog when the attempt
      // failed (a silent failure would have nowhere to go).
      requestBatch() {
        const count = this.view.selected.size
        if (count === 0 || this.view.pending) return
        if (getPrefs().ask) {
          this.publish({ dialog: { mode: 'batch', count }, failure: null, foreignCount: 0 })
          return
        }
        void this.performBatch().then((result) => {
          if (result.failure !== null) this.publish({ dialog: { mode: 'batch', count }, pending: false, failure: result.failure })
        })
      }

      // One request carries every selected target. The host fuses the windows
      // and lands them back to back, so a batch can never land half of itself.
      async performBatch(options) {
        if (this.view.pending) return { failure: null }
        const force = options !== undefined && options.force === true
        const requested = [...this.view.selected.values()]
        if (requested.length === 0) return { failure: null }
        this.publish({ pending: true, failure: null, foreignCount: 0 })
        try {
          await this.load(true)
          // A target the fresh surface no longer holds means the log moved under
          // the selection: refuse the whole batch instead of landing the part
          // that still resolves.
          const resolved = requested.map((target) => this.resolveTarget(target))
          if (resolved.some((target) => target === null || target === undefined)) {
            this.publish({ pending: false, failure: 'stale' })
            return { failure: 'stale' }
          }
          const targets = resolved.map((target) => {
            const out = { mode: target.mode }
            if (typeof target.seq === 'number') out.seq = target.seq
            if (typeof target.turn === 'number') out.turn = target.turn
            if (typeof target.messageId === 'string') out.messageId = target.messageId
            return out
          })
          const res = await fetch(`${ROUTE_PREFIX}/delete`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId: this.sessionId, targets, ...(force ? { force: true } : {}) }),
          })
          const data = await res.json().catch(() => ({}))
          if (!res.ok || !data.ok) {
            const code = data && data.code ? String(data.code) : 'generic'
            const foreignCount = data && data.details && typeof data.details.foreign === 'number' ? data.details.foreign : 0
            this.publish({ pending: false, failure: code, foreignCount })
            // `partial` means the log moved between two appends: re-read so the
            // transcript shows what actually landed, not the pre-batch picture.
            if (code === 'partial') await this.load(true)
            return { failure: code }
          }
          const hidden = new Map(this.view.hidden)
          for (const item of Array.isArray(data.hidden) ? data.hidden : []) {
            if (item && typeof item.seq === 'number') hidden.set(item.seq, typeof item.mode === 'string' ? item.mode : 'message')
          }
          const hiddenVia = new Map(this.view.hiddenVia)
          for (const [via, seq] of hiddenViaOf(data.hidden)) hiddenVia.set(via, seq)
          this.animateOnce = true
          // Leaving the mode after a landed batch keeps the next click an
          // ordinary delete: the marks are gone, so staying would only widen it.
          this.publish({ pending: false, selecting: false, dialog: null, hidden, hiddenVia, selected: new Map(), loaded: true, loadError: false })
          return { failure: null }
        } catch {
          this.publish({ pending: false, failure: 'generic' })
          return { failure: 'generic' }
        }
      }

      open(target) {
        this.load()
        this.publish({ dialog: target, failure: null })
      }

      close() {
        if (this.view.pending) return
        this.publish({ dialog: null, failure: null, foreignCount: 0 })
      }

      // `force` re-submits after the "the window also swallows N unrelated
      // nodes" report, which is the only refusal the dialog turns into a second
      // question instead of a dead end.
      async confirm(options) {
        const force = options !== undefined && options.force === true
        const target = this.view.dialog
        if (target !== null && typeof target === 'object' && target.mode === 'batch') {
          await this.performBatch({ force })
          return
        }
        await this.perform(target, { force })
      }

      // The entry every action uses. With "ask" on, it opens the confirmation
      // dialog as before. With it off, it deletes straight away - and since a
      // silent failure would have nowhere to surface, a failed attempt opens the
      // dialog carrying its error so the user can retry or cancel.
      async trigger(target) {
        if (target === null || target === undefined || this.view.pending) return
        if (getPrefs().ask) {
          this.open(target)
          return
        }
        const result = await this.perform(target)
        if (result.failure !== null) this.publish({ dialog: target, pending: false, failure: result.failure })
      }

      async perform(requested, options) {
        if (requested === null || this.view.pending) return { failure: null }
        const force = options !== undefined && options.force === true
        this.publish({ pending: true, failure: null, foreignCount: 0 })
        try {
          // The live node can move while the dialog sits open: another producer
          // (dsh-edit-turn) rewrites the message in place, and the replacement
          // this row pointed at is shadowed by the time we submit. Re-read the
          // snapshot, aim at the current chain head, and retry once when the
          // first attempt reports content that has already left the context.
          await this.load(true)
          let target = this.resolveTarget(requested)
          let result = await this.deleteOnce(target, force)
          if (!result.ok && result.code === 'already-deleted') {
            await this.load(true)
            const next = this.resolveTarget(target)
            if (next.seq !== target.seq) {
              target = next
              result = await this.deleteOnce(next, force)
            }
          }
          if (!result.ok) {
            const foreignCount = result.details && typeof result.details.foreign === 'number' ? result.details.foreign : 0
            this.publish({ pending: false, failure: result.code, foreignCount })
            return { failure: result.code }
          }
          const data = result.data
          const hidden = new Map(this.view.hidden)
          for (const item of Array.isArray(data.hidden) ? data.hidden : []) {
            if (item && typeof item.seq === 'number') hidden.set(item.seq, typeof item.mode === 'string' ? item.mode : target.mode)
          }
          const hiddenVia = new Map(this.view.hiddenVia)
          for (const [via, seq] of hiddenViaOf(data.hidden)) hiddenVia.set(via, seq)
          this.animateOnce = true
          this.publish({ pending: false, dialog: null, hidden, hiddenVia, loaded: true, loadError: false })
          return { failure: null }
        } catch {
          this.publish({ pending: false, failure: 'generic' })
          return { failure: 'generic' }
        }
      }

      // Map a dialog target onto the current chain head, so a row that another
      // producer rewrote in place is deleted through its live replacement.
      resolveTarget(target) {
        if (!target || typeof target.seq !== 'number' || this.view.edits.size === 0) return target
        const chain = chainSeqs(target.seq, this.view.edits)
        const seq = chain[chain.length - 1]
        return seq === target.seq ? target : { ...target, seq }
      }

      async deleteOnce(target, force) {
        const res = await fetch(`${ROUTE_PREFIX}/delete`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: this.sessionId, ...target, ...(force === true ? { force: true } : {}) }),
        })
        const data = await res.json().catch(() => ({}))
        if (res.ok && data.ok) return { ok: true, data }
        return {
          ok: false,
          code: data && data.code ? String(data.code) : 'generic',
          details: data && data.details ? data.details : undefined,
        }
      }

      dispose() {
        this.listeners.clear()
      }
    }

    // --- row targets ----------------------------------------------------------

    // What one Chat view node can be asked to delete, or null when the row has
    // no deletable target (system prompt head, running step, ...).
    function targetFor(node) {
      const data = node.data || {}
      switch (node.kind) {
        case 'user':
        case 'context':
        case 'steering': {
          const seq = typeof data.seq === 'number' ? data.seq : node.anchorSeq
          return typeof seq === 'number' ? { mode: 'message', seq, label: 'message' } : null
        }
        case 'tool-call': {
          const root = data.root
          const seq = root && typeof root.seq === 'number' ? root.seq : undefined
          return seq === undefined ? null : { mode: 'step', seq, label: 'step' }
        }
        // The process/disclosure row ("已思考", "用时 N 秒") deliberately gets no
        // entry: the same whole-reply delete already lives in the turn tail's
        // official action strip, so a second hover-only icon there would only
        // duplicate the same scope.
        case 'turn-error':
        case 'model-retry':
          return typeof data.turn === 'number' ? { mode: 'reply', turn: data.turn, label: 'reply' } : null
        case 'turn-tail': {
          const closing = data.closing
          if (closing && closing.finalNode && closing.finalNode.messageId !== undefined) return null
          return typeof data.turn === 'number' ? { mode: 'reply', turn: data.turn, label: 'reply' } : null
        }
        case 'assistant-step': {
          const final = data.finalNode
          if (final && final.messageId !== undefined) return null
          return final && typeof final.seq === 'number' ? { mode: 'step', seq: final.seq, label: 'step' } : null
        }
        default:
          return null
      }
    }

    // The second entry: delete the WHOLE turn the row belongs to - the prompt
    // included - as one range replace. Only a human prompt anchors it; an
    // injected context row or a reply row is not the turn's own question.
    function turnTargetFor(node) {
      if (node.kind !== 'user') return null
      const data = node.data || {}
      const seq = typeof data.seq === 'number' ? data.seq : node.anchorSeq
      return typeof seq === 'number' ? { mode: 'turn', seq, label: 'turn' } : null
    }

    // Stable identity of one selectable target across snapshot refreshes: a
    // message/step addresses a durable seq, a reply/turn a turn number. The key
    // is what the controller keys its selection map by, so a re-read that moves
    // a row's live seq cannot silently keep a stale mark.
    function selectionKey(target) {
      if (!target || typeof target !== 'object') return ''
      if (typeof target.seq === 'number') return target.mode + ':' + String(target.seq)
      if (typeof target.turn === 'number') return target.mode + ':t' + String(target.turn)
      if (typeof target.messageId === 'string') return target.mode + ':m' + target.messageId
      return ''
    }

    function seqsFor(node) {
      const data = node.data || {}
      const out = []
      const push = (value) => {
        if (typeof value === 'number' && !out.includes(value)) out.push(value)
      }
      switch (node.kind) {
        case 'user':
        case 'context':
        case 'steering':
          push(data.seq)
          break
        case 'assistant-step':
          push(node.anchorSeq)
          if (data.finalNode) push(data.finalNode.seq)
          break
        case 'tool-call':
          if (data.root) push(data.root.seq)
          break
        case 'turn-tail':
          push(node.anchorSeq)
          if (data.closing && data.closing.finalNode) push(data.closing.finalNode.seq)
          break
        case 'turn-process':
          // The process disclosure hides with its answer: a step deletion that
          // leaves the answer keeps the row, a reply deletion that removes the
          // answer collapses it.
          push(data.answerAnchorSeq)
          break
        default:
          push(node.anchorSeq)
      }
      return out
    }

    // Process group rows use the composite key `["process", anchorMemberKey,
    // part]` (ui-chat's ProcessState). The second element names the member node
    // the group is anchored to, which is the node the group row must follow.
    /**
     * 一行代表的**节点 key**。
     *
     * 宿主从 0.3.0-rc.1 起把「过程组」里的行拆成两层：`data-chat-flow-key` 变成
     * 复合 key `[nodeKey, groupPart]`（思考、工具调用这些 `process` 部分都是这样），
     * 而真正的节点 key 挪到了 `data-chat-node-key`。只用 flow-key 去找快照节点，
     * 过程行一律查不到 —— 于是删除之后它们既不隐藏、也没有按钮，就留在屏幕上
     * （issue #10：删掉回复，它前面的思考还在）。
     *
     * 旧宿主没有 `data-chat-node-key`，这时回落到 flow-key，两边都成立。
     *
     * @param {Element} row - 转录里的一行。
     * @returns {string|null} 节点 key；两样都没有时为 null。
     */
    function nodeKeyOf(row) {
      if (row === null || typeof row.getAttribute !== 'function') return null
      const nodeKey = row.getAttribute('data-chat-node-key')
      if (typeof nodeKey === 'string' && nodeKey !== '') return nodeKey
      const flowKey = row.getAttribute('data-chat-flow-key')
      if (typeof flowKey === 'string' && flowKey !== '') return flowKey
      return null
    }

    /**
     * 复合 key 指向的那个节点 key。
     *
     * 两种形状都认：
     *   - 旧宿主：`["process", "<memberKey>", "<part>"]`，锚点在第 2 项；
     *   - 0.3.0 起：`["<nodeKey>", "<groupPart>"]`，锚点在第 1 项。
     *
     * 只认旧形状时，新版过程行（思考、工具调用）全部解析不出来，删除之后
     * 它们留在原地 —— 那正是 issue #10 看到的现象。
     *
     * @param {string} key - 行上的 flow/group key。
     * @returns {string|undefined} 锚点节点 key；不是复合 key 时为 undefined。
     */
    function groupAnchorKey(key) {
      if (typeof key !== 'string' || !key.startsWith('[')) return undefined
      let parsed
      try {
        parsed = JSON.parse(key)
      } catch {
        // not a composite key
        return undefined
      }
      if (!Array.isArray(parsed)) return undefined
      // 旧形状：["process", memberKey, part]
      if (parsed[0] === 'process' && typeof parsed[1] === 'string') return parsed[1]
      // 0.3.0 起：["<nodeKey>", "<groupPart>"]
      if (parsed.length === 2 && typeof parsed[0] === 'string' && parsed[0] !== '' && typeof parsed[1] === 'string') {
        return parsed[0]
      }
      return undefined
    }

    /**
     * 这一行是不是宿主画的「过程组外壳」（`data-step-process` / `data-chat-group-key`）。
     *
     * 外壳自己不带节点，所以既查不到快照、也不该有按钮；它该跟着自己那一组的
     * 成员一起消失。
     *
     * @param {Element} row - 转录里的一行。
     * @returns {boolean} 是过程组外壳时为 true。
     */
    function isProcessGroupSeat(row) {
      if (row === null || typeof row.getAttribute !== 'function') return false
      return row.getAttribute('data-chat-group-key') !== null || row.getAttribute('data-step-process') !== null
    }

    // Other producers can rewrite a message in place through a replacement
    // (dsh-edit-turn does this for an edited message). The transcript row then
    // stays anchored to the original seq while the model context holds the
    // replacement, so the host exposes `edits: from -> to`. A row is live while
    // any seq of its chain is on the surface, and an action must address the
    // chain head.
    function chainSeqs(seq, edits) {
      const out = [seq]
      const seen = new Set([seq])
      let current = seq
      for (let hop = 0; hop < 64; hop += 1) {
        const next = edits.get(current)
        if (typeof next !== 'number' || seen.has(next)) break
        out.push(next)
        seen.add(next)
        current = next
      }
      return out
    }

    function expandSeqs(seqs, edits) {
      if (edits.size === 0) return seqs
      const out = []
      for (const seq of seqs) {
        for (const value of chainSeqs(seq, edits)) {
          if (!out.includes(value)) out.push(value)
        }
      }
      return out
    }

    function liveTarget(target, edits) {
      if (!target || typeof target.seq !== 'number' || edits.size === 0) return target
      const chain = chainSeqs(target.seq, edits)
      const seq = chain[chain.length - 1]
      return seq === target.seq ? target : { ...target, seq }
    }

    // Index a deletion by the REPLACEMENT it landed, not only by the seq it
    // shadowed. A deleted message leaves a carrier standing in its row, and the
    // transcript row names the live node (the carrier), so a row checked against
    // 'hidden' alone never matches: the deletion succeeds, the model context
    // loses the message, and the row is simply never hidden - an empty bubble
    // left behind. The link is already on every hidden entry ('replacement'), so
    // it is indexed here rather than derived from 'edits': that chain
    // deliberately excludes this plugin's own carriers (they rewrite context,
    // not content) and so cannot bridge the gap.
    function hiddenViaOf(items) {
      const via = new Map()
      for (const item of Array.isArray(items) ? items : []) {
        if (item && typeof item.seq === 'number' && typeof item.replacement === 'number') via.set(item.replacement, item.seq)
      }
      return via
    }

    function isRowHidden(hidden, hiddenVia, seqs) {
      for (const seq of seqs) {
        if (hidden.has(seq)) return true
        if (hiddenVia !== undefined && hiddenVia.has(seq)) return true
      }
      return false
    }

    // --- dom enhancement ------------------------------------------------------

    // Every node this plugin injects carries its own namespace attribute
    // (interop contract I3). Two lookups depend on it: an injection adopts the
    // host an earlier apply left in the row instead of stacking a second button
    // beside it, and a dispose finds its own nodes again. A WeakMap can do
    // neither job on its own - it dies with the module instance while the DOM
    // does not, and a re-apply (HMR, plugin toggle, bundle-group reload) starts
    // with fresh module state over the very same page.
    const HOST_MARK = 'data-dshdt-action-host'
    const TURN_CLASS = 'dshdt-turn'
    const THINK_MARK = 'data-dshdt-think-action'
    const HOST_CLASS = 'dshdt-action-host'
    const THINK_CLASS = 'dshdt-think-action'

    let rowActions = new WeakMap()
    let thinkActions = new WeakMap()

    // 宿主 0.3.0 起给「开启一轮的用户消息」提供了官方操作槽
    // `conversation.chat.user-actions`。它存在时，用户消息的「删除这条消息 /
    // 删除这一轮」由槽渲染（宿主自己的操作栏里），DOM 注入的主机只保留多选框。
    // 由 `apply()` 里的 slots.inject 回调设置：槽的声明出现时 true，收回时 false。
    let userActionsSlotActive = false

    /** The namespace every node this plugin creates carries in its class list. */
    const OWN_CLASS_PREFIX = 'dshdt-'

    /**
     * Whether `node` is a node this plugin injected rather than one the host drew.
     *
     * The transcript rows are the host's: this plugin only adds classes to them,
     * so a row stays foreign even after it carries `dshdt-row`.
     *
     * @param node - a node named by a MutationRecord, possibly a text node.
     * @returns true only for this plugin's own injected elements.
     */
    function isOwnNode(node) {
      if (node === null || typeof node !== 'object' || node.nodeType !== 1) return false
      if (typeof node.getAttribute === 'function' && node.getAttribute('data-chat-flow-key') !== null) return false
      const className = typeof node.className === 'string' ? node.className : ''
      return className.split(/\s+/).some((token) => token.startsWith(OWN_CLASS_PREFIX))
    }

    /**
     * Whether a batch of MutationRecords reports nothing but this plugin's own
     * moves.
     *
     * The overlay observes `document.body` so that a row the host appends is
     * picked up, and `applyDom` writes into that same subtree. Re-appending an
     * injected host is a childList change, so the observer hands the plugin back
     * its own write: every pass schedules the next one and the loop never ends.
     * Measured on a long idle transcript: one core pegged, host moves and style
     * recalculations in the hundreds per second, frame rate collapsing to single
     * digits.
     *
     * A batch with no records carries no news and is left to the caller, which
     * keeps a hand-driven pass working; a batch that names any host node is
     * news, so it is never filtered.
     *
     * @param records - the records the observer delivered.
     * @returns true when the pass has nothing new to react to.
     */
    function isOwnMutationBatch(records) {
      if (!Array.isArray(records) || records.length === 0) return false
      for (const record of records) {
        if (record === null || typeof record !== 'object' || record.type !== 'childList') return false
        const nodes = Array.from(record.addedNodes || []).concat(Array.from(record.removedNodes || []))
        for (const node of nodes) if (!isOwnNode(node)) return false
      }
      return true
    }

    /**
     * Whether a delivered batch can change anything a pass reads.
     *
     * A text node cannot carry a flow key, open an in-place editor or publish an
     * action strip, so a batch that only inserts or removes text is the host
     * rewriting streamed markdown in place - not news for this plugin. Waking a
     * pass for it is what made the pass rate follow the token rate.
     *
     * An empty batch is a hand-driven pass (tests and diagnostics deliver one on
     * purpose), so it always counts.
     *
     * @param records - the records the observer delivered.
     * @returns true when the batch is worth a pass.
     */
    function mutationWakesPass(records) {
      if (!Array.isArray(records) || records.length === 0) return true
      for (const record of records) {
        if (record === null || typeof record !== 'object' || record.type !== 'childList') continue
        const nodes = Array.from(record.addedNodes || []).concat(Array.from(record.removedNodes || []))
        for (const node of nodes) {
          if (node === null || typeof node !== 'object') continue
          if (node.nodeType !== 1) continue
          // A batch that also names one of our own hosts is still not news on its
          // own: `isOwnMutationBatch` only filters batches made of NOTHING else.
          if (isOwnNode(node)) continue
          return true
        }
      }
      return false
    }

    function isThinkHost(host) {
      return host.getAttribute(THINK_MARK) === '1' || host.classList.contains(THINK_CLASS)
    }

    // Our own host inside `scope` (a message row, a reasoning card), when an
    // earlier apply left one behind. The namespace attribute is the lookup the
    // injector must run before building anything; the class is the fallback for
    // a host injected by a build that predates the attribute, so an upgrade
    // adopts that one too instead of stacking a ghost next to it. Only nodes
    // carrying this plugin's own attribute or class can ever match (I3).
    function findOwnedHost(scope, wantThink) {
      for (const host of scope.querySelectorAll('[' + HOST_MARK + '="1"]')) {
        if (isThinkHost(host) === wantThink) return host
      }
      for (const host of scope.querySelectorAll('.' + HOST_CLASS)) {
        if (isThinkHost(host) === wantThink) return host
      }
      return null
    }

    // Reuse `host` - stamping the namespace on a node an older build left, and
    // rebuilding a button it lost - or build the host this injection needs.
    function adoptHost(host, kind) {
      if (host === null) host = document.createElement('span')
      host.className = kind === 'think' ? HOST_CLASS + ' ' + THINK_CLASS : HOST_CLASS
      host.setAttribute(HOST_MARK, '1')
      if (kind === 'think') host.setAttribute(THINK_MARK, '1')
      let button = host.querySelector('button.dshdt-action')
      if (button === null) {
        button = document.createElement('button')
        button.type = 'button'
        button.className = 'dshdt-action dshdt-row-action'
        button.innerHTML = ICON_MARKUP
        host.appendChild(button)
      }
      // The row host carries this plugin's second action as well: delete the
      // whole turn. It rides in the SAME host -
      // the trash action's namespace, its selector and its one-host-per-row
      // contract are untouched - under its own class, and the reasoning host
      // never gets one (a reasoning card owns no turn).
      let turn = null
      if (kind !== 'think') {
        turn = host.querySelector('.' + TURN_CLASS)
        if (turn === null) {
          turn = document.createElement('button')
          turn.type = 'button'
          turn.className = TURN_CLASS + ' dshdt-row-action'
          turn.innerHTML = TURN_ICON_MARKUP
          host.appendChild(turn)
        }
      }
      // The multi-select checkbox rides in the same host (same namespace, same
      // adoption rule); it is only ever VISIBLE while the mode is on.
      let check = null
      if (kind !== 'think') {
        check = host.querySelector('.dshdt-check')
        if (check === null) {
          check = document.createElement('button')
          check.type = 'button'
          check.className = 'dshdt-check dshdt-row-action'
          check.innerHTML = CHECK_ICON_MARKUP
          host.appendChild(check)
        }
      }
      return { host, button, turn, check }
    }

    // Drop every node this plugin injected. Matched through this plugin's own
    // namespace, never by position: the host's own buttons, a sibling plugin's
    // nodes and the React-rendered overlay are not ours to remove (I3). Nodes
    // React owns are deliberately left alone - removing one behind React's back
    // breaks its own unmount. The style tag stays too: it is deduplicated by its
    // own marker further up, and dropping it here would strip the CSS from an
    // instance that has already re-applied.
    function sweepInjectedNodes() {
      for (const host of document.querySelectorAll('[' + HOST_MARK + '="1"]')) host.remove()
      for (const host of document.querySelectorAll('.' + HOST_CLASS)) host.remove()
      // A toggle parked on a row is not inside any host, so it is swept by name.
      for (const node of document.querySelectorAll('.dshdt-check')) node.remove()
      // These entries now point at detached nodes; the next injection re-adopts
      // from the DOM instead of trusting them.
      rowActions = new WeakMap()
      thinkActions = new WeakMap()
    }

    // Hidden-row attribution (interop contract §4). A row can be hidden by more
    // than one plugin, and each owner records its own claim on the row, so a
    // restore must only ever drop the claim this plugin owns. Clearing inline
    // display while another owner still holds the row would reveal content that
    // plugin deliberately hid (edit-turn / rerun-turn rewriting a row in place).
    const HIDE_OWNERS = [
      ['dshdt', 'data-dshdt-hidden', 'dshdtHidden'],
      ['dshet', 'data-dshet-hidden', 'dshetHidden'],
      ['dsrr', 'data-dsrr-hidden', 'dsrrHidden'],
    ]

    // Does a plugin other than the owner still declare this node hidden?
    function foreignHideOn(row, own) {
      for (const [key, attr, prop] of HIDE_OWNERS) {
        if (key === own) continue
        if (row.dataset && row.dataset[prop] === '1') return true
        if (typeof row.hasAttribute === 'function' && row.hasAttribute(attr)) return true
      }
      return false
    }

    function setRowHidden(row, hide, animate) {
      if (hide) {
        if (row.dataset.dshdtHidden === '1') return
        row.dataset.dshdtHidden = '1'
        if (!animate || typeof requestAnimationFrame !== 'function') {
          row.style.display = 'none'
          return
        }
        const height = row.getBoundingClientRect().height
        row.classList.add('dshdt-collapsing')
        row.style.height = `${height}px`
        row.style.opacity = '1'
        requestAnimationFrame(() => {
          row.style.height = '0px'
          row.style.opacity = '0'
          row.style.marginTop = '0px'
          row.style.marginBottom = '0px'
          row.style.paddingTop = '0px'
          row.style.paddingBottom = '0px'
        })
        window.setTimeout(() => {
          if (row.dataset.dshdtHidden !== '1') return
          row.classList.remove('dshdt-collapsing')
          row.style.display = 'none'
        }, 240)
        return
      }
      if (row.dataset.dshdtHidden !== '1') return
      delete row.dataset.dshdtHidden
      row.classList.remove('dshdt-collapsing')
      // Another component may still hold this row hidden: drop our own claim and
      // our collapse styles, but leave display:none in force until that owner
      // lifts its hide itself. Never reveal a row we do not own.
      row.style.display = foreignHideOn(row, 'dshdt') ? 'none' : ''
      row.style.height = ''
      row.style.opacity = ''
      row.style.marginTop = ''
      row.style.marginBottom = ''
      row.style.paddingTop = ''
      row.style.paddingBottom = ''
    }

    function removeRowAction(row) {
      const entry = rowActions.get(row)
      if (!entry) return
      entry.host.remove()
      // The toggle may be on the row rather than in the host while the mode is
      // on, so the row is swept of direct children that belong to the host.
      for (const node of row.querySelectorAll('.dshdt-check')) {
        if (node.parentElement === row) node.remove()
      }
      rowActions.delete(row)
      delete row.dataset.dshdtSelect
      row.classList.remove('dshdt-select-on', 'dshdt-checked')
    }

    function injectRowAction(row, node, target, turnTarget, view, controller, t, pickTarget) {
      // A row can carry the multi-select badge without carrying a hover action:
      // a turn's answer text has no row-level scope of its own, only a reply
      // scope, and that scope already lives in the reply action strip.
      const badgeOnly = target === null
      const pick = pickTarget === undefined || pickTarget === null ? target : pickTarget
      const label = badgeOnly ? '' : t(`action.tooltip.${target.label}`)
      let entry = rowActions.get(row)
      if (!entry) {
        // Never a second host on a row that already carries one: an earlier
        // apply's node is adopted as it is (no remove + re-insert, contract §5).
        entry = adoptHost(findOwnedHost(row, false), 'row')
        rowActions.set(row, entry)
      }
      const { host, button, turn, check } = entry
      // Every write below is guarded by "only if the value actually changes".
      // A pass runs on every host mutation AND on the 2 s backstop, so an
      // unconditional write here becomes a constant background load that scales
      // with the transcript: setting `aria-pressed` to the value it already has
      // still produces a mutation record and still invalidates style (measured:
      // `classList.add` of an EXISTING token writes the attribute, and
      // `setAttribute` with an identical value does too).
      if (badgeOnly) {
        if (host.dataset.dshdtBadgeOnly !== '1') host.dataset.dshdtBadgeOnly = '1'
      } else if (host.dataset.dshdtBadgeOnly !== undefined) {
        delete host.dataset.dshdtBadgeOnly
      }
      if (button.getAttribute('aria-label') !== label) {
        button.setAttribute('aria-label', label)
        button.setAttribute('title', label)
      }
      button.onclick = badgeOnly
        ? null
        : (event) => {
            event.preventDefault()
            event.stopPropagation()
            controller.trigger(target)
          }
      // The second action is wired only where a turn target exists (and stays
      // hidden by the row attribute otherwise), so a row can never offer an
      // operation the host would refuse for the wrong reason.
      if (!badgeOnly && turn !== null && turn !== undefined) {
        const turnLabel = t('action.tooltip.turn')
        if (turn.getAttribute('aria-label') !== turnLabel) {
          turn.setAttribute('aria-label', turnLabel)
          turn.setAttribute('title', turnLabel)
        }
        turn.onclick =
          turnTarget === null || turnTarget === undefined
            ? null
            : (event) => {
                event.preventDefault()
                event.stopPropagation()
                controller.trigger(turnTarget)
              }
      }
      // Multi-select: the same host carries the toggle. Outside selection mode
      // it enters the mode AND marks this row, so one click both opens the bar
      // and shows what the next click would do.
      if (check !== null && check !== undefined) {
        const key = selectionKey(pick)
        const selecting = view.selecting === true
        const selected = selecting && key !== '' && view.selected.has(key)
        if (selecting) {
          if (row.dataset.dshdtSelect !== '1') row.dataset.dshdtSelect = '1'
          if (!row.classList.contains('dshdt-select-on')) row.classList.add('dshdt-select-on')
          // Physically move the node onto the row for the duration of the
          // mode; the same element and handler go back to the host after.
          if (check.parentElement !== row) row.appendChild(check)
        } else {
          if (row.dataset.dshdtSelect !== undefined) delete row.dataset.dshdtSelect
          if (row.classList.contains('dshdt-select-on')) row.classList.remove('dshdt-select-on')
          if (check.parentElement !== host) host.appendChild(check)
        }
        if (selected) {
          if (!row.classList.contains('dshdt-checked')) row.classList.add('dshdt-checked')
        } else if (row.classList.contains('dshdt-checked')) {
          row.classList.remove('dshdt-checked')
        }
        const checkLabel = selected ? t('action.tooltip.selected') : t('action.tooltip.select')
        if (check.getAttribute('aria-label') !== checkLabel) {
          check.setAttribute('aria-label', checkLabel)
          check.setAttribute('title', checkLabel)
        }
        const pressed = selected ? 'true' : 'false'
        if (check.getAttribute('aria-pressed') !== pressed) check.setAttribute('aria-pressed', pressed)
        check.onclick = (event) => {
          event.preventDefault()
          event.stopPropagation()
          if (!controller.view.selecting) controller.setSelecting(true)
          controller.toggleSelected(key, pick)
        }
      }
      const anchor = node.kind === 'user' || node.kind === 'steering' ? actionAnchorFor(row) : null
      if (anchor) {
        if (host.classList.contains('dshdt-floating')) host.classList.remove('dshdt-floating')
        if (row.classList.contains('dshdt-row')) row.classList.remove('dshdt-row')
        // A shadow plugin that publishes a differently sized strip would leave
        // the 28px circle punched out of a 26px row of buttons; the attribute
        // lets CSS bring it down to that strip's own metrics.
        if (host.dataset.dshdtAnchor !== anchor.selector) host.dataset.dshdtAnchor = anchor.selector
        // A pass that hid the host while the row was edited must lift that hide:
        // the row is back in a strip, so the reason it was hidden is gone.
        if (host.style.display !== '') host.style.display = ''
        if (host.parentElement !== anchor.node) anchor.node.appendChild(host)
      } else {
        if (!host.classList.contains('dshdt-floating')) host.classList.add('dshdt-floating')
        if (!row.classList.contains('dshdt-row')) row.classList.add('dshdt-row')
        if (host.dataset.dshdtAnchor !== undefined) delete host.dataset.dshdtAnchor
        // An in-place editor owns the row corner: showing the trash there covers
        // the box the user is typing in. The observer re-runs the pass once the
        // editor closes, so hiding is enough - no extra listener is needed.
        const wanted = rowIsBeingEdited(row) ? 'none' : ''
        if (host.style.display !== wanted) host.style.display = wanted
        if (host.parentElement !== row) row.appendChild(host)
      }
    }

    function removeThinkAction(think) {
      const entry = thinkActions.get(think)
      if (!entry) return
      entry.host.remove()
      thinkActions.delete(think)
    }

    // Reasoning rows live inside their assistant message: their action targets
    // the enclosing step, so a multi-step turn can drop one step's reasoning
    // and tool work without touching the other steps.
    function injectThinkAction(think, target, controller, t) {
      const label = t('action.tooltip.step')
      let entry = thinkActions.get(think)
      if (!entry) {
        // A reasoning card lives inside its message row, so the row lookup above
        // must not confuse the two: each kind adopts only its own host.
        entry = adoptHost(findOwnedHost(think, true), 'think')
        thinkActions.set(think, entry)
      }
      const { host, button } = entry
      if (button.getAttribute('aria-label') !== label) {
        button.setAttribute('aria-label', label)
        button.setAttribute('title', label)
      }
      button.onclick = (event) => {
        event.preventDefault()
        event.stopPropagation()
        controller.trigger(target)
      }
      if (host.parentElement !== think) think.appendChild(host)
    }

    // A row may only offer an action while its content still exists in the
    // model context: compaction (or another producer) can remove a turn from
    // the surface while its transcript row stays visible on purpose.
    //
    // The state snapshot describes the session as of `surfaceThrough`. Rows
    // appended after that point (a message just sent in this session, before
    // the snapshot is refreshed) are NOT "missing from the surface" — they were
    // never covered by it — so they must stay actionable. The host still
    // validates every delete.
    function rowDeletable(node, seqs, view) {
      if (!view.surfaceReady) return true
      const data = node.data || {}
      const beyondSnapshot = (seq) => typeof seq === 'number' && typeof view.surfaceThrough === 'number' && seq > view.surfaceThrough
      if (seqs.length > 0 && seqs.every(beyondSnapshot)) return true
      if (node.kind === 'turn-tail' || node.kind === 'turn-process' || node.kind === 'turn-error' || node.kind === 'model-retry') {
        if (typeof data.turn === 'number') return view.replyTurns.has(data.turn)
      }
      return seqs.some((seq) => view.surface.has(seq))
    }

    function slotCoversRow(node) {
      if (node.kind !== 'turn-tail') return false
      const closing = node.data && node.data.closing
      return Boolean(closing && closing.finalNode && closing.finalNode.messageId !== undefined)
    }

    // Node kinds that carry visible conversation content, and the turn-level
    // disclosure rows that must go with them. A failure card ("处理失败"), a
    // process disclosure ("已思考", "用时 N 秒"), a retry notice or a turn tail is
    // drawn from the TURN, not from a surface node, so shadowing the nodes a
    // delete aimed at leaves it behind - a deleted failed turn keeps an orphaned
    // card. A turn is gone once none of its content rows is visible, and its
    // disclosure rows leave with it.
    const CONTENT_KINDS = new Set(['user', 'context', 'steering', 'tool-call', 'assistant-step'])
    const DISCLOSURE_KINDS = new Set(['turn-error', 'model-retry', 'turn-tail', 'turn-process'])

    /** 调试开关：`localStorage['dsh-delete-turn:debug'] = '1'` 时打印跳过原因。 */
    function debugOn() {
      try {
        return typeof localStorage !== 'undefined' && localStorage.getItem('dsh-delete-turn:debug') === '1'
      } catch {
        return false
      }
    }

    const debugSeen = new Set()

    /**
     * 打一条「这行为什么没有删除入口」的诊断；同一个 key 只打一次。
     *
     * @param {string} key - flow key。
     * @param {Element} row - 行元素。
     * @param {string} reason - 原因。
     */
    function debugSkip(key, row, reason) {
      if (!debugOn()) return
      const stamp = key + '|' + reason
      if (debugSeen.has(stamp)) return
      debugSeen.add(stamp)
      try {
        console.info('[dshdt] skip', {
          reason,
          key,
          flowKind: row.getAttribute('data-chat-flow-kind'),
          turn: row.getAttribute('data-chat-turn'),
          text: String(row.innerText ?? '').slice(0, 24),
        })
      } catch {
        // console 不可用就算了。
      }
    }

    const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi
    const USERISH_FLOW_KINDS = new Set(['user', 'steering', 'context'])

    /**
     * 从行 key 里恢复一个「用户消息」节点。
     *
     * snapshot 里没有这一行，不代表它不能删：官方的复制按钮就在同一行上。
     * 宿主没有把 seq 写到 DOM 上，但 flow-key 里通常带着消息 id——用 `/state`
     * 下发的 `ids`（id → seq）反查；再退一步，取 key 里落在 surface 上的数字。
     *
     * @param {string} key - `data-chat-flow-key`。
     * @param {object} view - 插件状态（含 ids / surface）。
     * @returns {object|null} 合成节点；恢复不出来时为 null。
     */
    function nodeFromKey(key, view) {
      if (typeof key !== 'string' || key === '') return null
      const ids = view !== null && view !== undefined && typeof view.ids === 'object' && view.ids !== null ? view.ids : {}
      for (const match of key.matchAll(UUID_PATTERN)) {
        const seq = ids[match[0]]
        if (typeof seq === 'number') return { kind: 'user', data: { seq }, anchorSeq: seq }
      }
      // key 里没有 id：取最大、且确实在表面上的数字（flow key 常见形态是
      // `["user", 72]` 或 `user-72`）。
      let best = -1
      for (const match of key.matchAll(/\d+/g)) {
        const value = Number(match[0])
        if (!Number.isSafeInteger(value)) continue
        if (view.surface instanceof Set && !view.surface.has(value)) continue
        if (value > best) best = value
      }
      return best >= 0 ? { kind: 'user', data: { seq: best }, anchorSeq: best } : null
    }

    function applyDom(snapshot, view, controller, t) {
      if (!snapshot || !snapshot.nodes || typeof snapshot.nodes.get !== 'function') return
      const animate = controller.consumeAnimate()
      const rows = document.querySelectorAll('[data-chat-flow-key]')
      let maxSeq = -1

      // Turns that still have a visible content row. Computed from the ledger
      // (not from DOM heights) so it is stable across the pass.
      const contentTurns = new Set()
      for (const row of rows) {
        const key = nodeKeyOf(row)
        if (key === null) continue
        const node = snapshot.nodes.get(key)
        if (!node || !CONTENT_KINDS.has(node.kind)) continue
        const turn = row.getAttribute('data-chat-turn')
        if (turn === null || turn === '') continue
        if (row.dataset.dshdtHidden === '1' || foreignHideOn(row, 'dshdt')) continue
        const seqs = expandSeqs(seqsFor(node), view.edits)
        if (isRowHidden(view.hidden, view.hiddenVia, seqs)) continue
        contentTurns.add(turn)
      }

      for (const row of rows) {
        if (!(row instanceof HTMLElement)) continue
        const key = nodeKeyOf(row)
        if (key === null) continue
        // A deletion opens a bookkeeping turn to host its empty carrier; the
        // host still draws a process row for it, so hide the whole turn.
        const turn = row.getAttribute('data-chat-turn')
        if (turn !== null && view.markerTurns.has(Number(turn))) {
          setRowHidden(row, true, animate)
          removeRowAction(row)
          delete row.dataset.dshdtNoTarget
          continue
        }
        let node = snapshot.nodes.get(key)
        if (!node) {
          // 过程组的外壳自己没有节点。它该跟着「这一轮还剩不剩内容行」走：
          // 删掉一轮的回复之后，外壳里包着的过程行都没了，壳还在屏幕上就是
          // 一条孤零零的「思考过程」横条（issue #10 的残影之一）。
          if (isProcessGroupSeat(row)) {
            const seatTurn = row.getAttribute('data-chat-turn')
            if (seatTurn !== null && seatTurn !== '') {
              setRowHidden(row, !contentTurns.has(seatTurn), animate)
            }
            removeRowAction(row)
            continue
          }
          const flowKind = row.getAttribute('data-chat-flow-kind')
          const userish = flowKind === null || flowKind === '' || USERISH_FLOW_KINDS.has(flowKind)
          if (userish) node = nodeFromKey(key, view)
        }
        if (!node) {
          const flowKindName = row.getAttribute('data-chat-flow-kind')
          const pendingUserish = flowKindName === null || flowKindName === '' || USERISH_FLOW_KINDS.has(flowKindName)
          if (pendingUserish) {
            debugSkip(key, row, 'queued')
            injectQueueAction(row, key, controller)
            continue
          }
          debugSkip(key, row, 'no-node')
          // Process group rows carry a composite key ("["process", memberKey,
          // part]") and wrap ordinary member nodes. Hide the group together
          // with its anchor member, so deleting a turn's content leaves no
          // process chip behind.
          const anchorKey = groupAnchorKey(key)
          const anchor = anchorKey === undefined ? undefined : snapshot.nodes.get(anchorKey)
          if (anchor !== undefined) {
            const seqs = expandSeqs(seqsFor(anchor), view.edits)
            setRowHidden(row, isRowHidden(view.hidden, view.hiddenVia, seqs), animate)
          }
          continue
        }
        const seqs = expandSeqs(seqsFor(node), view.edits)
        for (const seq of seqs) if (typeof seq === 'number' && seq > maxSeq) maxSeq = seq
        // A disclosure row follows its turn: with no visible content row left,
        // it is an orphan and leaves too.
        const orphaned = DISCLOSURE_KINDS.has(node.kind) && turn !== null && turn !== '' && !contentTurns.has(turn)
        const hidden = orphaned || isRowHidden(view.hidden, view.hiddenVia, seqs)
        setRowHidden(row, hidden, animate)
        const target = hidden ? null : liveTarget(targetFor(node), view.edits)
        // A row with no scope of its own (the answer text of a turn) still earns
        // the badge when its turn's reply is deletable: ticking it deletes that
        // answer and keeps the prompt, which is the only scope the row owns.
        const turnNumber = turn === null || turn === '' ? null : Number(turn)
        const replyPick =
          !hidden && turnNumber !== null && Number.isFinite(turnNumber) && view.replyTurns.has(turnNumber)
            ? { mode: 'reply', turn: turnNumber, label: 'reply' }
            : null
        const covered = target !== null || slotCoversRow(node) || replyPick !== null
        const deletable = !hidden && covered && rowDeletable(node, seqs, view)
        // The turn-delete entry rides on the same gates as the delete entry: a
        // row whose content already left the context offers neither.
        const turnTarget =
          deletable && turnTargetFor(node) !== null && view.turnSeqs.has(target.seq) ? liveTarget(turnTargetFor(node), view.edits) : null
        const pickTarget = target !== null ? target : deletable ? replyPick : null
        // Host 0.3.0+ 的 `conversation.chat.user-actions` 槽已经渲染了用户消息的
        // 两个删除入口（见 UserAction）。DOM 注入的 host 这时只留多选框：target
        // 传 null 走 badgeOnly 那条路（CSS 隐藏 .dshdt-action/.dshdt-turn，复选框
        // 照常工作）。宿主不画这个槽的情形（data.messageId 缺）仍然走老路径。
        const slotOwnsUser =
          userActionsSlotActive === true &&
          node.kind === 'user' &&
          node.data !== null &&
          typeof node.data === 'object' &&
          node.data.messageId !== undefined
        const domTarget = slotOwnsUser ? null : target
        const domTurnTarget = slotOwnsUser ? null : turnTarget
        if (deletable && pickTarget !== null) injectRowAction(row, node, domTarget, domTurnTarget, view, controller, t, pickTarget)
        else {
          removeRowAction(row)
          debugSkip(key, row, hidden ? 'hidden' : target === null ? 'no-target' : !covered ? 'not-covered' : 'not-deletable')
        }
        // Same compare-before-write rule as `injectRowAction`: these two flags
        // sit on the row rather than the host, and a pass that finds them
        // already set must not touch the attribute. (Measured as the LAST
        // remaining source of idle mutations: 130 rows x 1 write per pass.)
        if (deletable && domTarget !== null && domTurnTarget !== null) {
          if (row.dataset.dshdtTurn !== '1') row.dataset.dshdtTurn = '1'
        } else if (row.dataset.dshdtTurn !== undefined) {
          delete row.dataset.dshdtTurn
        }
        if (!hidden && covered && !rowDeletable(node, seqs, view)) {
          if (row.dataset.dshdtNoTarget !== '1') row.dataset.dshdtNoTarget = '1'
        } else if (row.dataset.dshdtNoTarget !== undefined) {
          delete row.dataset.dshdtNoTarget
        }
      }
      for (const think of document.querySelectorAll('[data-variant="think"]')) {
        const row = think.closest('[data-chat-flow-key]')
        const node = row ? snapshot.nodes.get(row.getAttribute('data-chat-flow-key')) : undefined
        const final = node && node.kind === 'assistant-step' ? node.data.finalNode : undefined
        const seq = final && typeof final.seq === 'number' ? final.seq : undefined
        if (typeof seq === 'number' && seq > maxSeq) maxSeq = seq
        const beyondSnapshot = typeof seq === 'number' && view.surfaceReady && seq > view.surfaceThrough
        const allowed = seq !== undefined && !view.hidden.has(seq) && (!view.surfaceReady || view.surface.has(seq) || beyondSnapshot)
        if (!allowed) removeThinkAction(think)
        else injectThinkAction(think, { mode: 'step', seq, label: 'step' }, controller, t)
      }
      // The state snapshot only covers events up to `surfaceThrough`; once the
      // transcript shows newer ones (a message just sent/streamed in this
      // session), refresh it so the ledger and the gates stay current.
      if (view.surfaceReady && maxSeq > view.surfaceThrough) controller.requestRefresh()
      updateTurnNavigation()
    }

    /**
     * 给「宿主画了、日志里还没有」的行注入撤回入口。
     *
     * 这类行是输入队列里的待发消息：有官方复制，没有 seq。删除它们要调宿主的
     * 队列接口，而不是写日志。
     *
     * @param {Element} row - 行元素。
     * @param {string} key - flow key（含消息 id）。
     * @param {object} controller - 控制器。
     */
    function injectQueueAction(row, key, controller) {
      let host = row.querySelector('.dshdt-queue-host')
      if (host === null) {
        host = document.createElement('span')
        host.className = 'dshdt-action-host dshdt-queue-host'
        const button = document.createElement('button')
        button.type = 'button'
        button.className = 'dshdt-action dshdt-queue'
        button.setAttribute('aria-label', '撤回排队消息')
        button.title = '撤回排队消息'
        button.innerHTML = ICON_MARKUP
        if (typeof button.addEventListener === 'function') button.addEventListener('click', (event) => {
          event.preventDefault()
          event.stopPropagation()
          void controller.recallQueue(key).then(
            () => {
              host.remove()
              row.style.display = 'none'
            },
            () => {
              button.title = '撤回失败：这条消息可能已经开始发送'
            },
          )
        })
        host.appendChild(button)
        row.appendChild(host)
      }
    }

    /** The turn a rail mark addresses: its label carries the real turn number. */
    function turnOfRailMark(mark) {
      const label = mark.getAttribute('aria-label') || mark.getAttribute('title') || ''
      const match = /(\d+)/.exec(label)
      return match === null ? null : Number(match[1])
    }

    /**
     * Every turn with a row in the DOM, mapped to whether any row is visible. A
     * turn with no row at all is absent: not empty, just not loaded.
     */
    function turnRowVisibility() {
      const seen = new Map()
      for (const row of document.querySelectorAll('[data-chat-flow-key][data-chat-turn]')) {
        const turn = Number(row.getAttribute('data-chat-turn'))
        if (!Number.isInteger(turn)) continue
        const hidden =
          row.dataset.dshdtHidden === '1' ||
          foreignHideOn(row, 'dshdt') ||
          (row.style !== undefined && row.style !== null && row.style.display === 'none') ||
          (typeof row.getBoundingClientRect === 'function' && row.getBoundingClientRect().height === 0)
        if (seen.get(turn) !== true) seen.set(turn, hidden !== true)
      }
      return seen
    }

    /**
     * The official rail keeps one mark per turn of the session, including the
     * turns whose rows are gone, so deleting a turn left a mark pointing at
     * nothing and an empty slot. Drop the marks of turns with no visible row and
     * re-space the rest inside the host's own ladder, centred; a turn that is
     * merely not loaded keeps its mark. The container keeps the host's height:
     * that height is what the host's virtualisation measures, so shrinking it
     * unmounts the marks past the new window.
     */
    function updateTurnNavigation() {
      const rows = turnRowVisibility()
      const hiddenTurns = []
      for (const [turn, visible] of rows) if (visible !== true) hiddenTurns.push(turn)
      for (const nav of document.querySelectorAll('nav')) {
        const marks = [...nav.querySelectorAll('button[data-index]')]
        if (marks.length === 0) continue
        const container = marks[0].parentElement
        if (container === null || container === undefined) continue
        const observed = Math.round((Number.parseFloat(container.style.height) - 2) / 10)
        const total = Math.max(Number.isFinite(observed) && observed > 0 ? observed : 0, marks.length)
        const kept = total - hiddenTurns.filter((turn) => turn <= total).length
        const offset = kept > 0 && kept < total ? Math.floor((total - kept) / 2) : 0
        for (const mark of marks) {
          const turn = turnOfRailMark(mark)
          if (turn === null) continue
          if (hiddenTurns.includes(turn)) {
            mark.dataset.dshdtHidden = '1'
            continue
          }
          delete mark.dataset.dshdtHidden
          const before = hiddenTurns.filter((hidden) => hidden < turn).length
          mark.style.transform = `translate3d(0px, ${(turn - 1 - before + offset) * 10 + 1}px, 0px)`
        }
      }
    }

    // --- pass scheduler -------------------------------------------------------
    //
    // A streaming reply hands the overlay a NEW ChatSnapshot object every few
    // frames, and the pass used to run synchronously from the effect that
    // received it - one full pass per publish, so the cost grew with the output
    // rate. A pass is O(rows): two document-wide queries, one forced layout per
    // row for the rail, one style write per rail mark. A text delta can change
    // none of that - not a row's scope, not its visibility, not the row set.
    //
    // So the pass is coalesced to one per frame and gated on the inputs it
    // actually reads:
    //
    //   * `view`  - the controller published: a deletion landed, the ledger
    //               refreshed, the dialog or the selection changed;
    //   * `hash`  - a node's kind or scope changed (a step finished and its
    //               final message id appeared, a tool card got its root seq);
    //   * `domVersion` - a node the observer cannot attribute to this plugin was
    //               added or removed: a row mounted, an editor opened, a foreign
    //               action strip appeared.
    //
    // Nothing a streaming frame changes is in that list, so the cost of a
    // running reply is one cheap hash per frame instead of one pass per frame.
    // The ledger refresh is NOT gated: it is a 3 s throttled fetch, and a gate
    // must never be able to starve it (a quiet transcript would never learn
    // about the seqs it just appended).

    /**
     * One frame-coalesced pass queue per controller (one per open session, so a
     * second mounted transcript cannot overwrite the first one's gate).
     */
    class PassScheduler {
      constructor() {
        this.refs = { snapshot: undefined, view: undefined, controller: undefined, t: undefined }
        // `pending` is the only thing the guard reads; `frameHandle` exists
        // solely so a later cancel could find the callback. Keeping the flag
        // separate matters because a rAF that runs its callback SYNCHRONOUSLY
        // (a test stub, a polyfill, a reduced-motion path) finishes before it
        // returns, and the handle it returns is then useless as a "is a pass
        // already queued?" signal.
        this.pending = false
        this.frameHandle = undefined
        // Which family the pending handle came from, so `cancel()` knows which
        // canceller to call. `requestAnimationFrame` returns an integer and
        // `setTimeout` returns a timer object in the browser and an integer in
        // Node, so the handle itself cannot tell us.
        this.frameKind = undefined
        this.forced = false
        this.domVersion = 0
        this.lastDomVersion = -1
        this.lastView = null
        this.lastHash = -1
      }

      /** Hand the scheduler the inputs the next frame should read. */
      setInputs(snapshot, view, controller, t) {
        this.refs.snapshot = snapshot
        this.refs.view = view
        this.refs.controller = controller
        this.refs.t = t
        this.schedule()
      }

      /**
       * Ask for a pass on the next frame, at most once per frame.
       *
       * @param force - run even when the gate sees no change (a hand-driven pass).
       */
      schedule(force) {
        if (force === true) this.forced = true
        if (this.pending === true) return
        this.pending = true
        const run = () => {
          this.pending = false
          this.frameHandle = undefined
          this.frameKind = undefined
          this.run()
        }
        // A synchronous rAF runs `run` before returning, which clears `pending`
        // again - so the flag is already correct either way, and a later
        // schedule is not swallowed.
        if (typeof requestAnimationFrame === 'function') {
          this.frameKind = 'frame'
          this.frameHandle = requestAnimationFrame(run)
        } else {
          this.frameKind = 'timer'
          this.frameHandle = window.setTimeout(run, 16)
        }
      }

      /** A host node the observer cannot attribute to this plugin changed. */
      markDomChanged() {
        this.domVersion += 1
        this.schedule()
      }

      run() {
        const { snapshot, view, controller, t } = this.refs
        if (snapshot === undefined || view === undefined || controller === undefined) return
        if (!snapshot || typeof snapshot.nodes?.get !== 'function') return
        const { hash, maxSeq } = passInputs(snapshot)
        // Outside the gate on purpose: this is one throttled fetch, and skipping
        // it would freeze the ledger exactly while the transcript is growing.
        if (view.surfaceReady === true && maxSeq > view.surfaceThrough) controller.requestRefresh()
        if (!this.forced && hash === this.lastHash && view === this.lastView && this.domVersion === this.lastDomVersion) return
        this.forced = false
        this.lastHash = hash
        this.lastView = view
        this.lastDomVersion = this.domVersion
        applyDom(snapshot, view, controller, t)
      }

      /**
       * Cancel a pass that is already queued, and drop the inputs behind it.
       *
       * Dropping the inputs alone is not enough. `clear()` runs when the overlay
       * unmounts (a session switch, a closed transcript), and a frame queued a
       * moment earlier is still in the platform's queue at that point: refs are
       * cleared, so `run()` returns immediately and draws nothing - but it ALSO
       * had `pending` reset under it, so the next session's `setInputs` schedules
       * a second frame while the old one is still queued. From then on there are
       * two callbacks in flight and one handle, and the one handle gets cleared
       * by whichever fires first: the queue is no longer cancellable.
       *
       * Both handle families have to be cancelled through their own canceller -
       * handing a `setTimeout` id to `cancelAnimationFrame` (or the reverse) is a
       * silent no-op.
       */
      clear() {
        this.refs.snapshot = undefined
        this.refs.view = undefined
        this.refs.controller = undefined
        this.refs.t = undefined
        this.pending = false
        this.forced = false
        const handle = this.frameHandle
        const kind = this.frameKind
        this.frameHandle = undefined
        this.frameKind = undefined
        if (handle === undefined) return
        try {
          if (kind === 'frame') {
            if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(handle)
          } else if (typeof window !== 'undefined' && typeof window.clearTimeout === 'function') {
            window.clearTimeout(handle)
          }
        } catch {
          // A canceller that throws must not take the unmount down with it.
        }
      }
    }

    const schedulers = new WeakMap()

    /**
     * The scheduler belonging to `controller`, created on first use.
     *
     * @param controller - the per-session deletion controller.
     * @returns its pass scheduler.
     */
    function schedulerFor(controller) {
      let scheduler = schedulers.get(controller)
      if (scheduler === undefined) {
        scheduler = new PassScheduler()
        schedulers.set(controller, scheduler)
      }
      return scheduler
    }

    /**
     * A cheap FNV-1a over every node field a pass reads, plus the highest seq it
     * names.
     *
     * Deliberately allocation-free per node: this runs on every frame while a
     * reply streams, so it may read properties but must not build objects,
     * arrays or strings per row. `order` is missing on a hand-built snapshot
     * (tests, diagnostics), so the store's own key order stands in.
     *
     * @param snapshot - the chat snapshot the pass would read.
     * @returns the signature and the highest seq any node names.
     */
    function passInputs(snapshot) {
      const nodes = snapshot.nodes
      const order = Array.isArray(snapshot.order) ? snapshot.order : Array.from(nodes.keys())
      let hash = 0x811c9dc5
      let maxSeq = -1
      const mix = (value) => {
        hash ^= value | 0
        hash = Math.imul(hash, 0x01000193)
      }
      const mixText = (text) => {
        for (let index = 0; index < text.length; index += 1) mix(text.charCodeAt(index))
      }
      for (const key of order) {
        const node = nodes.get(key)
        if (node === undefined || node === null) {
          mixText(String(key))
          continue
        }
        const data = node.data || {}
        const root = data.root
        const final = data.finalNode
        const closing = data.closing
        mixText(typeof node.kind === 'string' ? node.kind : '')
        mix(typeof node.anchorSeq === 'number' ? node.anchorSeq : 0)
        mix(typeof data.seq === 'number' ? data.seq : -1)
        mix(typeof data.turn === 'number' ? data.turn : -1)
        mix(root && typeof root.seq === 'number' ? root.seq : -1)
        mix(final && typeof final.seq === 'number' ? final.seq : -1)
        mix(final && final.messageId !== undefined ? 1 : 0)
        mix(closing && typeof closing.seq === 'number' ? closing.seq : -1)
        if (typeof node.anchorSeq === 'number' && node.anchorSeq > maxSeq) maxSeq = node.anchorSeq
        if (typeof data.seq === 'number' && data.seq > maxSeq) maxSeq = data.seq
        if (root && typeof root.seq === 'number' && root.seq > maxSeq) maxSeq = root.seq
        if (final && typeof final.seq === 'number' && final.seq > maxSeq) maxSeq = final.seq
        if (closing && typeof closing.finalNode?.seq === 'number' && closing.finalNode.seq > maxSeq) maxSeq = closing.finalNode.seq
      }
      return { hash: hash >>> 0, maxSeq }
    }

    // --- react entries --------------------------------------------------------

    function AssistantAction({ messageId, useDeletion, controller, t }) {
      const view = useDeletion((state) => state)
      const label = t('action.tooltip.reply')
      return jsx('button', {
        type: 'button',
        className: 'dshdt-action',
        'aria-label': label,
        title: label,
        disabled: view.pending,
        onClick: () => controller.trigger({ mode: 'reply', messageId }),
        children: jsx(TrashIcon, {}),
      })
    }

    /**
     * 用户消息的删除入口 —— 挂在宿主 0.3.0 起的 `conversation.chat.user-actions`
     * 槽上（list，scope session，ownerProps `{ messageId }`）。
     *
     * 槽由宿主渲染在它自己的操作栏里（复制按钮后），所以这里不需要 DOM 注入去猜
     * `[class*="_actions"]` / `.mtx-actions` 之类的落点 —— 别的插件 shadow 了
     * user 行（dsh-plugin-message-edit 就是）也不会丢（issue #3）。
     *
     * 槽只给 messageId（= `event.data.id`）。服务端的 `resolveTargetSeq` 本来
     * 就认 `{ mode, messageId }` 这种目标，`turnIndex` 会再算它属于哪一轮；所以
     * 这里直接用 messageId 表达目标，不需要 seq。
     *
     * 门和 DOM 路径的 `rowDeletable` 一致：状态还没载入完先给；载入后只给「还在
     * 表面上的」消息（`view.ids` 只收 surface 事件）。比快照还新的消息要等下一次
     * /state —— DOM pass 看到 maxSeq > surfaceThrough 会自己 requestRefresh。
     */
    function UserAction({ messageId, useDeletion, controller, t }) {
      const view = useDeletion((state) => state)
      const ids = view.ids !== null && typeof view.ids === 'object' ? view.ids : undefined
      const seq = ids !== undefined && typeof ids[messageId] === 'number' ? ids[messageId] : undefined
      if (view.surfaceReady === true && seq === undefined) return null
      const pending = view.pending === true
      const messageLabel = t('action.tooltip.message')
      const turnLabel = t('action.tooltip.turn')
      const turnable = seq !== undefined && view.turnSeqs.has(seq)
      return jsxs('span', {
        className: 'dshdt-user-actions',
        children: [
          jsx('button', {
            type: 'button',
            className: 'dshdt-user-action dshdt-user-message',
            'aria-label': messageLabel,
            title: messageLabel,
            disabled: pending,
            onClick: () => controller.trigger({ mode: 'message', messageId }),
            children: jsx(TrashIcon, {}),
          }),
          turnable
            ? jsx('button', {
                type: 'button',
                className: 'dshdt-user-action dshdt-user-turn',
                'aria-label': turnLabel,
                title: turnLabel,
                disabled: pending,
                onClick: () => controller.trigger({ mode: 'turn', messageId }),
                children: jsx(TurnIcon, {}),
              })
            : null,
        ],
      })
    }

    // The multi-select bar. Fixed placement keeps it out of the slot's layout:
    // `conversation.input.overlay` is drawn over the composer, so an in-flow bar
    // would push the input area around (and re-measure it) on every toggle.
    // Multi-select is a MODE: entering it has to be possible without hovering a
    // row first, so the entry lives in the Session header - always visible,
    // next to the other Session utilities. The per-row toggles only appear once
    // the mode is on (their rows carry `data-dshdt-select` then).
    function SelectToggle({ useDeletion, controller, t }) {
      const view = useDeletion((state) => state)
      const selecting = view.selecting === true
      const label = selecting ? t('select.cancel') : t('action.tooltip.select')
      return jsx('button', {
        type: 'button',
        className: selecting ? 'dshdt-header-select dshdt-header-select-on' : 'dshdt-header-select',
        'aria-label': label,
        'aria-pressed': selecting ? 'true' : 'false',
        title: label,
        disabled: view.pending,
        onClick: (event) => {
          event.preventDefault()
          event.stopPropagation()
          controller.setSelecting(!selecting)
        },
        children: jsx(CheckIcon, {}),
      })
    }

    function SelectionBar({ view, controller, t }) {
      if (view.selecting !== true) return null
      const count = view.selected.size
      return jsxs('div', {
        className: 'dshdt-selectbar',
        role: 'toolbar',
        children: [
          jsx('span', {
            className: 'dshdt-selectbar-count',
            children: `${t('select.count')} ${count}${t('select.unit')}`,
          }),
          jsx(primitives.Button, {
            variant: 'ghost',
            size: 'sm',
            disabled: view.pending,
            onClick: () => controller.setSelecting(false),
            children: t('select.cancel'),
          }),
          jsx(primitives.Button, {
            variant: 'primary',
            size: 'sm',
            className: 'dshdt-danger',
            disabled: view.pending || count === 0,
            onClick: () => controller.requestBatch(),
            children: view.pending ? t('dialog.pending') : t('select.delete'),
          }),
        ],
      })
    }

    function ConfirmDialog({ view, controller, t }) {
      const target = view.dialog
      const mode = target && typeof target.mode === 'string' ? target.mode : 'message'
      const failure = view.failure
      // The one refusal that is a question rather than a dead end: the window
      // also swallows N unrelated nodes. The button becomes an explicit
      // "delete them too", and confirming re-submits with `force`.
      const forced = failure === 'range-not-clean'
      return jsx(primitives.Modal, {
        open: target !== null,
        title: t(`dialog.title.${mode}`),
        closeLabel: t('dialog.cancel'),
        onClose: () => controller.close(),
        footer: jsxs(Fragment, {
          children: [
            jsx(primitives.Button, {
              variant: 'ghost',
              size: 'md',
              disabled: view.pending,
              onClick: () => controller.close(),
              children: t('dialog.cancel'),
            }),
            jsx(primitives.Button, {
              variant: 'primary',
              size: 'md',
              className: 'dshdt-danger',
              disabled: view.pending,
              onClick: () => controller.confirm(forced ? { force: true } : undefined),
              children: view.pending
                ? t('dialog.pending')
                : forced
                  ? t('dialog.confirmExtra')
                  : failure
                    ? t('dialog.retry')
                    : t('dialog.confirm'),
            }),
          ],
        }),
        children: jsxs(Fragment, {
          children: [
            jsx('p', { className: 'dshdt-dialog-text', children: t(`dialog.desc.${mode}`) }),
            jsx('p', { className: 'dshdt-dialog-note', children: t('dialog.note') }),
            view.busy ? jsx('p', { className: 'dshdt-dialog-warn', children: t('dialog.busyWarning') }) : null,
            forced
              ? jsx('p', {
                  className: 'dshdt-dialog-warn',
                  children: t('dialog.extraWarning') + (view.foreignCount > 0 ? ' ×' + String(view.foreignCount) : ''),
                })
              : null,
            failure === null || forced
              ? null
              : jsx('p', { className: 'dshdt-dialog-error', role: 'status', children: t(`error.${failure}`) }),
          ],
        }),
      })
    }

    // The plugin page entry (the component row's "configure" arrow, slot
    // `plugins.bundle.config`, key `<bundle>`). It renders the bundle page's
    // one-liner for the manager's summary slot and the card for the page.
    function AskBeforeDeleteOption({ view, t }) {
      const tr = typeof t === 'function' ? t : (key) => key
      const [ask, setAsk] = react.useState(getPrefs().ask)
      const [anchors, setAnchors] = react.useState(getPrefs().actionAnchors)
      react.useEffect(
        () =>
          subscribePrefs(() => {
            setAsk(getPrefs().ask)
            setAnchors(getPrefs().actionAnchors)
          }),
        [],
      )
      if (view === 'summary') return tr(ask ? 'config.summary.ask' : 'config.summary.auto')
      const draft = anchors.join('\n')
      // The textarea is a controlled draft, not the stored value: a half-typed
      // selector must not be committed on every keystroke (a `[` on its own is
      // not a selector yet, and writing it to storage would blank the button's
      // landing spot until the line is finished).
      const commit = (value) => setActionAnchors(String(value).split('\n'))
      return jsxs('div', {
        className: 'dshdt-config',
        children: [
          jsx(primitives.Checkbox, {
            checked: ask,
            label: tr('config.ask'),
            onChange: (checked) => setAskBeforeDelete(checked),
          }),
          jsx('p', { className: 'dshdt-config-hint', children: tr(ask ? 'config.hint.ask' : 'config.hint.auto') }),
          jsx('p', { className: 'dshdt-config-label', children: tr('config.anchors') }),
          jsx('textarea', {
            className: 'dshdt-config-area',
            rows: 3,
            spellcheck: false,
            value: draft,
            'aria-label': tr('config.anchors'),
            onBlur: (event) => commit(event.target.value),
            onInput: (event) => commit(event.target.value),
          }),
          jsx('p', { className: 'dshdt-config-hint', children: tr('config.anchors.hint') }),
          jsx(primitives.Button, {
            variant: 'text',
            size: 'sm',
            onClick: () => {
              setActionAnchors(DEFAULT_ACTION_ANCHORS)
              setAnchors(getPrefs().actionAnchors)
            },
            children: tr('config.anchors.reset'),
          }),
        ],
      })
    }

    function OverlayEntry({ useChat, useDeletion, controller, t }) {
      const snapshot = typeof useChat === 'function' ? useChat((state) => state) : undefined
      const view = useDeletion((state) => state)

      react.useEffect(() => {
        controller.load()
      }, [controller])

      // Feed the scheduler; never run a pass here. A streaming reply replaces
      // `snapshot` every few frames, so running from this effect made the cost
      // proportional to the output rate. The scheduler reads the newest inputs
      // on the next frame and skips the pass when they say nothing changed.
      const scheduler = schedulerFor(controller)
      react.useEffect(() => {
        scheduler.setInputs(snapshot, view, controller, t)
      }, [scheduler, snapshot, view, controller, t])

      // One observer per session, not one per publish. The callback reads the
      // scheduler's current inputs, so re-creating it on every new snapshot was
      // pure churn (and the teardown could drop a frame's worth of records).
      //
      // `applyDom` writes into the subtree this observer watches, so a pass that
      // moves an injected host is delivered straight back here. Reacting to that
      // batch would schedule the next pass for a change this plugin itself just
      // made - the loop measured in 0.3.0. Only a batch naming a node the host
      // drew is worth another pass, and only when that node is an element: a
      // text-only batch is streamed markdown being rewritten, not news.
      const watching = snapshot !== undefined
      react.useEffect(() => {
        if (!watching) return undefined
        const observer = new MutationObserver((records) => {
          if (isOwnMutationBatch(records)) return
          if (!mutationWakesPass(records)) return
          if (!Array.isArray(records) || records.length === 0) {
            // A hand-driven pass: run it even though the gate may see no change.
            scheduler.schedule(true)
            return
          }
          scheduler.markDomChanged()
        })
        observer.observe(document.body, { childList: true, subtree: true })
        // Self-healing tick: see PASS_SAFETY_INTERVAL_MS. Chained rather than
        // setInterval so a hidden tab stops paying for it entirely.
        let tick = null
        const arm = () => {
          tick = window.setTimeout(() => {
            if (typeof document !== 'undefined' && document.hidden === true) {
              arm()
              return
            }
            scheduler.schedule(true)
            arm()
          }, PASS_SAFETY_INTERVAL_MS)
        }
        arm()
        return () => {
          observer.disconnect()
          scheduler.clear()
          if (tick !== null && typeof window.clearTimeout === 'function') window.clearTimeout(tick)
        }
      }, [controller, watching])

      return jsxs(Fragment, {
        // The slot root carries this plugin's namespace as well (I3). It is
        // React's node: the dispose sweep must not touch it.
        children: [
          jsx('span', { hidden: true, 'data-dshdt-overlay': '1' }),
          jsx(SelectionBar, { view, controller, t }),
          jsx(ConfirmDialog, { view, controller, t }),
        ],
      })
    }

    // --- plugin ---------------------------------------------------------------

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-delete-turn: dictionaries')

      const controllers = new Map()
      const controllerFor = (sessionId) => {
        let controller = controllers.get(sessionId)
        if (controller === undefined) {
          controller = new DeletionController(sessionId)
          controllers.set(sessionId, controller)
        }
        return controller
      }
      ctx.effect(
        () => () => {
          for (const controller of controllers.values()) controller.dispose()
          controllers.clear()
        },
        'dsh-delete-turn: per-session controllers',
      )

      // A re-apply runs over the page the previous apply already decorated. The
      // old nodes are still in the rows and the new module instance cannot see
      // them through its WeakMaps, so without this sweep every apply stacks one
      // more button per row. Only nodes carrying this plugin's own namespace are
      // removed (contract I3).
      ctx.effect(
        () => () => {
          sweepInjectedNodes()
        },
        'dsh-delete-turn: injected nodes',
      )

      ctx.slots.inject('conversation.chat.assistant-actions', () =>
        ctx.slots.register(
          {
            name: 'conversation.chat.assistant-actions',
            id: 'delete-turn',
            order: 40,
            locale: NS,
            inject: (sessionId) => ({ hooks: { deletion: controllerFor(sessionId) }, controller: controllerFor(sessionId) }),
          },
          AssistantAction,
        ),
      )

      // 宿主 0.3.0 起提供「用户消息操作槽」：`conversation.chat.user-actions`
      // （list，scope session，ownerProps `{ messageId }`）。它渲染在宿主自己的
      // 操作栏里（复制按钮后），用户消息的删除按钮因此不必再靠 DOM 注入去猜落点
      // —— 这正是 issue #3（别的插件 shadow 了 user 行之后按钮跑偏）的根治。
      //
      // 槽不存在时（0.3.0 以前）`ctx.slots.inject` 的回调永远不执行，DOM 注入的
      // 老落点原样保留，两个版本都成立。槽出现时置标志，让 applyDom 把用户行的
      // DOM 按钮让出来（只留多选框），避免同一条消息出现两个删除按钮。
      ctx.slots.inject('conversation.chat.user-actions', () => {
        userActionsSlotActive = true
        const dispose = ctx.slots.register(
          {
            name: 'conversation.chat.user-actions',
            id: 'delete-turn',
            order: 40,
            locale: NS,
            inject: (sessionId) => ({ hooks: { deletion: controllerFor(sessionId) }, controller: controllerFor(sessionId) }),
          },
          UserAction,
        )
        return () => {
          userActionsSlotActive = false
          dispose()
        }
      })

      // The always-visible door into multi-select, beside the Session utilities.
      ctx.slots.inject('conversation.session.header.utilities', () =>
        ctx.slots.register(
          {
            name: 'conversation.session.header.utilities',
            id: 'delete-turn',
            order: 10,
            locale: NS,
            inject: (sessionId) => ({ hooks: { deletion: controllerFor(sessionId) }, controller: controllerFor(sessionId) }),
          },
          SelectToggle,
        ),
      )


      ctx.slots.inject('conversation.input.overlay', () =>
        ctx.slots.register(
          {
            name: 'conversation.input.overlay',
            id: 'delete-turn',
            order: 8,
            locale: NS,
            inject: (sessionId) => ({ hooks: { deletion: controllerFor(sessionId) }, controller: controllerFor(sessionId) }),
          },
          OverlayEntry,
        ),
      )


      // 同一张卡也挂在包自己的页面上（`#/panel/plugins/dsh-delete-turn`），
      // 而不是只藏在 `…/dsh-delete-turn/dsh-delete-turn` 那一层。
      ctx.slots.inject('plugins.bundle.config', () =>
        ctx.slots.register(
          {
            name: 'plugins.bundle.config',
            key: 'dsh-delete-turn',
            locale: NS,
          },
          AskBeforeDeleteOption,
        ),
      )
    }

    exports.apply = apply
    // The settings card, exported so a composing bundle (dsh-as-aistudio) can
    // render THE SAME component on its own page instead of re-implementing it:
    // one source of truth for 删除 settings.
    exports.ConfigCard = AskBeforeDeleteOption
    // The preference store, exported for the same reason and for tests: the
    // anchor list is what lets a shadowing plugin's own action strip be used as
    // the landing spot instead of the floating corner (issue #3).
    exports.getPrefs = getPrefs
    exports.setActionAnchors = setActionAnchors
    exports.DEFAULT_ACTION_ANCHORS = DEFAULT_ACTION_ANCHORS
    exports.inject = ['slots', 'locale']
    return module.exports
  },
})
