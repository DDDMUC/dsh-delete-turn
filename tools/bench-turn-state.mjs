// Read-only comparison against a detached baseline checkout (pass its root).
// Run with ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" tools/bench-turn-state.mjs <baseline>
// Only the installed SDK and synthetic, in-memory Sessions are used. No server.
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { apply } from '../src/index.js'

const baseline = process.argv[2]
assert.ok(baseline && process.env.DSH_INSTALL_DIR, 'supply a baseline checkout and DSH_INSTALL_DIR')
const previous = await import(pathToFileURL(resolve(baseline, 'src/index.js')))
const require = createRequire(resolve(process.env.DSH_INSTALL_DIR, 'package.json'))
const { checkSessionLog } = require('@deepseek-ai/dsh-session')
const { ArraySessionData } = require('@deepseek-ai/dsh-session-data')
const { Session, validateSessionLog } = require('@deepseek-ai/dsh-session-store')
const id = 'turn-state-benchmark'
const data = new ArraySessionData(checkSessionLog(id, undefined, undefined, undefined, 'snapshot'), { getState: () => undefined })
const session = Session.fromData(data, { mode: 'create' })

function append(turn) {
  const step = 1
  const message = (role, source) => ({ id: `${role}-${turn}`, role, content: [{ type: 'text', text: `${role} ${turn}` }], source })
  const intent = { surfaceOp: 'append' }
  session.append('turn/start', { turn })
  session.append('step/start', { turn, step })
  if (turn === 1) session.append('system/message', { turn, step, message: message('system', { kind: 'system-prompt' }) }, intent)
  session.append('user/message', message('user', { kind: 'user' }), intent)
  session.append('assistant/message', { turn, step, message: message('assistant', { kind: 'model', provider: 'p', model: 'm' }), stream: [] }, intent)
  session.append('step/end', { turn, step })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
}

function harness(register, live) {
  const routes = new Map()
  const services = {
    sessions: { get: () => live, flush: async () => true },
    webServer: { register: (spec) => { routes.set(spec.path, spec); return () => {} } },
  }
  register({ effect: (fn) => fn(), inject() {}, get: (key) => services[key] })
  return async (targets) => {
    const route = routes.get(targets ? '/dsh-delete-turn/delete' : '/dsh-delete-turn/state')
    const request = new EventEmitter()
    request.method = targets ? 'POST' : 'GET'
    request.url = `${route.path}?sessionId=${live.header.id}`
    request.socket = { remoteAddress: '127.0.0.1' }
    request.headers = { host: '127.0.0.1:3080', 'content-type': 'application/json' }
    if (targets) process.nextTick(() => {
      request.emit('data', Buffer.from(JSON.stringify({ sessionId: live.header.id, targets })))
      request.emit('end')
    })
    let result, code
    const response = { writeHead: (status) => { code = status }, end: (body) => { result = body } }
    const start = performance.now()
    await route.handler(request, response)
    const ms = performance.now() - start
    assert.equal(code, 200, String(result))
    return { ms, payload: JSON.parse(result) }
  }
}

const before = harness(previous.apply, session)
const after = harness(apply, session)
const median = (ms) => Number(ms.sort((a, b) => a - b)[2].toFixed(3))
let count = 0
for (const turns of [50, 100, 200, 400]) {
  while (count < turns - 1) append(++count)
  const oldMiss = [], newMiss = [], oldHit = [], newHit = []
  for (let sample = 0; sample < 5; sample++) {
    append(++count)
    const [old, current] = sample % 2 ? [await after(), await before()].reverse() : [await before(), await after()]
    assert.equal(current.payload.turnSeqs.length, count)
    assert.deepEqual(current.payload, old.payload)
    oldMiss.push(old.ms)
    newMiss.push(current.ms)
    const cachedOld = await before(), cachedNew = await after()
    assert.deepEqual(cachedNew.payload, old.payload)
    assert.deepEqual(cachedOld.payload, old.payload)
    oldHit.push(cachedOld.ms)
    newHit.push(cachedNew.ms)
  }
  console.log({ turns, medianMs: { oldMiss: median(oldMiss), newMiss: median(newMiss), oldHit: median(oldHit), newHit: median(newHit) } })
}
validateSessionLog(session.header, await session.readEvents(), session.inheritedEventCount, 'restore')

// Run the same deletion on two detached children. Check the actual surface,
// selection, and derived content, not just the timing or advertised counts.
const seed = await session.readEvents()
async function deleteOnFork(register) {
  const header = { ...session.header, id: `${id}-child`, parentSession: id, isSeeded: true }
  const checked = checkSessionLog(header.id, header, seed, seed.length, 'snapshot')
  const child = Session.fromData(new ArraySessionData(checked, { getState: () => undefined }), { mode: 'create' })
  const call = harness(register, child)
  const state = (await call()).payload
  const result = (await call([{ mode: 'turn', seq: state.turnSeqs[0] }, { mode: 'turn', turn: 2 }, { mode: 'reply', messageId: 'assistant-400' }])).payload
  const updated = (await call()).payload
  assert.deepEqual(updated.turnSeqs, state.turnSeqs.slice(2))
  assert.equal(updated.replyTurns.includes(400), false)
  assert.equal(result.hidden.length, 5)
  validateSessionLog(child.header, await child.readEvents(), child.inheritedEventCount, 'restore')
  return { hidden: result.hidden, turnSeqs: updated.turnSeqs, replyTurns: updated.replyTurns, surface: updated.surface,
    messages: child.deriveMessages().map(({ role, content }) => ({ role, content })) }
}
assert.deepEqual(await deleteOnFork(apply), await deleteOnFork(previous.apply))
assert.equal(session.seq, seed.length)
console.log('20 snapshot payloads, cache hits, fork batch, restore and derived messages agree')
