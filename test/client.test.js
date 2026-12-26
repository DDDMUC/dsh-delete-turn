// Browser-half tests: src/client.js is a classic client-module factory, so it
// loads in Node against a small DOM stub the same way the host loads it.
//
// What is locked down here (interop contract):
//   * §4 / I4 hidden-row attribution — a row another component declared hidden
//     must stay hidden when this plugin lifts its own claim, and the foreign
//     attribute must never be touched;
//   * §5 / I3 injection idempotency — repeated observer passes reuse the same
//     button node, never duplicate it, and never disturb a foreign sibling;
//   * I6 web/desktop isomorphism — relative routes only, no origin or
//     window.open, no Chromium-only surface;
//   * pass frequency — a streaming publish or a text-only mutation batch costs
//     no pass, a frame's records collapse into one, and the gate never starves
//     the ledger refresh or the self-healing backstop.
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const SOURCE = readFileSync(fileURLToPath(new URL('../src/client.js', import.meta.url)), 'utf8')
const SESSION_ID = 'session-11111111-1111-1111-1111-111111111111'
const OWNERS = { dshdt: 'data-dshdt-hidden', dshet: 'data-dshet-hidden', dsrr: 'data-dsrr-hidden' }

// --- selector support (only what the bundle and these tests use) ------------

function camelToAttr(prop) {
  return 'data-' + prop.replace(/[A-Z]/g, (ch) => '-' + ch.toLowerCase())
}

function splitSelector(selector) {
  const parts = []
  let current = ''
  let depth = 0
  for (const ch of selector.trim()) {
    if (ch === '[') depth += 1
    if (ch === ']') depth -= 1
    if (depth === 0 && /\s/.test(ch)) {
      if (current.length > 0) parts.push(current)
      current = ''
      continue
    }
    current += ch
  }
  if (current.length > 0) parts.push(current)
  return parts
}

function parseCompound(part) {
  const compound = { tag: null, id: null, attrs: [], classes: [] }
  let rest = part
  const tag = /^[a-zA-Z][\w-]*/.exec(rest)
  if (tag) {
    compound.tag = tag[0].toUpperCase()
    rest = rest.slice(tag[0].length)
  }
  while (rest.length > 0) {
    if (rest[0] === '[') {
      const end = rest.indexOf(']')
      const body = rest.slice(1, end).trim()
      const parsed = /^([\w-]+)\s*(?:([*^$]?=)\s*"?([^"\]]*)"?)?$/.exec(body)
      if (parsed === null) throw new Error('unsupported attribute selector: ' + body)
      compound.attrs.push({
        name: parsed[1].toLowerCase(),
        op: parsed[2] || null,
        value: parsed[3] === undefined ? null : parsed[3],
      })
      rest = rest.slice(end + 1)
    } else if (rest[0] === '.') {
      const parsed = /^\.([\w-]+)/.exec(rest)
      compound.classes.push(parsed[1])
      rest = rest.slice(parsed[0].length)
    } else if (rest[0] === '#') {
      const parsed = /^#([\w-]+)/.exec(rest)
      compound.id = parsed[1]
      rest = rest.slice(parsed[0].length)
    } else {
      throw new Error('unsupported selector token: ' + rest)
    }
  }
  return compound
}

const SELECTOR_CACHE = new Map()
function parseSelector(selector) {
  let parsed = SELECTOR_CACHE.get(selector)
  if (parsed === undefined) {
    parsed = splitSelector(selector).map(parseCompound)
    SELECTOR_CACHE.set(selector, parsed)
  }
  return parsed
}

function matchesCompound(element, compound) {
  if (compound.tag !== null && element.tagName !== compound.tag) return false
  if (compound.id !== null && element.getAttribute('id') !== compound.id) return false
  for (const name of compound.classes) if (!element.classList.contains(name)) return false
  for (const attr of compound.attrs) {
    const actual = element.getAttribute(attr.name)
    if (actual === null) return false
    if (attr.op === null) continue
    if (attr.op === '=' && actual !== attr.value) return false
    if (attr.op === '*=' && !actual.includes(attr.value)) return false
    if (attr.op === '^=' && !actual.startsWith(attr.value)) return false
    if (attr.op === '$=' && !actual.endsWith(attr.value)) return false
  }
  return true
}

function matchesSelector(element, compounds) {
  if (!matchesCompound(element, compounds[compounds.length - 1])) return false
  let index = compounds.length - 2
  let node = element.parentElement
  while (index >= 0 && node !== null) {
    if (matchesCompound(node, compounds[index])) index -= 1
    node = node.parentElement
  }
  return index < 0
}

// --- tiny DOM stub ----------------------------------------------------------

// Every attribute write goes through `setAttribute`, exactly like the real
// platform (where a write is what produces a MutationRecord and invalidates
// style). Counting them here is how a test proves a pass left the DOM alone.
const writeCounter = { attributes: 0, reset() { this.attributes = 0 } }

class StubElement {
  constructor(tagName, ownerDocument) {
    this.tagName = String(tagName).toUpperCase()
    // Real DOM elements are always nodeType 1; code that tells an element from a
    // text node in a MutationRecord reads it, so the stub has to carry it too.
    this.nodeType = 1
    this.ownerDocument = ownerDocument
    this.childNodes = []
    this.parentElement = null
    this.attrs = new Map()
    this.style = {}
    this.textContent = ''
    this.rectHeight = 20
    const self = this
    this.classList = {
      add(...names) {
        const set = new Set(self.className.split(/\s+/).filter(Boolean))
        for (const name of names) set.add(name)
        self.className = [...set].join(' ')
      },
      remove(...names) {
        const set = new Set(self.className.split(/\s+/).filter(Boolean))
        for (const name of names) set.delete(name)
        self.className = [...set].join(' ')
      },
      contains(name) {
        return self.className.split(/\s+/).includes(name)
      },
    }
    // Real-DOM semantics: dataset properties and data-* attributes are the same
    // storage, which is exactly what the attribution guard reads.
    this.dataset = new Proxy({}, {
      get: (_target, prop) => {
        if (typeof prop !== 'string') return undefined
        const value = self.getAttribute(camelToAttr(prop))
        return value === null ? undefined : value
      },
      set: (_target, prop, value) => {
        self.setAttribute(camelToAttr(prop), String(value))
        return true
      },
      deleteProperty: (_target, prop) => {
        self.removeAttribute(camelToAttr(prop))
        return true
      },
      has: (_target, prop) => typeof prop === 'string' && self.hasAttribute(camelToAttr(prop)),
    })
  }

  get className() {
    return this.getAttribute('class') || ''
  }

  set className(value) {
    this.setAttribute('class', String(value))
  }

  get firstElementChild() {
    return this.childNodes.length > 0 ? this.childNodes[0] : null
  }

  get lastElementChild() {
    return this.childNodes.length > 0 ? this.childNodes[this.childNodes.length - 1] : null
  }

  setAttribute(name, value) {
    writeCounter.attributes += 1
    this.attrs.set(String(name).toLowerCase(), String(value))
  }

  getAttribute(name) {
    const key = String(name).toLowerCase()
    return this.attrs.has(key) ? this.attrs.get(key) : null
  }

  hasAttribute(name) {
    return this.attrs.has(String(name).toLowerCase())
  }

  removeAttribute(name) {
    this.attrs.delete(String(name).toLowerCase())
  }

  appendChild(node) {
    if (node.parentElement !== null) node.parentElement.removeChild(node)
    this.childNodes.push(node)
    node.parentElement = this
    return node
  }

  removeChild(node) {
    const index = this.childNodes.indexOf(node)
    if (index >= 0) this.childNodes.splice(index, 1)
    node.parentElement = null
    return node
  }

  remove() {
    if (this.parentElement !== null) this.parentElement.removeChild(this)
  }

  descendants(out = []) {
    for (const child of this.childNodes) {
      out.push(child)
      child.descendants(out)
    }
    return out
  }

  querySelectorAll(selector) {
    const compounds = parseSelector(selector)
    return this.descendants().filter((element) => matchesSelector(element, compounds))
  }

  querySelector(selector) {
    const found = this.querySelectorAll(selector)
    return found.length > 0 ? found[0] : null
  }

  closest(selector) {
    const compounds = parseSelector(selector)
    let node = this
    while (node !== null) {
      if (matchesSelector(node, compounds)) return node
      node = node.parentElement
    }
    return null
  }

  getBoundingClientRect() {
    return { top: 0, left: 0, right: 100, bottom: this.rectHeight, width: 100, height: this.rectHeight }
  }
}

class StubDocument {
  constructor() {
    this.head = new StubElement('head', this)
    this.body = new StubElement('body', this)
    this.documentElement = new StubElement('html', this)
    this.documentElement.appendChild(this.head)
    this.documentElement.appendChild(this.body)
  }

  createElement(tagName) {
    return new StubElement(tagName, this)
  }

  querySelectorAll(selector) {
    const compounds = parseSelector(selector)
    return [...this.head.descendants(), ...this.body.descendants()].filter((element) => matchesSelector(element, compounds))
  }

  querySelector(selector) {
    const found = this.querySelectorAll(selector)
    return found.length > 0 ? found[0] : null
  }
}

// --- bundle host ------------------------------------------------------------

const DEFAULT_PAYLOAD = { ok: true, hidden: [], surface: [3], replyTurns: [], edits: [], markerTurns: [], lastSeq: 3 }

/** The shipped anchor list, restored by tests that override it. */
const DEFAULT_ANCHOR_NAMES = ['[class*="mtx-actions"]', '[class*="_actions"]']

function createEnv(options = {}) {
  // A caller can hand in a document another module instance already worked on:
  // that is what a re-apply over a live page looks like (new factory, new
  // module-level WeakMaps, same DOM).
  const document = options.document || new StubDocument()
  const state = { loaded: null, fetchCalls: [], rafQueue: [], timers: [], observers: [], cleanups: [], cancelledFrames: [], clearedTimers: [] }
  const payload = options.payload || DEFAULT_PAYLOAD
  // `deleteResponses` scripts the /delete route call by call, so a test can make
  // the first attempt report the forced-confirmation code and the retry succeed.
  const deleteQueue = Array.isArray(options.deleteResponses) ? [...options.deleteResponses] : []
  const fetchStub = (url, init) => {
    state.fetchCalls.push({ url, init })
    if (options.fetchFails === true) return Promise.reject(new Error('offline'))
    if (deleteQueue.length > 0 && String(url).startsWith('/dsh-delete-turn/delete')) {
      const next = deleteQueue.shift()
      return Promise.resolve({ ok: next.status === 200, status: next.status, json: async () => next.body })
    }
    return Promise.resolve({ ok: true, status: 200, json: async () => payload })
  }
  class MutationObserverStub {
    constructor(callback) {
      this.callback = callback
      this.disconnected = false
      state.observers.push(this)
    }

    observe(target, opts) {
      this.target = target
      this.options = opts
    }

    disconnect() {
      this.disconnected = true
    }
  }
  const window = {
    __ModuleLoader__: { load: (spec) => { state.loaded = spec } },
    setTimeout: (fn, ms) => { state.timers.push({ fn, ms }); return state.timers.length },
    clearTimeout: (handle) => { state.clearedTimers.push(handle) },
  }
  // `syncFrames` models an environment whose requestAnimationFrame runs the
  // callback BEFORE returning (a stub, a polyfill, a reduced-motion path) and
  // returns no handle - the case that used to wedge the overlay's scheduler.
  const requestAnimationFrame = (fn) => {
    if (options.syncFrames === true) {
      fn()
      return undefined
    }
    state.rafQueue.push(fn)
    return state.rafQueue.length
  }
  // The real platform cancels a queued frame by its handle. A no-op here would
  // let the scheduler look like it cancelled while the callback still fired,
  // which is exactly the bug this pair exists to catch.
  const cancelAnimationFrame = (handle) => {
    state.cancelledFrames.push(handle)
    if (typeof handle === 'number') state.rafQueue[handle - 1] = undefined
  }
  const react = {
    useEffect(effect) {
      const cleanup = effect()
      if (typeof cleanup === 'function') state.cleanups.push(cleanup)
    },
    // Enough for a one-shot render: the settings card's toggle writes through
    // the store itself, so a re-render is not needed to observe the change.
    useState(initial) {
      return [initial, () => {}]
    },
  }
  const jsx = (type, props) => ({ type, props })
  const requireStub = (id) => {
    if (id === 'react') return react
    if (id === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment: Symbol('Fragment') }
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return { Modal: jsx, Button: jsx, Checkbox: jsx }
    throw new Error('unexpected client require: ' + id)
  }
  const factory = new Function(
    'window',
    'document',
    'MutationObserver',
    'HTMLElement',
    'fetch',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'console',
    SOURCE,
  )
  // `frameless` models an environment with no animation frame at all (the
  // scheduler then falls back to setTimeout, and its handle has to be cancelled
  // with clearTimeout instead).
  factory(
    window,
    document,
    MutationObserverStub,
    StubElement,
    fetchStub,
    options.frameless === true ? undefined : requestAnimationFrame,
    options.frameless === true ? undefined : cancelAnimationFrame,
    console,
  )
  const spec = state.loaded
  assert.ok(spec, 'the bundle must register itself with window.__ModuleLoader__')

  return {
    document,
    state,
    spec,
    module: spec.factory(requireStub),
    addRow(rowOptions = {}) {
      const row = document.createElement('div')
      row.setAttribute('data-chat-flow-key', rowOptions.key || 'k1')
      // 0.3.0-rc.1 起，过程组的行把纯 node key 放在 `data-chat-node-key` 上，
      // 而 `data-chat-flow-key` 变成了复合 key。桩要能造出这两种形状。
      if (rowOptions.nodeKey !== undefined) row.setAttribute('data-chat-node-key', rowOptions.nodeKey)
      if (rowOptions.groupKey !== undefined) row.setAttribute('data-chat-group-key', rowOptions.groupKey)
      if (rowOptions.stepProcess === true) row.setAttribute('data-step-process', 'true')
      if (rowOptions.flowKind !== undefined) row.setAttribute('data-chat-flow-kind', rowOptions.flowKind)
      if (rowOptions.turn !== undefined) row.setAttribute('data-chat-turn', String(rowOptions.turn))
      if (rowOptions.actions === true) {
        const bar = document.createElement('div')
        bar.setAttribute('class', 'ds_chat_message_actions_1a2b')
        const own = document.createElement('button')
        own.setAttribute('class', 'host-action')
        bar.appendChild(own)
        row.appendChild(bar)
      }
      document.body.appendChild(row)
      return row
    },
    snapshotFor(rows, seqOf, nodeOf) {
      const nodes = new Map()
      for (const row of Array.isArray(rows) ? rows : [rows]) {
        // 宿主不给「过程组外壳」生成节点：它的 key 是 group key，不是节点 key。
        // 夹具要是给它也造一个节点，就测不出「外壳该跟着本组一起消失」这件事。
        if (row.getAttribute('data-chat-group-key') !== null || row.getAttribute('data-step-process') !== null) continue
        // 快照的钥匙是**节点 key**。0.3.0-rc.1 里过程行的 flow-key 已经变成
        // `[nodeKey, part]` 的复合值，拿它当钥匙就等于在真实环境里造了一份错的快照。
        const key = row.getAttribute('data-chat-node-key') ?? row.getAttribute('data-chat-flow-key')
        // 复合 key（`["process", member, part]` / `[nodeKey, part]`）是包装行的，
        // 它的锚点是里面那一项，本身不是一个节点。真实快照不会给它建条目。
        if (key.startsWith('[')) continue
        // A row normally names the seq the log appended, but a message another
        // producer replaced is drawn from its live node - so a caller can pin
        // that seq and test the mapping in both directions.
        const seq = seqOf && typeof seqOf[key] === 'number' ? seqOf[key] : 3
        // A caller may also dictate the node itself, for rows whose kind is not
        // a message (an answer step, a tail, a failure card).
        const override = nodeOf && nodeOf[key]
        nodes.set(key, override ? { anchorSeq: seq, ...override } : { kind: 'user', data: { seq }, anchorSeq: seq })
      }
      return { nodes }
    },
    // What another owner does when it hides a row: its own attribution
    // attribute plus the inline hide.
    hideByPlugin(row, ns) {
      row.setAttribute(OWNERS[ns], '1')
      row.style.display = 'none'
    },
    settle() {
      return new Promise((resolve) => setTimeout(resolve, 0)).then(() => new Promise((resolve) => setTimeout(resolve, 0)))
    },
    mutate() {
      for (const observer of state.observers) if (!observer.disconnected) observer.callback([])
      for (const fn of state.rafQueue.splice(0)) fn()
    },
    /** Deliver one batch to the live observers, the way the platform does. */
    deliver(records) {
      for (const observer of state.observers) if (!observer.disconnected) observer.callback(records)
    },
    /** Run whatever the next frame would run, without delivering a batch. */
    flushFrames() {
      for (const fn of state.rafQueue.splice(0)) if (typeof fn === 'function') fn()
    },
    writeCounter() { return writeCounter },
    cancelledFrames() { return state.cancelledFrames },
    clearedTimers() { return state.clearedTimers },
    frames() { return state.rafQueue.filter((fn) => typeof fn === 'function').length },
    fireTimers() {
      for (const timer of state.timers.splice(0)) timer.fn()
    },
  }
}

function mount(options = {}) {
  const env = createEnv(options)
  const components = new Map()
  const locales = new Map()
  // Every cleanup an effect registered, so a test can run what a fiber teardown
  // runs (cordis disposes them newest first).
  const disposers = []
  const ctx = {
    effect: (fn) => {
      const cleanup = fn()
      if (typeof cleanup === 'function') disposers.push(cleanup)
      return cleanup
    },
    inject: (names, fn) => fn({}),
    slots: {
      // `withoutUserActions` 模拟 0.3.0 之前的宿主：没有
      // conversation.chat.user-actions 这个槽，inject 的回调永远不跑。
      inject: (name, fn) => {
        if (options.withoutUserActions === true && name === 'conversation.chat.user-actions') return () => {}
        return fn()
      },
      register(slotSpec, Component) {
        components.set(slotSpec.name + '#' + slotSpec.id, { spec: slotSpec, Component })
        return () => {}
      },
    },
    locale: {
      register(ns, dict) {
        locales.set(ns, dict)
        return () => {}
      },
    },
  }
  env.module.apply(ctx)
  env.components = components
  env.locales = locales
  env.dispose = () => {
    for (const cleanup of disposers.splice(0).reverse()) cleanup()
  }
  return env
}

// Mount the overlay entry the way the host does: the slot registration hands
// back the controller, and the standard hooks feed it the chat snapshot.
function mountOverlay(options = {}) {
  const env = mount(options)
  const entry = env.components.get('conversation.input.overlay#delete-turn')
  assert.ok(entry, 'the overlay slot must register under its own id')
  const injected = entry.spec.inject(options.sessionId || SESSION_ID)
  const dict = env.locales.get('dsh-delete-turn')
  const t = (key) => (dict && dict.zh[key]) || key
  const render = (snapshot) => {
    for (const cleanup of env.state.cleanups.splice(0)) cleanup()
    const tree = entry.Component({
      useChat: (selector) => selector(snapshot),
      useDeletion: (selector) => selector(injected.hooks.deletion.getSnapshot()),
      controller: injected.controller,
      t,
    })
    // The pass is coalesced to the next frame now, so a render hands the
    // scheduler its inputs and the frame that follows runs it. Flushing here is
    // what the browser would do before the next paint.
    //
    // `holdFrames` leaves the queued frame where it is, so a test can unmount
    // with a pass still in flight - the state `clear()` has to cancel.
    if (options.holdFrames !== true) for (const fn of env.state.rafQueue.splice(0)) fn()
    return tree
  }
  return { env, controller: injected.controller, render, spec: entry.spec }
}

// The header entry is its own slot registration sharing the same per-session
// controller; a test mounts it the way the host does.
function mountHeader(options = {}) {
  const env = mount(options)
  const entry = env.components.get('conversation.session.header.utilities#delete-turn')
  assert.ok(entry, 'the header utilities slot must register under its own id')
  const injected = entry.spec.inject(options.sessionId || SESSION_ID)
  return { env, controller: injected.controller }
}

function mountHeaderTree(env, controller) {
  const entry = env.components.get('conversation.session.header.utilities#delete-turn')
  const dict = env.locales.get('dsh-delete-turn')
  const t = (key) => (dict && dict.zh[key]) || key
  return entry.Component({
    useDeletion: (selector) => selector(controller.getSnapshot()),
    controller,
    t,
  })
}

// --- I4 hidden-row attribution ---------------------------------------------

test('a row another component declared hidden stays hidden when we lift our own claim', async () => {
  const { env, render } = mountOverlay()
  const row = env.addRow({ key: 'k1', turn: 1 })
  env.hideByPlugin(row, 'dshdt')
  env.hideByPlugin(row, 'dshet')
  const snapshot = env.snapshotFor(row)

  render(snapshot)
  await env.settle()
  render(snapshot)

  assert.equal(row.hasAttribute('data-dshdt-hidden'), false, 'our own claim is dropped')
  assert.equal(row.getAttribute('data-dshet-hidden'), '1', 'a foreign claim is never cleared')
  assert.equal(row.style.display, 'none', 'the foreign hide keeps the row hidden')
  assert.equal(row.style.height, '', 'our collapse styles are still cleaned up')
  assert.equal(row.querySelectorAll('.dshdt-action').length, 1, 'the row action is still injected')
})

test('rerun-turn attribution is honored the same way', async () => {
  const { env, render } = mountOverlay()
  const row = env.addRow({ key: 'k1', turn: 1 })
  env.hideByPlugin(row, 'dshdt')
  env.hideByPlugin(row, 'dsrr')
  const snapshot = env.snapshotFor(row)

  render(snapshot)
  await env.settle()
  render(snapshot)

  assert.equal(row.hasAttribute('data-dshdt-hidden'), false)
  assert.equal(row.getAttribute('data-dsrr-hidden'), '1')
  assert.equal(row.style.display, 'none')
})

test('a foreign claim set only through the attribute is honored too', async () => {
  const { env, render } = mountOverlay()
  const row = env.addRow({ key: 'k1', turn: 1 })
  env.hideByPlugin(row, 'dshdt')
  row.setAttribute('data-dshet-hidden', '1')
  row.style.display = ''
  const snapshot = env.snapshotFor(row)

  render(snapshot)
  await env.settle()
  render(snapshot)

  assert.equal(row.style.display, 'none', 'attribution alone is enough to keep the row hidden')
})

test('our own hide is still restorable when nobody else claims the row', async () => {
  const { env, render } = mountOverlay()
  const row = env.addRow({ key: 'k1', turn: 1 })
  env.hideByPlugin(row, 'dshdt')
  const snapshot = env.snapshotFor(row)

  render(snapshot)
  await env.settle()
  render(snapshot)

  assert.equal(row.hasAttribute('data-dshdt-hidden'), false)
  assert.equal(row.style.display, '')
  assert.equal(row.style.height, '')
})

test('a row the ledger still holds hidden keeps its own collapse', async () => {
  const payload = { ok: true, hidden: [{ seq: 3, mode: 'message' }], surface: [], replyTurns: [], edits: [], markerTurns: [], lastSeq: 3 }
  const { env, render } = mountOverlay({ payload })
  const row = env.addRow({ key: 'k1', turn: 1 })
  const snapshot = env.snapshotFor(row)

  render(snapshot)
  await env.settle()
  render(snapshot)

  assert.equal(row.dataset.dshdtHidden, '1')
  assert.equal(row.style.display, 'none')
  assert.equal(row.querySelectorAll('.dshdt-action').length, 0)
})

// The row of a deleted message names the LIVE node - the deletion carrier this
// plugin appended - not the seq the log recorded as shadowed. A hide check that
// consults 'hidden' alone never matches that row, so the deletion succeeds, the
// model context loses the message, and the row (now drawing the carrier's empty
// content) stays on screen: the empty bubble a user sees after deleting. The
// host already publishes the link as 'replacement' on every hidden entry, so the
// check indexes it and the row collapses like any other.
test('a deleted row is hidden when the transcript names its replacement carrier', async () => {
  const payload = { ok: true, hidden: [{ seq: 10, mode: 'message', replacement: 11 }], surface: [11], replyTurns: [], edits: [], markerTurns: [], lastSeq: 11 }
  const { env, render } = mountOverlay({ payload })
  const row = env.addRow({ key: 'k1', turn: 1 })
  const snapshot = env.snapshotFor(row, { k1: 11 })

  render(snapshot)
  await env.settle()
  render(snapshot)

  assert.equal(row.dataset.dshdtHidden, '1', 'the row naming the carrier is hidden')
  assert.equal(row.style.display, 'none')
  assert.equal(row.querySelectorAll('.dshdt-action').length, 0, 'a hidden row offers no action')
})

test('the same row is still hidden when it names the shadowed seq', async () => {
  // The other direction, which already worked: the row reports the original.
  const payload = { ok: true, hidden: [{ seq: 10, mode: 'message', replacement: 11 }], surface: [11], replyTurns: [], edits: [], markerTurns: [], lastSeq: 11 }
  const { env, render } = mountOverlay({ payload })
  const row = env.addRow({ key: 'k1', turn: 1 })
  const snapshot = env.snapshotFor(row, { k1: 10 })

  render(snapshot)
  await env.settle()
  render(snapshot)

  assert.equal(row.dataset.dshdtHidden, '1', 'the shadowed seq still hides')
})

test('the turn-navigation rail drops an emptied turn and closes its slot', async () => {
  const { env, render } = mountOverlay()
  const nav = env.document.createElement('nav')
  const container = env.document.createElement('div')
  container.style.height = '32px'
  const marks = []
  for (let turn = 1; turn <= 3; turn += 1) {
    const mark = env.document.createElement('button')
    mark.setAttribute('data-index', String(turn - 1))
    mark.setAttribute('aria-label', `跳转到第 ${turn} 轮`)
    mark.style.transform = `translate3d(0px, ${(turn - 1) * 10 + 1}px, 0px)`
    container.appendChild(mark)
    marks.push(mark)
  }
  nav.appendChild(container)
  env.document.body.appendChild(nav)
  const first = env.addRow({ key: 'k1', turn: 1 })
  const second = env.addRow({ key: 'k2', turn: 2 })
  const third = env.addRow({ key: 'k3', turn: 3 })
  const snapshot = env.snapshotFor(first, second, third)

  render(snapshot)
  await env.settle()
  render(snapshot)
  assert.equal(marks[2].style.transform, 'translate3d(0px, 21px, 0px)', 'the host spacing is untouched')

  // Every row of turn 2 is gone, so the turn no longer appears in the view. A
  // collapse is a host re-render, which is what wakes the pass; the rail reads
  // layout, and layout alone carries no mutation.
  second.rectHeight = 0
  env.mutate()
  render(snapshot)
  assert.equal(marks[1].getAttribute('data-dshdt-hidden'), '1', 'the emptied turn keeps no mark')
  assert.equal(marks[2].style.transform, 'translate3d(0px, 11px, 0px)', 'the next live mark closes the gap')
  assert.equal(container.style.height, '32px', "the host's own height is kept: it is what its window measures")

  // Content comes back: the mark and the host's own spacing return.
  second.rectHeight = 20
  env.mutate()
  render(snapshot)
  assert.equal(marks[1].hasAttribute('data-dshdt-hidden'), false)
  assert.equal(marks[2].style.transform, 'translate3d(0px, 21px, 0px)')
  assert.equal(container.style.height, '32px')
})

// --- issue #3: the action strip a shadowing plugin publishes ---------------
//
// `dsh-plugin-message-edit` shadows conversation.chat.node's user slot and draws
// its own strip with its own class name (`.mtx-actions`). The host fragment the
// overlay used to look for (`[class*="_actions"]`) matches nothing there, so the
// host fell back to absolute positioning and the trash landed above the edit
// button - and on the editor box itself while a row was being edited.

function addShadowedRow(env, key, { editor = false } = {}) {
  const row = env.document.createElement('div')
  row.setAttribute('data-chat-flow-key', key)
  row.setAttribute('data-chat-turn', '1')
  if (editor) {
    // While a row is being edited the shadow plugin dismantles its strip: there
    // is no anchor left at all, which is exactly the reported situation.
    const box = env.document.createElement('div')
    box.setAttribute('class', 'mtx-editor')
    row.appendChild(box)
  } else {
    const bar = env.document.createElement('div')
    bar.setAttribute('class', 'mtx-row-actions mtx-actions')
    const own = env.document.createElement('button')
    own.setAttribute('class', 'mtx-pencil')
    bar.appendChild(own)
    row.appendChild(bar)
  }
  env.document.body.appendChild(row)
  return row
}

test('the delete entry lands in a shadowing plugin own strip, not the floating corner', async () => {
  const { env, render } = mountOverlay()
  const row = addShadowedRow(env, 'shadowed')
  const bar = row.querySelector('.mtx-actions')
  const snapshot = env.snapshotFor(row)

  render(snapshot)
  await env.settle()

  const injected = row.querySelectorAll('.dshdt-action-host')
  assert.equal(injected.length, 1, 'the host is injected once')
  const host = injected[0]
  assert.equal(host.parentElement, bar, 'the shadowing strip is the anchor, not the row corner')
  assert.equal(host.classList.contains('dshdt-floating'), false, 'nothing floats over the edit button')
  assert.equal(row.classList.contains('dshdt-row'), false, 'the row is not turned into a positioning box')
  assert.match(host.getAttribute('data-dshdt-anchor'), /mtx-actions/, 'the landed selector travels back for CSS')
})

test('the host strip still wins when a row carries it', async () => {
  const { env, render } = mountOverlay()
  const row = env.addRow({ key: 'hosted', turn: 1, actions: true })
  const bar = row.querySelector('[class*="_actions"]')
  render(env.snapshotFor(row))
  await env.settle()
  const host = row.querySelectorAll('.dshdt-action-host')[0]
  assert.equal(host.parentElement, bar, 'the host strip is still the anchor')
  assert.equal(host.getAttribute('data-dshdt-anchor'), '[class*="_actions"]')
})

test('an in-place editor owns the corner, so the trash steps out until it closes', async () => {
  const { env, render } = mountOverlay()
  const row = addShadowedRow(env, 'editing', { editor: true })
  const snapshot = env.snapshotFor(row)

  render(snapshot)
  await env.settle()

  const host = row.querySelectorAll('.dshdt-action-host')[0]
  assert.ok(host, 'the host is still injected so it can come back')
  assert.equal(host.style.display, 'none', 'it does not sit on the editor box')
  assert.equal(host.classList.contains('dshdt-floating'), true, 'no strip is published while editing')

  // The editor closes: the shadow plugin puts its strip back, and the next pass
  // returns the host to it. No extra listener is needed - the observer re-runs
  // applyDom.
  row.querySelector('.mtx-editor').remove()
  const bar = env.document.createElement('div')
  bar.setAttribute('class', 'mtx-row-actions mtx-actions')
  const own = env.document.createElement('button')
  own.setAttribute('class', 'mtx-pencil')
  bar.appendChild(own)
  row.appendChild(bar)
  env.mutate()
  await env.settle()

  assert.equal(host.style.display, '', 'the hide is lifted')
  assert.equal(host.parentElement, bar, 'back in the strip it belongs to')
})

test('a custom anchor list from storage is honoured, and a junk entry is dropped', async () => {
  const { env, render } = mountOverlay()
  env.module.setActionAnchors(['', '[class*="mtx-actions"]', '  ', '[class*="neither"]'])
  assert.deepEqual(
    env.module.getPrefs().actionAnchors,
    ['[class*="mtx-actions"]', '[class*="neither"]'],
    'blank entries are dropped, a selector that merely matches nothing is kept',
  )
  const row = addShadowedRow(env, 'custom')
  const bar = row.querySelector('.mtx-actions')
  render(env.snapshotFor(row))
  await env.settle()
  assert.equal(row.querySelectorAll('.dshdt-action-host')[0].parentElement, bar)
  env.module.setActionAnchors(DEFAULT_ANCHOR_NAMES)
})

test('an unparseable selector in storage does not take the apply pass down', async () => {
  const { env, render } = mountOverlay()
  // `:has(` is valid CSS but the DOM rejects it on old engines; a hand-typed
  // entry like `[` is not a selector at all. Either way the pass must continue.
  env.module.setActionAnchors(['[class*="mtx-actions"]', '[bad-selector'])
  const row = addShadowedRow(env, 'tolerant')
  const bar = row.querySelector('.mtx-actions')
  render(env.snapshotFor(row))
  await env.settle()
  assert.equal(row.querySelectorAll('.dshdt-action-host')[0].parentElement, bar)
  env.module.setActionAnchors(DEFAULT_ANCHOR_NAMES)
})

// --- I3 injection idempotency ----------------------------------------------

test('repeated observer passes reuse one button and never move a foreign sibling', async () => {
  const { env, render } = mountOverlay()
  const row = env.addRow({ key: 'k1', turn: 1, actions: true })
  const bar = row.querySelector('[class*="_actions"]')
  const hostButton = bar.firstElementChild
  const snapshot = env.snapshotFor(row)

  render(snapshot)
  await env.settle()
  render(snapshot)

  const injected = row.querySelectorAll('.dshdt-action-host')
  assert.equal(injected.length, 1, 'exactly one injected host')
  const host = injected[0]
  assert.equal(host.parentElement, bar, 'the row own action bar is the anchor')

  // Another component's node lands after ours...
  const foreign = env.document.createElement('span')
  foreign.setAttribute('data-dshet-action', '1')
  bar.appendChild(foreign)

  env.mutate()
  env.mutate()

  const after = row.querySelectorAll('.dshdt-action-host')
  assert.equal(after.length, 1, 'no duplicate after observer re-entry')
  assert.equal(after[0], host, 'the same node is reused, never removed and re-inserted')
  assert.equal(bar.lastElementChild, foreign, 'a foreign sibling keeps its position')
  assert.equal(hostButton.parentElement, bar, 'the host own button is untouched')
  assert.equal(row.querySelectorAll('.dshdt-action').length, 1)
})

// --- the observer must not answer its own write -------------------------------
//
// The overlay observes `document.body` to pick up rows the host appends, and
// `applyDom` then writes injected hosts into those very rows. Re-inserting a host
// is a childList change, so the observer is handed back the plugin's own write.
// Reacting to it schedules the next pass, which writes again - a pass loop that
// never settles. Measured live on a 176-step transcript while the session was
// idle: one core at 100%, ~320 host moves and ~200 style recalculations per
// second, frame rate down from 62 to 11.

/** A childList MutationRecord shape, enough for the apply guard to read. */
function childListRecord(added, removed = []) {
  return { type: 'childList', addedNodes: added, removedNodes: removed }
}

/** Deliver one batch to every live observer, the way the platform would. */
function deliver(env, records) {
  for (const observer of env.state.observers) if (!observer.disconnected) observer.callback(records)
}

test('a batch naming only our own injected nodes never schedules another pass', async () => {
  const { env, render } = mountOverlay()
  const row = env.addRow({ key: 'k1', turn: 1 })
  render(env.snapshotFor(row))
  await env.settle()

  const host = row.querySelector('.dshdt-action-host')
  assert.ok(host, 'the row carries an injected host')
  assert.equal(host.nodeType, 1, 'the stub models an element, as the real DOM does')

  const queued = env.state.rafQueue.length
  deliver(env, [childListRecord([host], [host])])
  assert.equal(env.state.rafQueue.length, queued, 'moving our own host is not news')

  env.mutate()
  assert.equal(row.querySelectorAll('.dshdt-action-host').length, 1, 'still exactly one host')
})

test('a batch naming a host row still wakes the pass', async () => {
  const { env, render } = mountOverlay()
  const row = env.addRow({ key: 'k1', turn: 1 })
  render(env.snapshotFor(row))
  await env.settle()

  const late = env.document.createElement('div')
  late.setAttribute('data-chat-flow-key', 'k2')
  const queued = env.state.rafQueue.length
  deliver(env, [childListRecord([late])])
  assert.equal(env.state.rafQueue.length, queued + 1, 'a row the host drew is news')
})

test('a transcript row stays foreign even after this plugin classes it', async () => {
  const { env, render } = mountOverlay()
  const row = env.addRow({ key: 'k1', turn: 1 })
  render(env.snapshotFor(row))
  await env.settle()
  assert.equal(row.classList.contains('dshdt-row'), true, 'the row carries our layout class')

  const queued = env.state.rafQueue.length
  deliver(env, [childListRecord([row])])
  assert.equal(env.state.rafQueue.length, queued + 1, 'our class on a host row does not make it ours')
})

// --- I3 re-apply: a second apply adopts, it never stacks --------------------
//
// The live symptom this locks down: the bundle is re-applied while the page
// keeps its DOM (HMR, a plugin toggle, a bundle-group reload). Every apply
// starts with a fresh module instance - fresh WeakMaps - while the host nodes
// the previous one injected are still sitting in the rows, so an injection that
// cannot recognise its own nodes stacks one more button per apply.

test('a re-apply round leaves exactly one host and never touches host or foreign nodes', async () => {
  const document = new StubDocument()
  const first = mountOverlay({ document })
  const row = first.env.addRow({ key: 'k1', turn: 1, actions: true })
  const bar = row.querySelector('[class*="_actions"]')
  const hostButton = bar.firstElementChild
  const foreign = document.createElement('span')
  foreign.setAttribute('data-dshet-action', '1')
  bar.appendChild(foreign)
  const snapshot = first.env.snapshotFor(row)

  first.render(snapshot)
  await first.env.settle()
  first.render(snapshot)
  const before = row.querySelectorAll('.dshdt-action-host')
  assert.equal(before.length, 1, 'the first apply injects exactly one host')
  const injected = before[0]

  assert.equal(bar.childNodes[0], hostButton, 'the host own button stays first')
  assert.equal(bar.childNodes[1], foreign, 'a sibling plugin node keeps its position')
  assert.equal(bar.childNodes[2], injected, 'our host is appended behind both')

  // What a fiber teardown runs: the nodes this plugin injected go away, and
  // nothing else does.
  first.env.dispose()
  assert.equal(injected.parentElement, null, 'dispose takes the injected host away')
  assert.equal(row.querySelectorAll('.dshdt-action-host').length, 0, 'no injected host survives a dispose')
  assert.equal(bar.childNodes.length, 2, 'dispose removed exactly the node it injected')
  assert.equal(bar.childNodes[0], hostButton, 'dispose never touches the host own button')
  assert.equal(bar.childNodes[1], foreign, 'dispose never touches a sibling plugin node')

  // A fresh module instance onto the same, still-live DOM.
  const second = mountOverlay({ document })
  second.render(snapshot)
  await second.env.settle()
  second.render(snapshot)

  assert.equal(row.querySelectorAll('.dshdt-action-host').length, 1, 'the second apply leaves one host')
  assert.equal(row.querySelectorAll('.dshdt-action').length, 1, 'and one button')
  assert.equal(bar.childNodes[0], hostButton, 'the host own button is still first')
  assert.equal(bar.childNodes[1], foreign, 'the sibling plugin node is still next')
  assert.equal(bar.childNodes.length, 3, 'exactly one injected host came back')

  // A third round, to catch anything that only leaks after two of them.
  second.env.dispose()
  const third = mountOverlay({ document })
  third.render(snapshot)
  await third.env.settle()
  third.render(snapshot)
  assert.equal(row.querySelectorAll('.dshdt-action-host').length, 1, 'still one host after two re-applies')
  assert.equal(document.querySelectorAll('style[data-plugin-css="dsh-delete-turn/delete-turn.css"]').length, 1, 'the style tag never stacks either')
})

test('a second live instance adopts the existing host node instead of rebuilding it', async () => {
  const document = new StubDocument()
  const first = mountOverlay({ document })
  const row = first.env.addRow({ key: 'k1', turn: 1, actions: true })
  const bar = row.querySelector('[class*="_actions"]')
  const snapshot = first.env.snapshotFor(row)

  first.render(snapshot)
  await first.env.settle()
  const tree = first.render(snapshot)
  assert.equal(tree.props.children[0].props['data-dshdt-overlay'], '1', 'the slot root carries the namespace too')
  const host = row.querySelectorAll('.dshdt-action-host')[0]
  assert.equal(host.getAttribute('data-dshdt-action-host'), '1', 'the injected host carries this plugin namespace')

  // Re-applied over a live page: no teardown has run yet, so the previous
  // instance's node is still there. This is the order the ghost buttons came
  // from, and it must end in one node, the same object (contract §5: never
  // remove and re-insert).
  const second = mountOverlay({ document })
  second.render(snapshot)
  await second.env.settle()
  second.render(snapshot)

  const after = row.querySelectorAll('.dshdt-action-host')
  assert.equal(after.length, 1, 'no ghost host is stacked on the row')
  assert.equal(after[0], host, 'the existing node is adopted as it is')
  assert.equal(host.parentElement, bar, 'adoption does not move it either')

  // The old instance is torn down afterwards (a reload racing a re-apply). Its
  // sweep takes that node out; the live instance still holds it and puts it
  // back, which is the self-healing we want. The teardown is a host-side change
  // the live instance sees as a batch; nothing else would wake it.
  first.env.dispose()
  second.env.mutate()
  second.render(snapshot)
  const settled = row.querySelectorAll('.dshdt-action-host')
  assert.equal(settled.length, 1, 'exactly one host once the old instance is gone')
  assert.equal(settled[0], host, 'the surviving instance re-attaches the node it holds')
})

test('a host left by a build without the namespace attribute is adopted, not duplicated', async () => {
  const document = new StubDocument()
  const { env, render } = mountOverlay({ document })
  const row = env.addRow({ key: 'k1', turn: 1, actions: true })
  const bar = row.querySelector('[class*="_actions"]')
  // What the previous release of this bundle leaves behind: class only, no
  // namespace attribute, so the WeakMap of the new module cannot see it.
  const ghost = document.createElement('span')
  ghost.className = 'dshdt-action-host'
  const ghostButton = document.createElement('button')
  ghostButton.className = 'dshdt-action dshdt-row-action'
  ghost.appendChild(ghostButton)
  bar.appendChild(ghost)
  const snapshot = env.snapshotFor(row)

  render(snapshot)
  await env.settle()
  render(snapshot)

  const hosts = row.querySelectorAll('.dshdt-action-host')
  assert.equal(hosts.length, 1, 'the pre-namespace host is adopted instead of stacking a ghost')
  assert.equal(hosts[0], ghost)
  assert.equal(ghost.getAttribute('data-dshdt-action-host'), '1', 'the adopted host is stamped with the namespace')
  assert.equal(ghostButton.getAttribute('aria-label'), '删除这条消息', 'the adopted button is rewired to this instance')
})

test('row and reasoning hosts are adopted separately and never swapped', async () => {
  const document = new StubDocument()
  const first = mountOverlay({ document })
  const row = first.env.addRow({ key: 'k1', turn: 1 })
  const think = document.createElement('div')
  think.setAttribute('data-variant', 'think')
  row.appendChild(think)
  const snapshot = { nodes: new Map([['k1', { kind: 'assistant-step', data: { seq: 3, finalNode: { seq: 3 } }, anchorSeq: 3 }]]) }
  const rowHosts = () => row.querySelectorAll('.dshdt-action-host').filter((host) => !host.classList.contains('dshdt-think-action'))
  const thinkHosts = () => think.querySelectorAll('.dshdt-action-host')

  first.render(snapshot)
  await first.env.settle()
  first.render(snapshot)
  assert.equal(rowHosts().length, 1, 'the row gets its own host')
  assert.equal(thinkHosts().length, 1, 'the reasoning card gets its own host')
  const firstRowHost = rowHosts()[0]
  const firstThinkHost = thinkHosts()[0]
  assert.notEqual(firstRowHost, firstThinkHost)
  assert.equal(firstThinkHost.getAttribute('data-dshdt-think-action'), '1', 'a reasoning host is marked as such')
  assert.equal(firstRowHost.hasAttribute('data-dshdt-think-action'), false, 'a row host is not')
  assert.equal(firstThinkHost.parentElement, think, 'the reasoning button stays inside the reasoning card')

  // Second instance while the first one's nodes are still in the DOM. The
  // reasoning host is inside the message row, so a row injection that only
  // looked for "my namespace attribute" would hijack the reasoning button and
  // pull it into the message row.
  const second = mountOverlay({ document })
  second.render(snapshot)
  await second.env.settle()
  second.render(snapshot)

  assert.equal(rowHosts().length, 1, 'still one row host')
  assert.equal(thinkHosts().length, 1, 'still one reasoning host')
  assert.equal(rowHosts()[0], firstRowHost, 'the row host is the same node')
  assert.equal(thinkHosts()[0], firstThinkHost, 'the reasoning host is the same node')
  assert.equal(thinkHosts()[0].parentElement, think, 'the reasoning host is still inside the reasoning card')
  assert.equal(row.querySelectorAll('.dshdt-action-host').length, 2, 'two hosts in this row, no ghosts')

  first.env.dispose()
  second.env.dispose()
  const third = mountOverlay({ document })
  third.render(snapshot)
  await third.env.settle()
  third.render(snapshot)
  assert.equal(row.querySelectorAll('.dshdt-action-host').length, 2, 'one row host and one reasoning host after the round')
  assert.equal(thinkHosts().length, 1)
  assert.equal(rowHosts().length, 1)
})

// --- I6 web / desktop isomorphism ------------------------------------------

test('the client half keeps relative routes and no web-only surface', async () => {
  const { env, render } = mountOverlay()
  render(env.snapshotFor(env.addRow({ key: 'k1', turn: 1 })))
  await env.settle()

  assert.ok(env.state.fetchCalls.length >= 1, 'the state route is read on mount')
  const url = env.state.fetchCalls[0].url
  assert.ok(url.startsWith('/dsh-delete-turn/state?sessionId='), 'relative route, got: ' + url)
  assert.equal(url.includes('//'), false, 'no origin is concatenated')
  assert.equal(new URL(url, 'http://localhost').searchParams.get('sessionId'), SESSION_ID)

  assert.doesNotMatch(SOURCE, /location\.(origin|port|host|protocol|href)/)
  assert.doesNotMatch(SOURCE, /window\.open\b/)
  assert.doesNotMatch(SOURCE, /showDirectoryPicker|navigator\.clipboard/)
  assert.doesNotMatch(SOURCE, /showPopover|showModal\(|<dialog/)
  assert.doesNotMatch(SOURCE, /__DSH_BOOT__/)
})

// --- the turn-delete entry (mode turn) ------------------------------------

const TURN_PAYLOAD = { ok: true, hidden: [], surface: [3], turnSeqs: [3], replyTurns: [], edits: [], markerTurns: [], lastSeq: 3 }

function click(button) {
  button.onclick({ preventDefault() {}, stopPropagation() {} })
}

test('an advertised prompt offers the turn-delete beside the delete action', async () => {
  const { env, render, controller } = mountOverlay({ payload: TURN_PAYLOAD })
  const row = env.addRow({ key: 'k1', turn: 1, actions: true })
  const snapshot = env.snapshotFor(row)
  render(snapshot)
  await env.settle()
  // The state arrives asynchronously and the overlay re-applies on publish, the
  // same second pass the real client runs when the controller publishes.
  render(snapshot)

  // The trash action's own contract is untouched: one host, one row button.
  assert.equal(row.querySelectorAll('.dshdt-action-host').length, 1, 'still exactly one injected host')
  assert.equal(row.querySelectorAll('.dshdt-action').length, 1, 'still exactly one trash button')
  assert.equal(row.getAttribute('data-dshdt-turn'), '1', 'the row declares the second entry')
  const turnButton = row.querySelectorAll('.dshdt-turn')
  assert.equal(turnButton.length, 1, 'one turn-delete button, inside the same host')
  assert.equal(turnButton[0].getAttribute('aria-label'), '删除这一轮')
  assert.equal(turnButton[0].parentElement, row.querySelectorAll('.dshdt-action-host')[0], 'it rides in the row host')

  click(turnButton[0])
  assert.deepEqual(controller.getSnapshot().dialog, { mode: 'turn', seq: 3, label: 'turn' })
  click(row.querySelectorAll('.dshdt-action')[0])
  assert.deepEqual(controller.getSnapshot().dialog, { mode: 'message', seq: 3, label: 'message' }, 'the trash action keeps its own mode')
})

test('a row the host does not advertise carries no turn-delete entry', async () => {
  // The default payload advertises no deletable turn: the button exists in the
  // host (adoption is cheap and idempotent) but the row never offers it.
  const { env, render } = mountOverlay()
  const row = env.addRow({ key: 'k1', turn: 1, actions: true })
  render(env.snapshotFor(row))
  await env.settle()
  assert.equal(row.querySelectorAll('.dshdt-action').length, 1)
  assert.equal(row.hasAttribute('data-dshdt-turn'), false)
})

test('a context row never anchors a turn delete, even when its seq is listed', async () => {
  const { env, render } = mountOverlay({ payload: TURN_PAYLOAD })
  const row = env.addRow({ key: 'k1', turn: 1, actions: true })
  const snapshot = { nodes: new Map([['k1', { kind: 'context', data: { seq: 3 }, anchorSeq: 3 }]]) }
  render(snapshot)
  await env.settle()
  render(snapshot)
  assert.equal(row.querySelectorAll('.dshdt-action').length, 1, 'the context row still offers its own delete')
  assert.equal(row.getAttribute('data-dshdt-turn'), null)
})

test('a hidden row offers neither action', async () => {
  const payload = { ...TURN_PAYLOAD, hidden: [{ seq: 3, mode: 'turn', replacement: 9 }] }
  const { env, render } = mountOverlay({ payload })
  const row = env.addRow({ key: 'k1', turn: 1, actions: true })
  const snapshot = env.snapshotFor(row)
  render(snapshot)
  await env.settle()
  render(snapshot)
  assert.equal(row.querySelectorAll('.dshdt-action-host').length, 0, 'the whole host leaves a hidden row')
  assert.equal(row.hasAttribute('data-dshdt-turn'), false)
})

test('a re-apply round leaves exactly one turn-delete button', async () => {
  const document = new StubDocument()
  const first = mountOverlay({ document, payload: TURN_PAYLOAD })
  const row = first.env.addRow({ key: 'k1', turn: 1, actions: true })
  first.render(first.env.snapshotFor(row))
  await first.env.settle()
  assert.equal(row.querySelectorAll('.dshdt-turn').length, 1)
  first.env.dispose()
  // A dispose sweeps the whole injected host - both buttons leave together.
  assert.equal(row.querySelectorAll('.dshdt-action-host').length, 0)
  assert.equal(row.querySelectorAll('.dshdt-turn').length, 0)

  const second = mountOverlay({ document, payload: TURN_PAYLOAD })
  second.render(second.env.snapshotFor(row))
  await second.env.settle()
  assert.equal(row.querySelectorAll('.dshdt-action-host').length, 1, 'one host came back')
  assert.equal(row.querySelectorAll('.dshdt-action').length, 1)
  assert.equal(row.querySelectorAll('.dshdt-turn').length, 1, 'no ghost turn-delete button')
})

test('a second live instance adopts the turn-delete button inside the existing host', async () => {
  const document = new StubDocument()
  const first = mountOverlay({ document, payload: TURN_PAYLOAD })
  const row = first.env.addRow({ key: 'k1', turn: 1, actions: true })
  first.render(first.env.snapshotFor(row))
  await first.env.settle()
  const host = row.querySelectorAll('.dshdt-action-host')[0]
  const turnButton = row.querySelectorAll('.dshdt-turn')[0]

  const second = mountOverlay({ document, payload: TURN_PAYLOAD })
  const snapshot = second.env.snapshotFor(row)
  second.render(snapshot)
  await second.env.settle()
  second.render(snapshot)

  assert.equal(row.querySelectorAll('.dshdt-action-host').length, 1, 'no ghost host is stacked')
  assert.equal(row.querySelectorAll('.dshdt-action-host')[0], host, 'the existing host node is adopted')
  assert.equal(row.querySelectorAll('.dshdt-turn').length, 1)
  assert.equal(row.querySelectorAll('.dshdt-turn')[0], turnButton, 'the existing turn-delete button is adopted')
  click(turnButton)
  assert.equal(second.controller.getSnapshot().dialog.mode, 'turn', 'the adopted button is rewired to this instance')
})

// --- a turn-level disclosure row follows its turn ---------------------------
//
// The failure card ("处理失败"), the process disclosure and the retry notice are
// drawn from the TURN, not from a surface node: shadowing the nodes a delete
// aimed at leaves them behind, so a deleted failed turn kept an orphaned card.

function disclosureSnapshot() {
  return {
    nodes: new Map([
      ['p9', { kind: 'user', data: { seq: 786 }, anchorSeq: 786 }],
      ['e9', { kind: 'turn-error', data: { turn: 9 }, anchorSeq: 806 }],
    ]),
  }
}

test('a failure card is hidden once its turn has no visible content left', async () => {
  const payload = { ok: true, hidden: [{ seq: 786, mode: 'turn', replacement: 809 }], surface: [809], replyTurns: [], edits: [], markerTurns: [], lastSeq: 809 }
  const { env, render } = mountOverlay({ payload })
  const prompt = env.addRow({ key: 'p9', turn: 9 })
  const card = env.addRow({ key: 'e9', turn: 9 })

  render(disclosureSnapshot())
  await env.settle()
  render(disclosureSnapshot())

  assert.equal(prompt.dataset.dshdtHidden, '1', 'the deleted prompt is hidden')
  assert.equal(card.dataset.dshdtHidden, '1', 'the orphaned failure card leaves with its turn')
})

test('a failure card stays while its turn still has a visible content row', async () => {
  const { env, render } = mountOverlay()
  const prompt = env.addRow({ key: 'p9', turn: 9 })
  const card = env.addRow({ key: 'e9', turn: 9 })

  render(disclosureSnapshot())
  await env.settle()
  render(disclosureSnapshot())

  assert.equal(prompt.hasAttribute('data-dshdt-hidden'), false)
  assert.equal(card.hasAttribute('data-dshdt-hidden'), false, 'a live turn keeps its failure card')
})

// --- the plugin page: "ask before deleting" (slot plugins.bundle.config) -------

function rowConfigEntry(env) {
  for (const entry of env.components.values()) {
    if (entry.spec.name === 'plugins.bundle.config') return entry
  }
  return undefined
}

function deleteCallCount(env) {
  return env.state.fetchCalls.filter((call) => call.url.indexOf('/dsh-delete-turn/delete') !== -1).length
}

test('the plugin page registers a row.config entry under the bundle#row key', () => {
  const env = mount()
  const entry = rowConfigEntry(env)
  assert.ok(entry, 'the settings page must register a plugins.bundle.config entry')
  assert.equal(entry.spec.key, 'dsh-delete-turn', 'the key is <bundle>#<row id>')
})

test('the row.config summary reports the current ask state', () => {
  const env = mount()
  const entry = rowConfigEntry(env)
  const dict = env.locales.get('dsh-delete-turn')
  const t = (key) => (dict && dict.zh[key]) || key
  assert.equal(entry.Component({ view: 'summary', t }), '删除前询问')
})

test('with asking on (the default) a click only opens the dialog', async () => {
  const { env, controller, render } = mountOverlay()
  const row = env.addRow({ key: 'k1', turn: 1, actions: true })
  const snapshot = env.snapshotFor(row)
  render(snapshot)
  await env.settle()
  render(snapshot)

  const before = deleteCallCount(env)
  click(row.querySelectorAll('.dshdt-action')[0])
  await env.settle()

  assert.deepEqual(controller.getSnapshot().dialog, { mode: 'message', seq: 3, label: 'message' })
  assert.equal(deleteCallCount(env), before, 'nothing is deleted until the dialog is confirmed')
})

test('unticking the checkbox deletes straight away without a dialog', async () => {
  const { env, controller, render } = mountOverlay()
  const row = env.addRow({ key: 'k1', turn: 1, actions: true })
  const snapshot = env.snapshotFor(row)
  render(snapshot)
  await env.settle()
  render(snapshot)

  // Open the plugin page and untick "ask before deleting".
  const entry = rowConfigEntry(env)
  const dict = env.locales.get('dsh-delete-turn')
  const t = (key) => (dict && dict.zh[key]) || key
  const tree = entry.Component({ view: 'page', t })
  tree.props.children[0].props.onChange(false)

  const before = deleteCallCount(env)
  click(row.querySelectorAll('.dshdt-action')[0])
  await env.settle()
  await env.settle()

  assert.equal(controller.getSnapshot().dialog, null, 'no dialog is opened while asking is off')
  assert.equal(deleteCallCount(env), before + 1, 'the delete is issued straight away')
})

// --- the running-turn warning ------------------------------------------------

test('the state payload carries a running turn into the view', async () => {
  const running = mountOverlay({ payload: { ...DEFAULT_PAYLOAD, busy: true } })
  running.render(running.env.snapshotFor(running.env.addRow({ key: 'k1', turn: 1 })))
  await running.env.settle()
  assert.equal(running.controller.getSnapshot().busy, true, 'the dialog can say a delete will stop the generation')

  const idle = mountOverlay()
  idle.render(idle.env.snapshotFor(idle.env.addRow({ key: 'k1', turn: 1 })))
  await idle.env.settle()
  assert.equal(idle.controller.getSnapshot().busy, false)
})

// --- the forced confirmation for foreign content -----------------------------

test('a window that would swallow foreign content asks again, then forces', async () => {
  const { env, controller, render } = mountOverlay({
    deleteResponses: [
      { status: 409, body: { ok: false, code: 'range-not-clean', details: { foreign: 2 } } },
      { status: 200, body: DEFAULT_PAYLOAD },
    ],
  })
  const row = env.addRow({ key: 'k1', turn: 1, actions: true })
  const snapshot = env.snapshotFor(row)
  render(snapshot)
  await env.settle()
  render(snapshot)

  click(row.querySelectorAll('.dshdt-action')[0])
  assert.deepEqual(controller.getSnapshot().dialog, { mode: 'message', seq: 3, label: 'message' })

  // First confirm: the host reports the window would also remove 2 unrelated
  // nodes. That is a question, not a dead end: the dialog stays open.
  await controller.confirm()
  assert.equal(controller.getSnapshot().failure, 'range-not-clean')
  assert.equal(controller.getSnapshot().foreignCount, 2)
  assert.notEqual(controller.getSnapshot().dialog, null)

  // Second confirm carries `force`, and the delete lands.
  await controller.confirm({ force: true })
  assert.equal(controller.getSnapshot().dialog, null)
  assert.equal(controller.getSnapshot().failure, null)

  const deletes = env.state.fetchCalls.filter((call) => String(call.url).indexOf('/dsh-delete-turn/delete') !== -1)
  assert.equal(deletes.length, 2)
  assert.equal(JSON.parse(deletes[0].init.body).force, undefined, 'the first attempt never forces')
  assert.equal(JSON.parse(deletes[1].init.body).force, true, 'the retry forces')
})

// The settings card is exported so a composing bundle (dsh-as-aistudio) can
// render THE SAME component on its own page instead of re-implementing it.
// --- multi-select ------------------------------------------------------------

test('the toggles appear only while the mode is on, and each mark is a toggle', async () => {
  const { env, render, controller } = mountOverlay({ payload: TURN_PAYLOAD })
  const row = env.addRow({ key: 'k1', turn: 1, actions: true })
  const snapshot = env.snapshotFor(row)
  render(snapshot)
  await env.settle()
  render(snapshot)

  // Idle row: the host carries the toggle node but the row does not advertise
  // it, which is what the stylesheet keys on - so nothing extra is drawn.
  assert.equal(row.getAttribute('data-dshdt-select'), null, 'an idle row shows no toggle')
  assert.equal(row.querySelectorAll('.dshdt-action').length, 1, 'the trash action is untouched')

  controller.setSelecting(true)
  render(snapshot)
  await env.settle()

  assert.equal(row.getAttribute('data-dshdt-select'), '1', 'the mode makes the toggle visible')
  const check = row.querySelectorAll('.dshdt-check')
  assert.equal(check.length, 1, 'one toggle rides in the row host')
  assert.equal(check[0].parentElement, row, 'the toggle is pinned to the row itself, not to the hover strip')
  assert.equal(check[0].getAttribute('aria-label'), '多选删除')

  click(check[0])
  assert.equal(controller.getSnapshot().selected.size, 1, 'a click marks the row')

  render(snapshot)
  await env.settle()
  assert.equal(row.classList.contains('dshdt-select-on'), true, 'the row switches to select styling')
  assert.equal(row.classList.contains('dshdt-checked'), true, 'and shows its mark')
  assert.equal(check[0].getAttribute('aria-pressed'), 'true')
  assert.equal(check[0].getAttribute('aria-label'), '已选中，再点一次取消')

  click(check[0])
  assert.equal(controller.getSnapshot().selected.size, 0, 'a second click clears the mark')
  assert.equal(controller.getSnapshot().selecting, true, 'and leaves the mode open')

  controller.setSelecting(false)
  assert.equal(controller.getSnapshot().selecting, false)
  assert.equal(controller.getSnapshot().selected.size, 0, 'leaving the mode drops every mark')

  render(snapshot)
  await env.settle()
  assert.equal(check[0].parentElement.classList.contains('dshdt-action-host'), true, 'the toggle returns to the host')
  assert.equal(row.getAttribute('data-dshdt-select'), null, 'and the row advertises nothing again')
})

test('the Session header carries the door into multi-select', () => {
  const { env, controller } = mountHeader()
  const idle = mountHeaderTree(env, controller)

  assert.equal(idle.type, 'button')
  assert.equal(idle.props['aria-pressed'], 'false')
  assert.equal(idle.props['aria-label'], '多选删除')

  idle.props.onClick({ preventDefault() {}, stopPropagation() {} })
  assert.equal(controller.getSnapshot().selecting, true, 'the header entry turns the mode on')

  const active = mountHeaderTree(env, controller)
  assert.equal(active.props['aria-pressed'], 'true')
  assert.equal(active.props['aria-label'], '取消', 'and offers the way out again')
  assert.match(active.props.className, /dshdt-header-select-on/)

  active.props.onClick({ preventDefault() {}, stopPropagation() {} })
  assert.equal(controller.getSnapshot().selecting, false, 'a second click leaves the mode')
})

test('the batch entry sends every marked row in one request', async () => {
  const { env, render, controller } = mountOverlay({
    payload: { ...TURN_PAYLOAD, surface: [3, 7] },
    deleteResponses: [
      {
        status: 200,
        body: {
          ok: true,
          replacementSeq: 30,
          replacements: [29, 30],
          hidden: [{ seq: 3, mode: 'batch' }, { seq: 7, mode: 'batch' }],
          lastSeq: 30,
        },
      },
    ],
  })
  const first = env.addRow({ key: 'k1', turn: 1, actions: true })
  const second = env.addRow({ key: 'k2', turn: 2, actions: true })
  const snapshot = env.snapshotFor([first, second], { k1: 3, k2: 7 })
  render(snapshot)
  await env.settle()
  render(snapshot)

  click(first.querySelectorAll('.dshdt-check')[0])
  click(second.querySelectorAll('.dshdt-check')[0])
  assert.equal(controller.getSnapshot().selected.size, 2, 'both rows are marked')

  const before = deleteCallCount(env)
  controller.requestBatch()
  assert.deepEqual(controller.getSnapshot().dialog, { mode: 'batch', count: 2 }, 'the dialog reports how many rows it holds')
  assert.equal(deleteCallCount(env), before, 'asking first means nothing is deleted yet')

  await controller.confirm()
  const calls = env.state.fetchCalls.filter((call) => String(call.url).indexOf('/dsh-delete-turn/delete') !== -1)
  assert.equal(calls.length, 1, 'one request carries the whole batch')
  assert.deepEqual(JSON.parse(calls[0].init.body).targets, [{ mode: 'message', seq: 3 }, { mode: 'message', seq: 7 }])

  const after = controller.getSnapshot()
  assert.equal(after.dialog, null)
  assert.equal(after.selecting, false, 'a landed batch leaves the mode')
  assert.equal(after.selected.size, 0)
  assert.equal(after.hidden.has(3), true, 'the landed window is remembered as hidden')
  assert.equal(after.hidden.has(7), true)
})

test('an answer row with no scope of its own still earns the badge, aimed at the reply', async () => {
  const { env, render, controller } = mountOverlay({
    payload: { ...TURN_PAYLOAD, surface: [9], replyTurns: [4] },
    deleteResponses: [
      {
        status: 200,
        body: { ok: true, replacementSeq: 20, hidden: [{ seq: 9, mode: 'reply' }], lastSeq: 20 },
      },
    ],
  })
  const row = env.addRow({ key: 'a1', turn: 4 })
  const snapshot = env.snapshotFor([row], { a1: 9 }, {
    a1: { kind: 'assistant-step', data: { finalNode: { messageId: 'm1', seq: 9 } } },
  })
  render(snapshot)
  await env.settle()
  render(snapshot)

  // An answer never offers the single-row trash: that scope is the reply's,
  // already drawn in the reply action strip, so a second icon would duplicate
  // it. Only the badge rides here.
  const host = row.querySelectorAll('.dshdt-action-host')[0]
  assert.equal(host.getAttribute('data-dshdt-badge-only'), '1', 'the host exists only for the badge')
  assert.equal(row.querySelectorAll('.dshdt-action')[0].onclick, null, 'its trash stays inert, so no second delete entry appears')

  controller.setSelecting(true)
  render(snapshot)
  await env.settle()
  const check = row.querySelectorAll('.dshdt-check')
  assert.equal(check.length, 1, 'the mode gives the answer a toggle')
  assert.equal(check[0].parentElement, row, 'the badge is pinned to the row')
  assert.equal(check[0].getAttribute('aria-label'), '多选删除')

  click(check[0])
  assert.deepEqual([...controller.getSnapshot().selected.keys()], ['reply:t4'], 'ticking an answer marks its reply, not a seq')

  controller.requestBatch()
  assert.deepEqual(controller.getSnapshot().dialog, { mode: 'batch', count: 1 })
  await controller.confirm()
  const calls = env.state.fetchCalls.filter((call) => String(call.url).indexOf('/dsh-delete-turn/delete') !== -1)
  assert.equal(calls.length, 1, 'one request carries the answer')
  assert.deepEqual(JSON.parse(calls[0].init.body).targets, [{ mode: 'reply', turn: 4 }], 'the batch speaks reply, so the prompt survives')
  assert.equal(controller.getSnapshot().selected.size, 0, 'a landed batch clears the marks')
})

test('a refused batch keeps the marks so the selection is not lost', async () => {
  const { env, render, controller } = mountOverlay({
    payload: { ...TURN_PAYLOAD, surface: [3, 7] },
    deleteResponses: [{ status: 409, body: { ok: false, code: 'range-not-clean', details: { foreign: 2 } } }],
  })
  const first = env.addRow({ key: 'k1', turn: 1, actions: true })
  const second = env.addRow({ key: 'k2', turn: 2, actions: true })
  const snapshot = env.snapshotFor([first, second], { k1: 3, k2: 7 })
  render(snapshot)
  await env.settle()
  render(snapshot)

  click(first.querySelectorAll('.dshdt-check')[0])
  click(second.querySelectorAll('.dshdt-check')[0])
  controller.requestBatch()
  await controller.confirm()

  const after = controller.getSnapshot()
  assert.equal(after.failure, 'range-not-clean', 'the refusal is reported so the dialog can offer the forced retry')
  assert.equal(after.foreignCount, 2)
  assert.deepEqual(after.dialog, { mode: 'batch', count: 2 }, 'the dialog stays open on the same batch')
  assert.equal(after.selected.size, 2, 'a refusal never costs the user their selection')
})

test('exports the settings card for a composing bundle', () => {
  const env = createEnv()
  assert.equal(typeof env.module.ConfigCard, 'function')
  assert.equal(env.module.ConfigCard.name, 'AskBeforeDeleteOption')
  const summary = env.module.ConfigCard({ view: 'summary', t: (key) => key })
  assert.equal(typeof summary, 'string', 'summary renders an inline one-liner')
})

test('a row missing from the snapshot still gets the delete entry when its key names a known id', async () => {
  const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
  const payload = { ok: true, hidden: [], surface: [7], ids: { [id]: 7 }, replyTurns: [], edits: [], markerTurns: [], lastSeq: 7 }
  const { env, render } = mountOverlay({ payload })
  const row = env.addRow({ key: `["user","${id}"]` })
  // The snapshot deliberately has no node for this row: the host draws it, the
  // snapshot has not caught up. The official copy still appears, so must ours.
  const snapshot = { nodes: new Map() }

  render(snapshot)
  await env.settle()
  render(snapshot)

  assert.equal(row.querySelectorAll('.dshdt-action').length, 1, 'the row action is injected')
})


// --- the pass scheduler: cost must not follow the output rate -----------------
//
// A streaming reply publishes a new ChatSnapshot object every few frames. The
// pass used to run synchronously from the effect that received it, so a faster
// answer cost more: two document-wide queries and one forced layout per row, per
// publish. The pass is coalesced to one per frame and gated on the inputs it
// reads, so a publish that only changes text is a no-op.

/** Count the array queries a pass performs, without counting the gate's own. */
function countPasses(document) {
  const counter = { count: 0 }
  const original = document.querySelectorAll.bind(document)
  document.querySelectorAll = (selector) => {
    if (selector === '[data-chat-flow-key]') counter.count += 1
    return original(selector)
  }
  return counter
}

test('a streaming publish that only changes text runs no pass', async () => {
  const { env, render } = mountOverlay()
  const row = env.addRow({ key: 'k1', turn: 1 })
  render(env.snapshotFor(row))
  await env.settle()
  render(env.snapshotFor(row))
  const passes = countPasses(env.document)

  // Every frame of a streaming reply hands over a fresh snapshot object with the
  // same rows and the same node scopes: that is pure text, and it must cost
  // nothing on the DOM.
  for (let frame = 0; frame < 30; frame += 1) render(env.snapshotFor(row))

  assert.equal(passes.count, 0, 'a new snapshot object carrying the same nodes runs no pass')
  assert.equal(row.querySelectorAll('.dshdt-action').length, 1, 'the injected host is still exactly one')
})

test('a text-only mutation batch does not wake a pass', async () => {
  const { env, render } = mountOverlay()
  const row = env.addRow({ key: 'k1', turn: 1 })
  render(env.snapshotFor(row))
  await env.settle()
  render(env.snapshotFor(row))
  const passes = countPasses(env.document)

  // Streamed markdown rewriting a text node. A text node cannot carry a flow
  // key, open an editor or publish an action strip, so it is not news.
  env.deliver([{ type: 'childList', addedNodes: [{ nodeType: 3, data: 'tok' }], removedNodes: [] }])
  env.flushFrames()

  assert.equal(passes.count, 0, 'text churn never costs a pass')
})

test('a frame callback delivered before requestAnimationFrame returns does not wedge the scheduler', async () => {
  // A stub, a polyfill or a reduced-motion path can run the callback before
  // `requestAnimationFrame` returns. Watching the returned HANDLE as "a pass is
  // already queued" then left it `undefined` (the callback had cleared it to
  // null first), and the `!== null` guard refused every later pass for the rest
  // of the session - the overlay would stop tracking the transcript entirely.
  //
  // The assertion therefore has to move the node signature each round: an
  // unchanged signature is CORRECTLY gated out (0 passes), so counting those
  // would prove nothing. A scope change is what must still reach applyDom.
  const { env, render } = mountOverlay({ syncFrames: true })
  const row = env.addRow({ key: 'k1', turn: 1 })
  const passes = countPasses(env.document)

  for (let round = 3; round <= 5; round += 1) {
    // A fresh seq per round: the gate must see a changed signature and pass.
    const snapshot = env.snapshotFor(row, { k1: round })
    render(snapshot)
    env.flushFrames()
  }
  assert.equal(passes.count, 3, 'every round still reaches applyDom: ' + passes.count)
})

test('a backstop pass over an idle transcript writes nothing at all', async () => {
  // The 2 s backstop re-runs a pass even when nothing changed. Every write in
  // `injectRowAction` used to be unconditional, so a pass over an idle
  // transcript still emitted one attribute mutation per row per field: the
  // plugin's own background load, scaling with transcript length. Reported
  // symptom: an idle session pinned a core on desktop and heated phones.
  //
  // The contract this pins is blunt: a pass that has nothing to change must
  // produce ZERO attribute writes, not "fewer".
  // A payload that names every row's turn as deletable: without `turnSeqs`
  // the turn-action branch never runs, and a test built on it would silently
  // skip the `dshdt-turn` write (which is exactly what the first version of
  // this test did).
  const seqs = {}
  const turnSeqs = []
  for (let turn = 1; turn <= 12; turn += 1) { seqs['k' + turn] = 100 + turn; turnSeqs.push(100 + turn) }
  const { env, render } = mountOverlay({
    payload: { ok: true, hidden: [], surface: turnSeqs, turnSeqs, replyTurns: [], edits: [], markerTurns: [], lastSeq: 100 + 12 },
  })
  const rows = []
  for (let turn = 1; turn <= 12; turn += 1) rows.push(env.addRow({ key: 'k' + turn, turn, actions: true }))
  render(env.snapshotFor(rows, seqs))
  env.flushFrames()
  // The controller's /state load is async; without letting it settle the view's
  // `turnSeqs` is still empty and the turn-action branch never runs.
  await env.settle()
  render(env.snapshotFor(rows, seqs))
  env.flushFrames()
  assert.ok(env.writeCounter().attributes > 0, 'the first pass does write (it creates the hosts)')
  // The fixture has to actually reach the turn-action branch, or this test
  // silently proves nothing about `dshdt-turn`.
  assert.equal(rows[0].attrs.get('data-dshdt-turn'), '1', 'the fixture exercises the turn-action branch')

  // The backstop path: a FORCED pass, which is what the 15 s tick schedules.
  // `render()` alone would not reach applyDom here - the gate sees an unchanged
  // signature and returns, so a test built on it would prove nothing.
  //
  // The observer treats an empty batch as "run a pass regardless", which is the
  // same entry point the tick uses.
  env.writeCounter().reset()
  env.deliver([])
  env.flushFrames()
  assert.ok(env.writeCounter().attributes === 0, 'a forced pass over an idle transcript must not touch the DOM at all (wrote ' + env.writeCounter().attributes + ')')
})

test('clear() cancels the frame it queued instead of abandoning it', async () => {
  // `clear()` runs when the overlay unmounts (a session switch, a closed
  // transcript). A frame queued a moment earlier is still in the platform's
  // queue at that point. Dropping the refs makes `run()` return immediately -
  // but the queue keeps a callback whose `pending` flag was reset under it, so
  // the next session schedules a SECOND frame while the first is still queued.
  // Two callbacks, one handle: whichever fires first clears the handle, and the
  // other can never be cancelled.
  const { env, render } = mountOverlay({ holdFrames: true })
  const row = env.addRow({ key: 'k1', turn: 1 })
  render(env.snapshotFor(row))
  assert.equal(env.frames(), 1, 'a pass is in flight')
  assert.equal(env.cancelledFrames().length, 0, 'nothing was cancelled while mounted')

  // Unmount while a pass is queued.
  for (const cleanup of env.state.cleanups.splice(0)) cleanup()
  assert.equal(env.cancelledFrames().length, 1, 'the queued frame was cancelled through its own canceller')
  assert.equal(env.frames(), 0, 'and the queue no longer holds it')

  // Nothing runs after the unmount.
  env.flushFrames()
  const passes = countPasses(env.document)
  assert.equal(passes.count, 0, 'a cleared scheduler draws nothing')
})

test('a scheduler cleared with a timer handle cancels a timer, not a frame', async () => {
  // In an environment without requestAnimationFrame the scheduler falls back to
  // setTimeout. Handing that id to cancelAnimationFrame is a silent no-op, so
  // the canceller has to follow the handle that was actually used.
  const { env, render } = mountOverlay({ frameless: true, holdFrames: true })
  const row = env.addRow({ key: 'k1', turn: 1 })
  render(env.snapshotFor(row))
  for (const cleanup of env.state.cleanups.splice(0)) cleanup()
  // The unmount cancels the scheduler's fallback timer through `clearTimeout`.
  // (The safety tick is cancelled the same way, so the count is >= 1 rather than
  // exactly 1: what matters is which CANCELLER was used, not how many timers
  // there were.)
  assert.ok(env.clearedTimers().length >= 1, 'the timer was cancelled through clearTimeout')
  assert.equal(env.cancelledFrames().length, 0, 'and no frame canceller was involved')
})

test('a burst of host changes collapses into one pass per frame', async () => {
  const { env, render } = mountOverlay()
  const row = env.addRow({ key: 'k1', turn: 1 })
  render(env.snapshotFor(row))
  await env.settle()
  render(env.snapshotFor(row))
  const passes = countPasses(env.document)
  const added = env.document.createElement('div')

  for (let index = 0; index < 10; index += 1) {
    env.deliver([{ type: 'childList', addedNodes: [added], removedNodes: [] }])
  }
  assert.equal(passes.count, 0, 'nothing runs synchronously')
  env.flushFrames()

  assert.equal(passes.count, 1, 'ten records in one frame are one pass')
})

test('a controller publish still runs a pass', async () => {
  const { env, render, controller } = mountOverlay()
  const row = env.addRow({ key: 'k1', turn: 1 })
  render(env.snapshotFor(row))
  await env.settle()
  render(env.snapshotFor(row))
  const passes = countPasses(env.document)

  controller.setSelecting(true)
  render(env.snapshotFor(row))
  env.flushFrames()

  assert.equal(passes.count, 1, 'a view the pass reads (the selection mode) is not gated')
})

test('a node whose scope changed still runs a pass', async () => {
  const { env, render } = mountOverlay()
  const row = env.addRow({ key: 'k1', turn: 1 })
  render(env.snapshotFor(row))
  await env.settle()
  render(env.snapshotFor(row))
  const passes = countPasses(env.document)

  // Same key and seq, different kind: this is what a step finishing looks like
  // (its final node gains a message id), and the gates on that row must follow.
  render({ nodes: new Map([['k1', { kind: 'assistant-step', data: { seq: 3 }, anchorSeq: 3 }]]) })
  env.flushFrames()

  assert.equal(passes.count, 1, 'a changed node scope is not gated')
})

test('a gated-out frame still asks the ledger to refresh', async () => {
  const { env, render, controller } = mountOverlay()
  const row = env.addRow({ key: 'k1', turn: 1 })
  // seq 9 is past the snapshot's lastSeq (3): the pass would ask for a refresh.
  render(env.snapshotFor(row, { k1: 9 }))
  await env.settle()
  render(env.snapshotFor(row, { k1: 9 }))
  const passes = countPasses(env.document)
  let refreshes = 0
  const original = controller.requestRefresh.bind(controller)
  controller.requestRefresh = () => {
    refreshes += 1
    return original()
  }

  render(env.snapshotFor(row, { k1: 9 }))
  env.flushFrames()

  assert.equal(passes.count, 0, 'the pass itself was gated out')
  assert.equal(refreshes, 1, 'but the ledger refresh still runs, outside the gate')
})

test('the safety tick runs a pass even when the gate sees no change', async () => {
  const { env, render } = mountOverlay()
  const row = env.addRow({ key: 'k1', turn: 1 })
  render(env.snapshotFor(row))
  await env.settle()
  render(env.snapshotFor(row))
  const passes = countPasses(env.document)

  // Nothing changed that the gate can see: no publish, no mutation, no node
  // scope. The 2 s backstop is what still re-checks layout the observer cannot
  // attribute (a CSS-collapsed rail mark, a host swept by a racing reload).
  env.fireTimers()
  env.flushFrames()

  assert.equal(passes.count, 1, 'the backstop pass is not gated')
})

test('a batch that also names a host node still wakes a pass', async () => {
  const { env, render } = mountOverlay()
  const row = env.addRow({ key: 'k1', turn: 1 })
  render(env.snapshotFor(row))
  await env.settle()
  render(env.snapshotFor(row))
  const passes = countPasses(env.document)

  const own = env.document.createElement('span')
  own.className = 'dshdt-action-host'
  own.setAttribute('data-dshdt-action-host', '1')
  const host = env.document.createElement('div')
  env.deliver([{ type: 'childList', addedNodes: [own, host], removedNodes: [] }])
  env.flushFrames()

  assert.equal(passes.count, 1, 'one foreign element in the batch is enough')
})

test('a batch naming only our own node and text is not news', async () => {
  const { env, render } = mountOverlay()
  const row = env.addRow({ key: 'k1', turn: 1 })
  render(env.snapshotFor(row))
  await env.settle()
  render(env.snapshotFor(row))
  const passes = countPasses(env.document)

  const own = env.document.createElement('span')
  own.className = 'dshdt-action-host'
  const text = { nodeType: 3, data: 'tok' }
  env.deliver([{ type: 'childList', addedNodes: [own, text], removedNodes: [] }])
  env.flushFrames()

  assert.equal(passes.count, 0, 'our own host plus text is still not news')
})

// ─── issue #10：宿主 0.3.0-rc.1 换了过程组的 DOM 契约 ───────────────────────

test('被删的那一轮里，过程行（思考）跟着一起隐藏', async () => {
    // 0.3.0-rc.1 里「思考、工具调用」这些 process 部分的行，data-chat-flow-key 是
    // JSON.stringify([nodeKey, groupPart])，只有 data-chat-node-key 才是节点 key。
    // 只查 flow-key 时这些行查不到快照节点，删除之后既不隐藏也没按钮 —— 留在屏幕上。
    // 这条断言的是「必须被隐藏」，不是「有按钮或没崩」：后者随便走一条兜底路径就会过。
    const seq = 205
    const { env, render, controller } = mountOverlay({
      payload: { ok: true, hidden: [{ seq, mode: 'message' }], surface: [seq], turnSeqs: [], replyTurns: [], edits: [], markerTurns: [], lastSeq: seq },
    })
    const row = env.addRow({
      key: JSON.stringify(['k5', 'process']),
      nodeKey: 'k5',
      turn: 1,
      flowKind: 'assistant-step',
    })
    const snapshot = env.snapshotFor([row], { k5: seq }, { k5: { kind: 'assistant-step', data: { seq, finalNode: { seq } } } })
    render(snapshot)
    env.flushFrames()
    // `/state` 是异步的，而且测试里的 Component 只渲染一次、不会因为 store 变化
    // 自动重渲染 —— 所以 settle 之后要再喂一遍（真实 React 会自己重渲染）。
    await env.settle()
    render(snapshot)
    env.deliver([])
    env.flushFrames()
    assert.equal(row.dataset.dshdtHidden, '1', 'the process row of a deleted turn must be hidden')
})

test('旧版复合 key 仍然认得（["process", member, part]）', async () => {
    // 0.2.x 的过程组用 `["process", memberKey, part]`，锚点在第 2 项。
    // 0.3.0 起换成了 `[nodeKey, part]`。两种都要能解析，否则升级前后的会话
    // 里总有一边的思考行删不掉。
    const seq = 306
    const { env, render, controller } = mountOverlay({
      payload: { ok: true, hidden: [{ seq, mode: 'message' }], surface: [seq], turnSeqs: [], replyTurns: [], edits: [], markerTurns: [], lastSeq: seq },
    })
    const wrapper = env.addRow({ key: JSON.stringify(['process', 'k6', 'think']), turn: 1, flowKind: 'assistant-step' })
    const member = env.addRow({ key: 'k6', turn: 1 })
    const snapshot = env.snapshotFor([wrapper, member], { k6: seq }, { k6: { kind: 'assistant-step', data: { seq, finalNode: { seq } } } })
    render(snapshot)
    env.flushFrames()
    await env.settle()
    render(snapshot)
    env.deliver([])
    env.flushFrames()
    assert.equal(wrapper.dataset.dshdtHidden, '1', 'the old-shape wrapper follows its hidden member')
})

test('过程组外壳在一轮没有内容行时被隐藏', async () => {
    // 外壳（data-chat-group-key / data-step-process）自己不节点。删掉一轮的回复之后，
    // 壳里包着的过程行都没了，壳还在屏幕上就是一条孤零零的「思考过程」横条。
    const { env, render } = mountOverlay()
    const seat = env.addRow({ key: 'group:g1', groupKey: 'g1', stepProcess: true, turn: 7 })
    const other = env.addRow({ key: 'k2', turn: 2, actions: true })
    render(env.snapshotFor([seat, other], { k2: 20 }, { k2: { kind: 'user', data: { seq: 20 } } }))
    // 签名没变时 gate 会直接返回，所以再给一次「空批次」强制跑一趟 pass
    // （那正是 15 秒兜底 tick 的入口）。
    env.deliver([])
    env.flushFrames()
    assert.equal(seat.dataset.dshdtHidden, '1', 'a seat whose turn has no content row must collapse')
})

test('过程组外壳在有内容行的那一轮保持可见', async () => {
    const { env, render } = mountOverlay()
    const seat = env.addRow({ key: 'group:g2', groupKey: 'g2', stepProcess: true, turn: 3 })
    const content = env.addRow({ key: 'k3', turn: 3 })
    render(env.snapshotFor([seat, content], { k3: 30 }, { k3: { kind: 'user', data: { seq: 30 } } }))
    env.deliver([])
    env.flushFrames()
    assert.equal(seat.dataset.dshdtHidden, undefined, 'the seat stays while its turn still has a content row')
})

// --- 0.3.0+：用户消息的删除入口走官方的 conversation.chat.user-actions 槽 -----

/** 把槽组件渲染成树（测试里的 jsx 返回 { type, props } 普通对象）。 */
function renderUserActionSlot(env, controller, messageId) {
    const entry = env.components.get('conversation.chat.user-actions#delete-turn')
    assert.ok(entry, 'the user-actions slot must register under its own id')
    const dict = env.locales.get('dsh-delete-turn')
    const t = (key) => (dict && dict.zh[key]) || key
    return entry.Component({
        messageId,
        useDeletion: (selector) => selector(controller.getSnapshot()),
        controller,
        t,
    })
}

const USER_ACTION_PAYLOAD = {
    ...DEFAULT_PAYLOAD,
    surface: [205],
    turnSeqs: [205],
    ids: { 'msg-205': 205 },
    replyTurns: [],
    edits: [],
    markerTurns: [],
    lastSeq: 205,
}

test('user-actions 槽：在表面上的用户消息渲染「删除消息」「删除这一轮」两个按钮', async () => {
    const { env, render, controller } = mountOverlay({ payload: USER_ACTION_PAYLOAD })
    const row = env.addRow({ key: 'k1', turn: 1 })
    const snapshot = env.snapshotFor([row], { k1: 205 }, { k1: { kind: 'user', data: { seq: 205, messageId: 'msg-205' } } })
    render(snapshot)
    await env.settle()

    const tree = renderUserActionSlot(env, controller, 'msg-205')
    assert.ok(tree, 'a message on the surface offers its actions')
    const [messageButton, turnButton] = tree.props.children
    assert.equal(messageButton.props['aria-label'], '删除这条消息')
    assert.equal(turnButton.props['aria-label'], '删除这一轮')
})

test('user-actions 槽：两个按钮分别以 messageId 为目标（服务端按 messageId 解析）', async () => {
    const { env, render, controller } = mountOverlay({ payload: USER_ACTION_PAYLOAD })
    const row = env.addRow({ key: 'k1', turn: 1 })
    const snapshot = env.snapshotFor([row], { k1: 205 }, { k1: { kind: 'user', data: { seq: 205, messageId: 'msg-205' } } })
    render(snapshot)
    await env.settle()

    const [messageButton, turnButton] = renderUserActionSlot(env, controller, 'msg-205').props.children
    messageButton.props.onClick()
    assert.deepEqual(controller.getSnapshot().dialog, { mode: 'message', messageId: 'msg-205' })
    controller.close()
    turnButton.props.onClick()
    assert.deepEqual(controller.getSnapshot().dialog, { mode: 'turn', messageId: 'msg-205' })
})

test('user-actions 槽：消息不在表面上（压缩掉了）就不渲染', async () => {
    // view.ids 只装 surface 事件；surfaceReady 之后查不到 messageId 说明它已经
    // 不在模型上下文里 —— 与 DOM 路径的 rowDeletable 同一条判据。
    const payload = { ...USER_ACTION_PAYLOAD, surface: [7], turnSeqs: [], ids: { 'msg-7': 7 } }
    const { env, render, controller } = mountOverlay({ payload })
    const row = env.addRow({ key: 'k1', turn: 1 })
    render(env.snapshotFor([row], { k1: 7 }, { k1: { kind: 'user', data: { seq: 7, messageId: 'msg-7' } } }))
    await env.settle()
    assert.equal(renderUserActionSlot(env, controller, 'msg-205'), null)
})

test('user-actions 槽：turn 按钮只在 turnSeqs 里有这个 seq 时才渲染', async () => {
    const payload = { ...USER_ACTION_PAYLOAD, turnSeqs: [] }
    const { env, render, controller } = mountOverlay({ payload })
    const row = env.addRow({ key: 'k1', turn: 1 })
    render(env.snapshotFor([row], { k1: 205 }, { k1: { kind: 'user', data: { seq: 205, messageId: 'msg-205' } } }))
    await env.settle()
    const children = renderUserActionSlot(env, controller, 'msg-205').props.children
    assert.equal(children[0].props['aria-label'], '删除这条消息')
    assert.equal(children[1] === null || children[1] === undefined, true, 'turn 不可删时不渲染第二个按钮')
})

test('only an actual user-actions mount suppresses this row’s DOM actions; removal restores them', async () => {
    const { env, render, controller } = mountOverlay({ payload: USER_ACTION_PAYLOAD })
    const row = env.addRow({ key: 'k1', turn: 1, actions: true })
    const snap = env.snapshotFor([row], { k1: 205 }, { k1: { kind: 'user', data: { seq: 205, messageId: 'msg-205' } } })
    render(snap)
    await env.settle()
    render(snap)

    const host = row.querySelector('.dshdt-action-host')
    assert.ok(host, 'the DOM host must exist even with the slot registered')
    assert.notEqual(host.dataset.dshdtBadgeOnly, '1', 'registration alone does not render a button')
    const message = host.querySelector('.dshdt-action')
    const turn = host.querySelector('.dshdt-turn')
    click(message)
    assert.deepEqual(controller.getSnapshot().dialog, { mode: 'message', seq: 205, label: 'message' })
    controller.close()

    // The React commit only adds the slot subtree, with the same chat snapshot.
    const tree = renderUserActionSlot(env, controller, 'msg-205')
    const slot = env.document.createElement(tree.type)
    slot.className = tree.props.className
    for (const action of tree.props.children) {
      const button = env.document.createElement(action.type)
      button.className = action.props.className
      slot.appendChild(button)
    }
    host.parentElement.appendChild(slot)
    env.deliver([childListRecord([slot])])
    env.flushFrames()
    assert.equal(row.querySelector('.dshdt-action-host'), host, 'the multi-select host stays in the row')
    assert.equal(host.dataset.dshdtBadgeOnly, '1', 'the DOM host is badge-only once the slot owns the row')
    assert.equal(host.querySelector('.dshdt-check') !== null, true, 'the checkbox is still there')
    assert.equal(message.onclick, null)
    assert.equal(turn.onclick, null)
    assert.equal(row.dataset.dshdtTurn, undefined)

    slot.remove()
    env.deliver([childListRecord([], [slot])])
    env.flushFrames()
    assert.equal(host.dataset.dshdtBadgeOnly, undefined)
    assert.equal(row.dataset.dshdtTurn, '1')
    assert.equal(row.querySelectorAll('.dshdt-action-host').length, 1)
    click(turn)
    assert.deepEqual(controller.getSnapshot().dialog, { mode: 'turn', seq: 205, label: 'turn' })
})

test('user-actions 槽不存在（0.3.0 之前）时，DOM 注入的用户行按钮照旧', async () => {
    const { env, render } = mountOverlay({ payload: USER_ACTION_PAYLOAD, withoutUserActions: true })
    const row = env.addRow({ key: 'k1', turn: 1, actions: true })
    const snap = env.snapshotFor([row], { k1: 205 }, { k1: { kind: 'user', data: { seq: 205, messageId: 'msg-205' } } })
    render(snap)
    await env.settle()
    render(snap)
    await env.settle()

    assert.equal(env.components.has('conversation.chat.user-actions#delete-turn'), false, 'old hosts have no such slot')
    const host = row.querySelector('.dshdt-action-host')
    assert.ok(host)
    assert.notEqual(host.dataset.dshdtBadgeOnly, '1', 'old hosts keep the DOM-injected buttons')
})
