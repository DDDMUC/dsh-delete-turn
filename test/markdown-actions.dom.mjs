// Standalone integration test with adjacent dsh-markdown-bubble checkout.
// NODE_PATH=<modules with react@18.3, react-dom@18.3, jsdom@25> node --test test/markdown-actions.dom.mjs
// Neither plugin needs these development-only dependencies at runtime.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'

const require = createRequire(import.meta.url)
const { JSDOM } = require('jsdom')
const { act, createElement: h, useSyncExternalStore } = require('react')

test('Markdown and native user actions coexist, including late slot mounts and removals', { timeout: 5000 }, async (t) => {
  const { window } = new JSDOM(`
    <div data-chat-flow-kind="user" data-chat-flow-key="edited"></div>
    <div data-chat-flow-kind="user" data-chat-flow-key="native"><div class="host_actions"></div></div>
    <div id="overlay"></div>`, { pretendToBeVisual: true })
  const { document, HTMLElement, MutationObserver } = window
  const requestAnimationFrame = window.requestAnimationFrame.bind(window)
  const cancelAnimationFrame = window.cancelAnimationFrame.bind(window)
  const state = { ok: true, surface: [4, 8], ids: { current: 8, native: 4 }, edits: [[3, 8]], turnSeqs: [4, 8], lastSeq: 8 }
  const fetch = async (url, init) => {
    assert.equal(init?.method ?? 'GET', 'GET')
    assert.equal(url, '/dsh-delete-turn/state?sessionId=test')
    return { ok: true, json: async () => state }
  }
  Object.assign(globalThis, {
    window, document, HTMLElement, MutationObserver, requestAnimationFrame, cancelAnimationFrame,
    fetch, IS_REACT_ACT_ENVIRONMENT: true,
  })
  const { createRoot } = require('react-dom/client')
  const edited = document.querySelector('[data-chat-flow-key="edited"]')
  const native = document.querySelector('[data-chat-flow-key="native"]')
  const markdown = createRoot(edited)
  const slot = createRoot(native.firstElementChild)
  const overlay = createRoot(document.querySelector('#overlay'))
  const disposers = []
  t.after(() => {
    act(() => { overlay.unmount(); slot.unmount(); markdown.unmount() })
    for (const dispose of disposers.reverse()) dispose()
    window.close()
  })

  // Render both actual client factories. Only host primitives, locale, slot
  // registration and session data are fixtures; React commits and mutation
  // delivery are real. No session routes, credentials or live DOM are used.
  const primitives = {
    Tooltip: ({ children }) => children,
    IconCopyOutlineRegular: () => null,
    MarkdownText: ({ text }) => h('p', null, text),
    Modal: () => null,
    Button: () => null,
  }
  const modules = new Map()
  window.__ModuleLoader__ = { load({ id, factory }) {
    modules.set(id, factory(name => name === '@deepseek-ai/dsh-client-ui-primitives' ? primitives : require(name)))
  } }
  await import('../../dsh-markdown-bubble/src/client.js')
  await import('../src/client.js')
  const entries = new Map()
  modules.get('dsh-delete-turn').apply({
    locale: { register: () => () => {} },
    effect: setup => disposers.push(setup()),
    slots: {
      inject: (_, setup) => disposers.push(setup()),
      register: (spec, Component) => {
        entries.set(spec.name, { spec, Component })
        return () => entries.delete(spec.name)
      },
    },
  })
  const userActions = entries.get('conversation.chat.user-actions')
  const input = entries.get('conversation.input.overlay')
  const { controller } = input.spec.inject('test')
  assert.equal(userActions.spec.inject('test').controller, controller)
  const props = {
    controller, t: key => key,
    useDeletion: selector => selector(useSyncExternalStore(controller.subscribe, controller.getSnapshot)),
  }
  const editedNode = { kind: 'user', data: { seq: 3, messageId: 'original', content: [{ type: 'text', text: 'hello' }] } }
  const snapshot = { nodes: new Map([['edited', editedNode], ['native', { kind: 'user', data: { seq: 4, messageId: 'native' } }]]) }
  const action = h(userActions.Component, { ...props, messageId: 'native' })
  const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve))
  await act(async () => {
    markdown.render(h(modules.get('dsh-markdown-bubble').MarkdownBubbleSeat, {
      node: editedNode, t: props.t, renderFactorySlot: (_, { text }) => h('span', null, text),
    }))
    slot.render(action)
    overlay.render(h(input.Component, { ...props, useChat: selector => selector(snapshot) }))
  })
  await nextFrame()

  function check(row, selectors) {
    // Count by computed visibility, not labels: badge-only buttons keep their
    // DOM nodes, so a missing CSS rule would still show a second icon.
    const buttons = [...row.querySelectorAll('button.dshdt-action, button.dshdt-turn, button.dshdt-user-action')]
      .filter(button => window.getComputedStyle(button).display !== 'none')
    assert.equal(buttons.length, selectors.length)
    selectors.forEach((selector, i) => assert.ok(buttons[i].matches(selector), selector))
    assert.equal(row.querySelectorAll('.dshdt-check').length, 1)
    return buttons
  }
  const fallback = ['.dshdt-action', '.dshdt-turn']
  const primary = ['.dshdt-user-message', '.dshdt-user-turn']
  const bar = edited.querySelector('.dshmb_actions')
  assert.ok(bar.querySelector('[data-dshmb-action]'), 'the original copy action stays in the Markdown bar')
  const [message, turn] = check(edited, fallback)
  assert.ok(bar.contains(message) && bar.contains(turn))
  const [nativeMessage, nativeTurn] = check(native, primary)
  for (const [button, target] of [
    [message, { mode: 'message', seq: 8, label: 'message' }],
    [turn, { mode: 'turn', seq: 8, label: 'turn' }],
    [nativeMessage, { mode: 'message', messageId: 'native' }],
    [nativeTurn, { mode: 'turn', messageId: 'native' }],
  ]) {
    act(() => button.click())
    assert.deepEqual(controller.getSnapshot().dialog, target)
    act(() => controller.close())
  }
  await nextFrame()
  act(() => controller.setSelecting(true))
  await nextFrame()
  check(native, [])
  check(edited, [])
  for (const button of [nativeMessage, nativeTurn, message, turn]) {
    act(() => button.click())
    assert.equal(controller.getSnapshot().dialog, null)
  }
  act(() => controller.setSelecting(false))
  await nextFrame()
  check(native, primary)
  check(edited, fallback)
  for (const mounted of [false, true, false]) {
    await act(async () => slot.render(mounted ? action : null))
    await nextFrame()
    check(native, mounted ? primary : fallback)
    check(edited, fallback)
  }
})
