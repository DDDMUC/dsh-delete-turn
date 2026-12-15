// dsh-delete-turn - host half.
//
// Two loopback-only JSON routes:
//
//   GET  /dsh-delete-turn/state?sessionId=<id>
//   POST /dsh-delete-turn/delete   { sessionId, mode, seq?, messageId?, turn? }
//                                  { sessionId, targets: [{ mode, seq?, turn? }] }
//
// A deletion appends ONE turn-less `user/message` carrier carrying the official
// surface intent `{ surfaceOp: { op: 'replace', startSeq, endSeq } }` and the
// complete shadowed-node list in `sourceEventSeqs`. The carrier's content is
// empty (or one zero-width space, see below), so the addressed content leaves
// the derived context while the append-only log keeps every original byte. The
// carrier source names this plugin, which is how the browser half rebuilds its
// hidden-row ledger after a reload without any private sidecar.
//
// The fourth action (`mode: 'turn'`) deletes a WHOLE turn - prompt included - as
// one ordinary range replace: every live surface node of that turn (prompt,
// injected context, reply steps and tool results) is shadowed by a single
// turn-less carrier, and the later turns stay exactly where they are. No replay
// and no renumbering: the official surface contract needs neither, so the log
// grows by one event and nothing else.
//
// The module imports nothing from the DSH SDK: `sessions`, `sessionQuery` and
// `sessionController` are resolved through the cordis context at call time, so
// the plugin loads on any profile and degrades to a clear HTTP failure when a
// service is absent.
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname } from 'node:path'
import {
  PLUGIN_ID,
  PlanError,
  contentEditPairs,
  deletableReplyTurns,
  foldSurface,
  hiddenEntriesOfFold,
  isBusy,
  openTurn,
  planBatch,
  planRange,
  turnableSeqs,
} from './logic.js'

export const name = PLUGIN_ID

const ROUTE_PREFIX = '/dsh-delete-turn'
// A session id is an OPAQUE string to DSH: the host's own schema is
// `z.string().min(1)`, and a named session created in the GUI (`bili-whale`,
// stored as ~/.dsh/storages/<profile>/sessions/bili-whale.json) is exactly as
// real as a UUID one. A UUID-only test rejected those with a 400 - the panel
// then answered "状态加载失败" for a session that plainly exists, and a session
// list filtered by it hid them. The character class still refuses everything
// that could leave a path or a URL: `/`, `\`, `..` (the first character must be
// alphanumeric, so a leading dot is already out), whitespace and control
// characters.
// A session id is whatever the host's `SessionId` says it is — and that type is an
// **unvalidated branded string**. The persistence layer is the one that makes it
// path-safe (`encodeSegment` in dsh-session-persistence-jsonl escapes anything
// outside `[A-Za-z0-9._-]`, plus `.` and `..`), so this guard must mirror that
// charset and nothing stricter.
//
// The old cap was 128 characters, with no basis: it is not a host rule and it is
// not a filesystem rule. Ids like `dpr-<base64url payload>-1` from
// @ggboy123/dsh-paper-reader run 150–250 chars, so every delete in such a
// workspace answered 400 "invalid session id" (issue #12).
//
// 254 is the real ceiling: `encodeSegment` leaves these characters as-is (no
// expansion), and 255 is the per-component limit on NTFS / APFS / ext4 — 254
// keeps one character of headroom.
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,253}$/

// Stopping a running turn before the delete: the controller acknowledges the
// cancel at once, but the loop still has to unwind - the provider stream is
// cancelled, started tool calls commit their results in order, the partial
// answer lands as `interrupted: true`, `turn/end` is appended and flushed. The
// route therefore polls the log until the turn actually closes.
const STOP_TIMEOUT_MS = 15000
const STOP_POLL_MS = 250
let stopWait = { timeoutMs: STOP_TIMEOUT_MS, pollMs: STOP_POLL_MS }

/**
 * Override the stop-and-delete wait budget. Production keeps the defaults; the
 * suite shrinks them so the timeout branch stays cheap to test.
 * @param options - `{ timeoutMs?, pollMs? }`.
 */
export function configureStopWait(options) {
  stopWait = {
    timeoutMs: options && typeof options.timeoutMs === 'number' ? options.timeoutMs : STOP_TIMEOUT_MS,
    pollMs: options && typeof options.pollMs === 'number' ? options.pollMs : STOP_POLL_MS,
  }
}
// `turn` is the fourth action: the widest ordinary range replace (every live
// surface node of one turn). It dispatches through the same route and the same
// planner as the other three; nothing here is special-cased.
const MODES = new Set(['message', 'step', 'reply', 'turn'])

// The one adapter line that makes a deletion invisible: `dsh-llm-pi-ai` drops a
// user message whose converted content is empty (the official DeepSeek adapter
// already does this natively; upstream has not added the pi-ai skip yet). When
// that line is present, the carrier can be an empty content list and never
// reaches any model.
//
// Otherwise the carrier MUST carry a zero-width space. An empty content list is
// not a cheaper alternative, and this was measured rather than assumed: the
// session append accepts `content: []` (it derives to a user message with no
// blocks, priced at 4 tokens), but the adapter then hands the provider
// `{ role: 'user', content: '' }` and the provider refuses the whole request.
// Probed against the provider this repository deploys on
// (cline-pass -> api.cline.bot -> Vercel deepseek/deepseek-v4.1-flash):
//
//   { role: 'user', content: '' }                        -> HTTP 400
//     {"message":"user message must have content", "type":"invalid_request_error"}
//   the same shape midway through a conversation         -> HTTP 400, same error
//   a normal user message through the same route         -> past validation
//     (fails only because max_tokens:1 produced no text)
//
// So the zero-width space is load-bearing, and its ~9 heuristic tokens (4 role
// framing + 4 block overhead + 1 char) are the price of a deletion every
// provider will accept. Dropping the character instead of the message is not an
// option: an empty string is what the provider rejects.
//
// A global capability probe cannot relax this either. The flag is decided once
// at load while the adapter in play depends on the session's provider, so a
// profile holding both a DeepSeek-adapter provider and an unpatched pi-ai one
// would write an empty carrier for the latter and break its deletions. The
// empty carrier is therefore used only when the one adapter this plugin can
// prove skips it is patched. The probe reads the installed adapter once at
// load; any failure falls back to the safe carrier.
const ADAPTER_PATCH_MARKER = 'dsh-delete-turn:skip-empty-user'

function adapterDropsEmptyUserContent() {
  try {
    const entry = process.argv[1]
    const require = createRequire(entry ?? import.meta.url)
    const resolved = require.resolve('@deepseek-ai/dsh-llm-pi-ai', { paths: entry ? [dirname(entry)] : [] })
    return readFileSync(resolved, 'utf8').includes(ADAPTER_PATCH_MARKER)
  } catch {
    return false
  }
}

const SILENT_CARRIER = adapterDropsEmptyUserContent()

/**
 * The provider a session's last model request used, from its own log. The
 * carrier shape depends on the ADAPTER behind that provider, so the decision has
 * to be per session rather than once at load.
 *
 * @param events - the session's committed events.
 * @returns the provider id, or null when the log does not name one.
 */
export function providerOf(events) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event === null || typeof event !== 'object') continue
    const data = event.data
    if (data === null || typeof data !== 'object') continue
    if (event.type === 'model/selection' && typeof data.provider === 'string' && data.provider !== '') return data.provider
    const header = data.header
    const config = header !== null && typeof header === 'object' ? header.config : null
    if (event.type === 'request/header' && config !== null && typeof config === 'object' && typeof config.provider === 'string' && config.provider !== '') {
      return config.provider
    }
  }
  return null
}

/**
 * Whether the adapter serving `provider` drops an empty user message before it
 * reaches the wire. The DeepSeek adapter does it natively (its converter skips
 * `role === "user" | "assistant"` with no content) and is the one adapter whose
 * extension hooks include `prepareExtensions`; pi-ai carries the same
 * `resolveImageAccess` but no `prepareExtensions`.
 *
 * @param ctx - plugin context, for the `llm` registry.
 * @param provider - provider id from the session log.
 * @returns true only when the adapter in play is the proven one.
 */
export function adapterDropsEmptyUserContentFor(ctx, provider) {
  if (typeof provider !== 'string' || provider === '') return false
  try {
    const llm = ctx.get('llm')
    const adapters = llm === null || llm === undefined ? null : llm.adapters
    if (adapters === null || adapters === undefined || typeof adapters.get !== 'function') return false
    const entry = adapters.get(provider)
    const adapter = entry === null || entry === undefined ? null : entry.adapter
    return adapter !== null && adapter !== undefined && typeof adapter.prepareExtensions === 'function'
  } catch {
    return false
  }
}

/**
 * The carrier shape for one deletion: an empty content list when this session's
 * adapter provably drops it, one zero-width space otherwise (the safe shape for
 * an adapter that would send `{ role: 'user', content: '' }` and get a 400).
 *
 * @param ctx - plugin context.
 * @param events - the session's committed events.
 * @returns true when the empty carrier is safe for this session.
 */
export function silentCarrierFor(ctx, events) {
  if (adapterDropsEmptyUserContentFor(ctx, providerOf(events))) return true
  // The load-time proof covers a pi-ai host with the local skip patch.
  return SILENT_CARRIER
}

class HttpError extends Error {
  constructor(status, code, message, details) {
    super(message)
    this.name = 'HttpError'
    this.status = status
    this.code = code
    this.details = details
  }
}

// A session id travels in two spellings: the raw uuid and `session-<uuid>`.
// The store, the persistence directories and the workspace rows disagree about
// which one they hold, so every lookup tries both.
function idVariants(sessionId) {
  const out = new Set([sessionId])
  if (sessionId.startsWith('session-')) out.add(sessionId.slice('session-'.length))
  else out.add(`session-${sessionId}`)
  return [...out]
}

function findLiveSession(ctx, sessionId) {
  const sessions = ctx.get('sessions')
  if (!sessions || typeof sessions.get !== 'function') return undefined
  for (const variant of idVariants(sessionId)) {
    const found = sessions.get(variant)
    if (found) return found
  }
  return undefined
}

// Resolve the live Session that owns the append. An already-open session is
// used directly; a cold one is resumed through the official controller, which
// is exactly what the web UI does when the user opens it.
async function resolveSession(ctx, sessionId) {
  const live = findLiveSession(ctx, sessionId)
  if (live) return live
  const controller = ctx.get('sessionController')
  if (controller && typeof controller.resolveAgent === 'function') {
    try {
      const result = await controller.resolveAgent(sessionId)
      if (result && result.agent && result.agent.session) return result.agent.session
    } catch {
      // fall through to the explicit failure below
    }
  }
  return undefined
}

function eventsFromLive(session) {
  if (session && typeof session.snapshotEvents === 'function') {
    try {
      const events = session.snapshotEvents()
      if (Array.isArray(events)) return events
    } catch {
      // fall through to the query service
    }
  }
  return undefined
}

// Live-first read.
//
// `sessionQuery.readSession` re-decodes the whole log from disk and then
// `Session.create` replay-validates it (every event deep-frozen through
// `snapshotSessionEvent`). For a 20 MB log that is seconds of CPU on the host
// thread, and `/state` runs on every poll - that is what filled the host
// (connections and RSS climbing for minutes) on a long session. A session the host has open
// already carries its events in memory; `snapshotEvents()` hands back that
// array without decoding anything, so live comes first and the expensive
// query path is only for cold sessions.
async function readEvents(ctx, sessionId) {
  const live = eventsFromLive(findLiveSession(ctx, sessionId))
  if (live !== undefined && live.length > 0) return live
  const query = ctx.get('sessionQuery')
  if (query && typeof query.readSession === 'function') {
    try {
      const snapshot = await query.readSession(sessionId)
      if (snapshot && Array.isArray(snapshot.events)) return snapshot.events
    } catch {
      // fall through to the live snapshot
    }
  }
  return eventsFromLive(findLiveSession(ctx, sessionId)) ?? null
}

// --- state payload cache -----------------------------------------------------
//
// The expensive part of `/state` is not `readEvents` alone: `foldSurface`,
// the deletion ledger, `turnableSeqs` and `idSeqMap` all walk every event.
// A poll that lands on an unchanged log would redo all of it. The signature is
// `events.length + ':' + lastSeq` - the log is append-only, so only those two
// numbers can change - and the cache is consulted BEFORE any computation.
const STATE_CACHE_LIMIT = 8
const stateCache = new Map()
// One in-flight computation per session: a paused tab, several panel rows and
// a transcript refresh can all ask at once; they share the single answer.
const stateInflight = new Map()

/**
 * Cached `stateOf` payload for one session, or `undefined` when the read moved.
 *
 * The key is the events array **identity**, not a content fingerprint. A
 * fingerprint like `length:lastSeq` collides: a reset or a sibling session can
 * reach the same length and last seq while holding entirely different events,
 * and the poll would then be answered from someone else's payload. Identity
 * cannot collide — after any `append`, `snapshotEvents()` hands back a fresh
 * array and the entry is recomputed; an unchanged log hands back the same
 * object, which is exactly the poll we want to make free.
 *
 * @param sessionId - session id.
 * @param events - the array just read.
 * @returns payload or undefined.
 */
function cachedState(sessionId, events) {
  const hit = stateCache.get(sessionId)
  return hit !== undefined && hit.eventsRef === events ? hit.value : undefined
}

function storeState(sessionId, events, value) {
  stateCache.set(sessionId, { eventsRef: events, value })
  if (stateCache.size > STATE_CACHE_LIMIT) stateCache.delete(stateCache.keys().next().value)
}

/**
 * Run one computation per session, sharing the in-flight promise.
 * @param sessionId - session id.
 * @param compute - async factory returning the payload.
 * @returns payload.
 */
function singleFlight(sessionId, compute) {
  const running = stateInflight.get(sessionId)
  if (running !== undefined) return running
  const pending = compute().finally(() => {
    stateInflight.delete(sessionId)
  })
  stateInflight.set(sessionId, pending)
  return pending
}

function surfaceOf(ctx, sessionId, events) {
  const live = findLiveSession(ctx, sessionId)
  const nodes = live && live.surface && Array.isArray(live.surface.nodes) ? live.surface.nodes : undefined
  return nodes ?? foldSurface(events).nodes
}

// The append is committed in memory the moment `session.append` returns; the
// persistence writer buffers asynchronously. Await the official durability
// checkpoint so a reload or a DSH restart still sees the deletion. A failed
// flush is not fatal — the event is already committed — but the request waits
// for the checkpoint when one exists.
async function flushSession(ctx, session) {
  const errors = []
  const sessions = ctx.get('sessions')
  if (sessions && typeof sessions.flush === 'function') {
    try {
      await Promise.race([sessions.flush(session), new Promise((resolve) => setTimeout(resolve, 5000))])
      return { flushed: true }
    } catch (error) {
      errors.push(String((error && error.message) || error))
    }
  } else {
    errors.push('sessions.flush unavailable')
  }
  const persistence = ctx.get('sessionPersistence')
  if (persistence && typeof persistence.flush === 'function') {
    try {
      await Promise.race([persistence.flush(), new Promise((resolve) => setTimeout(resolve, 5000))])
      return { flushed: true }
    } catch (error) {
      errors.push(String((error && error.message) || error))
    }
  } else {
    errors.push('sessionPersistence.flush unavailable')
  }
  return { flushed: false, flushError: errors.join(' | ') }
}

// --- operations --------------------------------------------------------------

// Turns opened purely as deletion bookkeeping: each carries one empty carrier
// system message and no real content. The host still renders a process row
// ("用时 N 秒") for them, so the browser half needs their numbers to hide them.
function markerTurnsOf(events) {
  const turns = new Set()
  for (const event of events) {
    if (event.type !== 'system/message') continue
    const data = event.data || {}
    const source = (data.message && data.message.source) || {}
    if (source.kind !== 'system-prompt' || source.plugin !== PLUGIN_ID) continue
    if (typeof data.turn === 'number') turns.add(data.turn)
  }
  return [...turns].sort((a, b) => a - b)
}


/**
 * 表面事件里「消息 id → seq」的映射。
 *
 * 浏览器半部的 snapshot 按 flow-key 索引节点；某些行（刚发出、未进入请求的消息）
 * 宿主会渲染、却可能还不在 snapshot 里。这些行上的官方「复制」照常出现，我们的
 * 删除按钮却查不到节点。把 id→seq 一起下发，客户端就能按行 key 里的 id 反查，
 * 让「官方的有我们也有」成立。
 *
 * @param {object[]} events - 事件。
 * @param {number[]} surface - 当前表面 seq。
 * @returns {Record<string, number>} id → seq。
 */
function idSeqMap(events, surface) {
  const live = new Set(surface)
  const out = {}
  for (const event of events) {
    if (!live.has(event.seq)) continue
    const data = event.data ?? {}
    const id = data.id ?? data.message?.id ?? data.callId ?? data.message?.toolCallId
    if (typeof id === 'string' && id !== '') out[id] = event.seq
    // 前端的 flow-key 有时带的是发送时的 rpcId，而不是消息 id。
    const rpcId = data.source?.rpcId ?? data.message?.source?.rpcId
    if (typeof rpcId === 'string' && rpcId !== '') out[rpcId] = event.seq
  }
  return out
}

async function stateOf(ctx, sessionId) {
  return singleFlight(sessionId, () => computeState(ctx, sessionId))
}

async function computeState(ctx, sessionId) {
  const events = await readEvents(ctx, sessionId)
  if (!events) {
    // A named session with nothing in it yet is an EMPTY session, not a failed
    // one: no row offers a delete, and the next refresh picks the log up once it
    // exists. Answering 404 here is what the panel printed as
    // "状态加载失败，稍后重试。".
    return {
      hidden: [],
      surface: [],
      replyTurns: [],
      turnSeqs: [],
      edits: [],
      markerTurns: [],
      live: false,
      busy: false,
      lastSeq: -1,
    }
  }
  const cached = cachedState(sessionId, events)
  if (cached !== undefined) return cached
  const folded = foldSurface(events)
  // The live surface is what a delete will actually be validated against, so
  // expose exactly that when the session is open.
  const surfaceNodes = surfaceOf(ctx, sessionId, events)
  const payload = {
    hidden: hiddenEntriesOfFold(folded, events),
    // The current surface lets the browser half tell a row that still has
    // context content from one whose content a compaction already removed;
    // `replyTurns` narrows that to turns with an actually deletable reply.
    surface: surfaceNodes,
    replyTurns: deletableReplyTurns(events, surfaceNodes),
    // Rows that may offer the turn-delete action. The list is produced by the
    // SAME planner check the route uses (see turnableSeqs), so a row never
    // advertises a turn delete the host would refuse.
    turnSeqs: turnableSeqs(events, surfaceNodes),
    // 行 key 里的消息 id → seq：snapshot 缺节点时客户端靠它兜底。
    ids: idSeqMap(events, surfaceNodes),
    // In-place rewrites by other producers (dsh-edit-turn): the transcript row
    // stays anchored to the original seq while the context holds the
    // replacement, so the browser half needs the chain to keep the row's
    // action and to address the live node.
    edits: contentEditPairs(folded, events),
    // Bookkeeping turns a deletion opened (they must not show as empty
    // process rows in the transcript).
    markerTurns: markerTurnsOf(events),
    live: Boolean(findLiveSession(ctx, sessionId)),
    busy: isBusy(events),
    lastSeq: events.length > 0 ? events[events.length - 1].seq : -1,
  }
  storeState(sessionId, events, payload)
  return payload
}

// The user pressed delete while a turn was still generating: stopping that turn
// is part of the click. The official entry is the session controller's `cancel`
// (it resolves the live Agent and calls `agent.cancel({ kind: 'user' },
// { keepInbox: true })`), so queued prompts survive and only the running turn is
// aborted. `cancel` needs the session ATTACHED, which `resolveSession` above
// already ensured. A compaction bracket has no stop semantics: it keeps the old
// busy refusal.
async function stopActiveTurn(ctx, sessionId, events) {
  if (openTurn(events) === null) {
    throw new HttpError(409, 'busy', 'the session is compacting; wait for it to finish')
  }
  const controller = ctx.get('sessionController')
  if (!controller || typeof controller.cancel !== 'function') {
    // 环境不支持停止（内核没有 sessionController.cancel）：这不是「任务还在跑」，
    // 报 busy 会把人引到错误的排查方向。
    throw new HttpError(409, 'stop-failed', 'the running turn cannot be stopped here: sessionController.cancel is unavailable')
  }
  let acknowledged = false
  let lastError = null
  // The controller keys agents by one spelling of the id; try both, exactly like
  // every other lookup in this file.
  for (const variant of idVariants(sessionId)) {
    try {
      await controller.cancel({ sessionId: variant })
      acknowledged = true
      break
    } catch (error) {
      lastError = error
    }
  }
  if (!acknowledged) {
    // 停止请求被拒可能是内核 API 变了，也可能真的在忙：一律按 stop-failed 上报，
    // 附带原始原因，不再包装成「任务正在运行」。
    throw new HttpError(409, 'stop-failed', `the stop request was refused: ${String((lastError && lastError.message) || lastError)}`)
  }
  const deadline = Date.now() + stopWait.timeoutMs
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, stopWait.pollMs))
    const current = await readEvents(ctx, sessionId)
    if (current && !isBusy(current)) return
    if (Date.now() >= deadline) {
      throw new HttpError(409, 'stop-timeout', 'the running turn did not stop in time')
    }
  }
}

/**
 * 一段被 replace 遮蔽的节点，在宿主固定启发式下的价格之和。
 *
 * 投影只认标量 `shadowedTokenCount`，所以这里把每个被遮蔽节点分别折成消息再取价，
 * 加起来就是这段区间的价格。取不到估算器（或节点折不出消息）时返回 0 —— 那等价于
 * 「不扣价」，与没有计量事件时的旧行为一致，不会把账算错成负数。
 *
 * @param ctx - 插件 ctx（`ctx.tokenMeter` 由宿主注入）。
 * @param session - 已解析的会话（提供 `deriveEventMessage` / `eventAt`）。
 * @param events - 当前日志（按 seq 取事件）。
 * @param shadowed - 被替换的 seq 列表。
 * @returns 这段区间的启发式 token 价格；估不出时为 0。
 */
/**
 * 把若干 (type, data, intent?) 作为**一批**提交。
 *
 * 宿主 `Session.append` 在第一个参数是数组时走 `#appendEvents`：先把整批事件送上
 * `surfaceManager.prepareBatch` 做表面计划，任何一条不合格都在写日志**之前**抛出，
 * 一条都不落。这就是这里要的原子性 —— 计量事件和它定价的 replace 必须同生共死。
 *
 * 老宿主（或不支持批量的替身）退回逐条写：那条路没有原子性，但形状不变，调用方
 * 按同一个「最后一条是载体」读结果。
 *
 * @param session - 已解析的会话。
 * @param members - `[[type, data], [type, data, intent], ...]`，顺序即提交顺序。
 * @returns 落地的 `{ seq }` 列表，最后一条是载体。
 */
function batchAppend(session, members) {
  // 批量写只在较新的宿主里有：`append` 的第一参数不是字符串时，0.2.2 起才走
  // `#appendEvents`（整批先过 `prepareBatch`，不合格就一条都不写）。0.2.1 只有
  // `append(type, data, ...opts)`，把数组当 type 会直接抛。所以**先看签名**，
  // 不拿真数据去试探 —— 试探失败时日志可能已经被写过。
  if (supportsBatchAppend(session)) {
    const bulk = session.append(members)
    if (Array.isArray(bulk)) return bulk
  }
  const landed = []
  for (const [type, data, intent] of members) {
    landed.push(intent === undefined ? session.append(type, data) : session.append(type, data, intent))
  }
  return landed
}

/**
 * 这个 session 的 `append` 认不认「一次提交一批」。
 *
 * 判据是宿主自己的实现：`Session.append` 在第一个参数不是字符串时调 `#appendEvents`，
 * 那段源码里有 `appendEvents` 这个名字（私有方法在 `Function.prototype.toString`
 * 里可见）。读源码判能力，比拿真实数据试探安全 —— 试探失败在旧宿主上会留下半条日志。
 *
 * @param session - 已解析的会话。
 * @returns 认批量就是 true。
 */
function supportsBatchAppend(session) {
  try {
    if (typeof session.append !== 'function') return false
    return /appendEvents/.test(Function.prototype.toString.call(session.append))
  } catch {
    return false
  }
}

function shadowPriceOf(ctx, session, events, shadowed) {
  const meter = ctx.get('tokenMeter')
  if (!meter || typeof meter.estimateMessage !== 'function') return 0
  if (!Array.isArray(shadowed) || shadowed.length === 0) return 0
  const bySeq = new Map(events.map((event) => [event.seq, event]))
  let total = 0
  for (const seq of shadowed) {
    if (!Number.isSafeInteger(seq)) continue
    const event = bySeq.get(seq)
    if (event === undefined) continue
    try {
      const message = typeof session.deriveEventMessage === 'function' ? session.deriveEventMessage(event) : null
      if (message === null || message === undefined) continue
      const tokens = meter.estimateMessage(message)
      if (Number.isSafeInteger(tokens) && tokens > 0) total += tokens
    } catch {
      // 单个节点折不出消息：它本就不计价，跳过这一项。
    }
  }
  return total
}

async function deleteTarget(ctx, sessionId, body) {
  // Two shapes: one target (`mode` + address) or a multi-select batch
  // (`targets`). Both end in the SAME append path - a batch is just several
  // disjoint range replaces landed back to back.
  const batch = Array.isArray(body.targets)
  if (batch && body.targets.length === 0) throw new HttpError(400, 'invalid', 'targets must not be empty')
  const mode = typeof body.mode === 'string' ? body.mode : ''
  if (!batch && !MODES.has(mode)) throw new HttpError(400, 'invalid', 'mode must be message, step, reply or turn')
  const session = await resolveSession(ctx, sessionId)
  if (!session || typeof session.append !== 'function') {
    throw new HttpError(409, 'session-not-active', 'the session is not open in DSH')
  }
  let events = await readEvents(ctx, sessionId)
  if (!events) throw new HttpError(404, 'session-not-found', 'no session log for this id')
  if (isBusy(events)) {
    // A running turn is stopped first (the dialog says so), then the delete
    // proceeds against the post-stop log.
    await stopActiveTurn(ctx, sessionId, events)
    events = await readEvents(ctx, sessionId)
    if (!events) throw new HttpError(404, 'session-not-found', 'no session log for this id')
    if (isBusy(events)) throw new HttpError(409, 'busy', 'the session is still working')
  }

  const surfaceNodes = surfaceOf(ctx, sessionId, events)
  let plans
  try {
    plans = batch
      ? planBatch(events, surfaceNodes, body.targets)
      : [
          planRange(events, surfaceNodes, {
            mode,
            seq: typeof body.seq === 'number' ? body.seq : undefined,
            messageId: typeof body.messageId === 'string' ? body.messageId : undefined,
            turn: typeof body.turn === 'number' ? body.turn : undefined,
          }),
        ]
  } catch (error) {
    if (error instanceof PlanError) {
      const status = error.code === 'not-deletable' || error.code === 'invalid' ? 400 : 409
      throw new HttpError(status, error.code, error.message)
    }
    throw error
  }

  // The window may also cover nodes that belong to no part of the target (a
  // foreign injected row, say). Deleting them is not refused - it is a decision
  // the user must make explicitly: without `force` the route reports how many
  // there are, and the client turns that into a second, forced confirmation.
  const foreignCount = plans.reduce((sum, plan) => sum + plan.foreign.length, 0)
  if (foreignCount > 0 && body.force !== true) {
    throw new HttpError(409, 'range-not-clean', `the window would also remove ${foreignCount} unrelated node(s)`, { foreign: foreignCount })
  }

  // The live surface is the append authority; a node that vanished between the
  // read and this check means another writer landed first. Every window is
  // checked before the first append, so a batch can never land half of itself.
  for (const plan of plans) {
    for (const seq of plan.shadowed) {
      if (!surfaceNodes.includes(seq)) throw new HttpError(409, 'stale', 'the session changed, retry')
    }
  }

  // The carrier must be a turn-less `user/message`.
  //
  // Opening a synthetic turn+step to host a model-invisible empty
  // `system/message` corrupts the log: the agent loop advances its turn counter
  // only from the turns it opens itself, so its next real turn reuses the
  // number this plugin burned (`turn/start does not open the expected turn` on
  // the next cold read) and every turn-number-keyed client hiding then swallows
  // the reused turn's rows. That failure was reproduced in production; do not
  // reintroduce a synthetic turn here.
  //
  // What the carrier holds depends on the installed pi-ai adapter: when it
  // drops empty user content (see {@link adapterDropsEmptyUserContent}) the
  // carrier is an empty content list and never reaches any model; otherwise the
  // safest accepted content is a single ZERO-WIDTH SPACE (a readable marker
  // like "[deleted]" is quoted back by the model, and empty content is refused
  // by gateways whose adapter predates that skip).
  const replacements = []
  const hidden = []
  const silent = silentCarrierFor(ctx, events)
  // 标注（给日志读者用的“注释”，不是替换语义）：整轮删除才会让可见轮号与日志轮号
  // 分叉，所以只有 `mode: 'turn'` 成为墓碑（tombstone）。`deleteIndex` 是这条记录的
  // 序号，配合 `deletedTurn` 足以复原“可见轮 ↔ 日志轮”的映射：
  //   可见轮(L) = L − #{ 已删日志轮 < L }
  let deleteOrdinal = 0
  for (const event of events) {
    if (event?.data?.source?.kind === `plugin:${PLUGIN_ID}` && Number.isSafeInteger(event?.data?.source?.deletedTurn)) deleteOrdinal += 1
  }
  // Ascending surface order, so each append is validated against a log the
  // previous one already changed - the windows are disjoint, so a later
  // window's anchors are untouched by an earlier append.
  for (const plan of plans) {
    // 一条载体一条注释；整轮删除才递增墓碑序号（同一批里的多轮删除必须各占一个号）。
    const carrierSource = { kind: `plugin:${PLUGIN_ID}`, op: 'delete', turn: plan.turn }
    if (plan.mode === 'turn') {
      deleteOrdinal += 1
      carrierSource.deletedTurn = plan.turn
      carrierSource.deleteIndex = deleteOrdinal
    }
    // 计量事件：把这段被替换区间的价格先写出来。
    //
    // 宿主的 `@deepseek-ai/dsh-token-meter` 用「影子价格」协议折叠 replace：它的三个
    // 投影（`surface-projection` / `breakdown-projection` / `contextPressure`）只把
    // **紧跟**在 `compaction/summary` 或 `compaction/prune` 之后的 replace 当有计量，
    // 其余 replace 一律按「零增量」折叠（新节点不计价、被替换区间也不扣价）。于是
    // 删掉的内容价格永久留在总额里：分解面板的「对话消息」只增不减，环上的百分比
    // 要等下一条 assistant 消息才回到正常值。
    //
    // 这**不是** hack：宿主的 `dsh-compaction-tool-result-pruner` 原样这么做 ——
    // 先写一条 `compaction/prune` 影子价格，再写 replace，注释写明「so pure consumers
    // can subtract it without per-node state」。两个投影要求计量事件**紧邻**替换，
    // 中间不能夹任何 append，所以这里必须紧挨着写。
    //
    // 价格用宿主自己的估算器算，不自己编：`session.deriveEventMessage(event)` 把事件
    // 折成消息，`ctx.tokenMeter.estimateMessage(message)` 是它的公开启发式价格。
    // 拿不到这两样时写 0 —— 投影会按「扣 0」折叠，与改之前的行为一致，不倒退。
    const shadowedTokenCount = shadowPriceOf(ctx, session, events, plan.shadowed)
    if (typeof session.append !== 'function') throw new HttpError(409, 'session-not-active', 'the session is not open in DSH')
    let landed
    try {
      // 计量事件与载体**一次批量写入**，不是两次 append。
      //
      // 这样做的理由只有一条：原子性。`Session.append([...])` 先把整批走一遍
      // `planSurfaceEvent`（`surfaceManager.prepareBatch`），任何一条不合格就在写日志
      // **之前**抛出，于是一条都不落。分开写的话，计量事件已经进了日志、载体却被拒，
      // 留下一条永不消费的 `compaction/prune`：它的 claim 会一直挂着，下一个 replace
      // 撞上就因为区间不匹配把宿主投影抛崩（`has no adjacent shadow price`）。
      // 计量事件只在**能整批原子提交**的宿主上写。
      //
      // 老宿主（`append` 不支持批量）没有原子性：计量事件进去之后载体若被拒，就留下
      // 一条永不消费的 `compaction/prune`，它挂着的 claim 会让下一个 replace 因为区间
      // 不匹配抛 `has no adjacent shadow price`，投影直接崩。宁可价格照旧漂着（那是
      // 修这个 bug 之前的行为，只是数字偏大），也不能让日志崩。**整批提交是前提，不是
      // 优化。**
      const atomic = supportsBatchAppend(session)
      const members = []
      if (atomic) {
        members.push([
          'compaction/prune',
          {
            shadowedRange: { start: plan.startSeq, end: plan.endSeq },
            shadowedSeqs: Array.isArray(plan.shadowed) ? [...plan.shadowed] : [],
            shadowedTokenCount,
          },
        ])
      }
      members.push([
        'user/message',
        {
          id: randomUUID(),
          role: 'user',
          content: silent ? [] : [{ type: 'text', text: '\u200b' }],
          // v4 format: plugin wrappers are retired; the producer kind carries the id.
          // `op` / `turn` 让任何读者一眼看出“谁、第几轮、删了什么”；整轮删除额外写
          // `deletedTurn` + `deleteIndex`，它是可见轮号与日志轮号之间的唯一桥梁。
          source: carrierSource,
        },
        {
          surfaceOp: { op: 'replace', startSeq: plan.startSeq, endSeq: plan.endSeq },
          sourceEventSeqs: plan.shadowed,
        },
      ])
      landed = batchAppend(session, members)
    } catch (error) {
      // A window refused after an earlier one already landed: report it as a
      // partial batch instead of pretending nothing happened, so the client can
      // re-read the log and show the truth.
      if (replacements.length > 0) {
        await flushSession(ctx, session).catch(() => undefined)
        throw new HttpError(409, 'partial', `only ${replacements.length} of ${plans.length} window(s) landed: ${String((error && error.message) || error)}`, {
          landed: replacements.length,
          total: plans.length,
        })
      }
      throw new HttpError(409, 'stale', `the surface refused the replacement: ${String((error && error.message) || error)}`)
    }
    // 批量的最后一条就是载体，前面的都是它的计量事件。
    replacements.push(landed[landed.length - 1].seq)
    for (const seq of plan.shadowed) hidden.push({ seq, mode: plan.mode })
  }
  const flush = await flushSession(ctx, session)

  return {
    replacementSeq: replacements[replacements.length - 1],
    ...(replacements.length > 1 ? { replacements } : {}),
    ...flush,
    hidden,
  }
}


// --- queue (unsent messages) -------------------------------------------------

/**
 * 撤回一条「还没落盘」的排队消息。
 *
 * 这类消息只在宿主的输入队列里（`agent/inbox/spliced`），日志里没有
 * `user/message`，所以按轮次删除的路径碰不到它们。宿主的 sessionController 有
 * `updateQueue({ sessionId, itemId, action: { kind: 'remove' } })`，这里用它。
 *
 * @param {object} ctx - cordis 上下文。
 * @param {string} sessionId - 会话 id。
 * @param {string} key - 行的 flow key（里面带消息 id / rpcId）。
 * @returns {Promise<{ itemId: string }>} 被撤回的队列项 id。
 */
async function recallQueueItem(ctx, sessionId, key) {
  const controller = ctx.get('sessionController')
  if (!controller || typeof controller.updateQueue !== 'function') {
    throw new HttpError(409, 'unsupported', 'sessionController.updateQueue is unavailable')
  }
  const ids = String(key ?? '').match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) ?? []
  if (ids.length === 0) throw new HttpError(400, 'invalid', 'the row key names no message id')
  let lastError
  for (const itemId of ids) {
    try {
      const result = await controller.updateQueue({ sessionId, itemId, action: { kind: 'remove' } })
      if (result === undefined || result.ok !== false) return { itemId }
      lastError = result.error
    } catch (error) {
      lastError = error
    }
  }
  throw new HttpError(404, 'not-queued', `no queued message matches this row: ${String(lastError && lastError.message ? lastError.message : lastError ?? '')}`)
}

// --- http --------------------------------------------------------------------

function isLoopbackAddress(address) {
  if (typeof address !== 'string' || address.length === 0) return false
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1' || address.startsWith('127.')
}

function isLocalHostHeader(host) {
  if (typeof host !== 'string' || host.length === 0) return false
  const name = host.split(':')[0].replace(/^\[|\]$/g, '').toLowerCase()
  return name === 'localhost' || name === '127.0.0.1' || name === '::1'
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = ''
    req.on('data', (chunk) => {
      data += chunk
      if (data.length > 1e6) req.destroy()
    })
    req.on('end', () => resolve(data))
    req.on('error', reject)
    req.on('aborted', () => reject(new Error('aborted')))
  })
}

// Context rewriting is destructive for the model: loopback socket, loopback
// Host header, and a same-origin check when the browser sends Origin.
function guard(req, res) {
  if (!isLoopbackAddress(req.socket && req.socket.remoteAddress)) {
    sendJson(res, 403, { ok: false, code: 'forbidden', error: 'loopback only' })
    return false
  }
  const host = req.headers.host
  if (!isLocalHostHeader(host)) {
    sendJson(res, 403, { ok: false, code: 'forbidden', error: 'unexpected host' })
    return false
  }
  const origin = req.headers.origin
  if (typeof origin === 'string' && origin.length > 0) {
    let originHost = null
    try {
      originHost = new URL(origin).host
    } catch {
      originHost = null
    }
    if (originHost !== host) {
      sendJson(res, 403, { ok: false, code: 'forbidden', error: 'cross-origin request' })
      return false
    }
  }
  return true
}

function sessionIdFromQuery(url) {
  try {
    const value = new URL(url, 'http://localhost').searchParams.get('sessionId') || ''
    return value.trim()
  } catch {
    return ''
  }
}

function requireSessionId(value) {
  if (!value) throw new HttpError(400, 'invalid', 'sessionId required')
  if (!SESSION_ID_RE.test(value)) throw new HttpError(400, 'invalid', 'invalid session id')
  return value
}

// --- plugin ------------------------------------------------------------------

export function apply(ctx) {
  const registerRoutes = (webServer, fiber) => {
    fiber.effect(() =>
      webServer.register({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/state`,
        handler: async (req, res) => {
          if (!guard(req, res)) return
          if (req.method !== 'GET') {
            sendJson(res, 405, { ok: false, code: 'method', error: 'GET only' })
            return
          }
          try {
            const sessionId = requireSessionId(sessionIdFromQuery(req.url))
            sendJson(res, 200, { ok: true, ...(await stateOf(ctx, sessionId)) })
          } catch (error) {
            const status = error instanceof HttpError ? error.status : 500
            const code = error instanceof HttpError ? error.code : 'internal'
            const details = error instanceof HttpError && error.details !== undefined ? { details: error.details } : {}
            sendJson(res, status, { ok: false, code, error: String((error && error.message) || error), ...details })
          }
        },
      }),
    )

    fiber.effect(() =>
      webServer.register({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/delete`,
        handler: async (req, res) => {
          if (!guard(req, res)) return
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, code: 'method', error: 'POST only' })
            return
          }
          let body = {}
          try {
            const raw = await readBody(req)
            if (raw) body = JSON.parse(raw)
          } catch {
            sendJson(res, 400, { ok: false, code: 'invalid', error: 'malformed JSON body' })
            return
          }
          try {
            const sessionId = requireSessionId(typeof body.sessionId === 'string' ? body.sessionId.trim() : '')
            // Every mode - including the whole-turn delete - is one range
            // replace, so one planner and one append path serve them all.
            const result = await deleteTarget(ctx, sessionId, body)
            sendJson(res, 200, { ok: true, ...result })
          } catch (error) {
            const status = error instanceof HttpError ? error.status : 500
            const code = error instanceof HttpError ? error.code : 'internal'
            const details = error instanceof HttpError && error.details !== undefined ? { details: error.details } : {}
            sendJson(res, status, { ok: false, code, error: String((error && error.message) || error), ...details })
          }
        },
      }),
    )
    fiber.effect(() =>
      webServer.register({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/queue-remove`,
        handler: async (req, res) => {
          if (!guard(req, res)) return
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, code: 'method', error: 'POST only' })
            return
          }
          let body = {}
          try {
            const raw = await readBody(req)
            if (raw) body = JSON.parse(raw)
          } catch {
            sendJson(res, 400, { ok: false, code: 'invalid', error: 'malformed JSON body' })
            return
          }
          try {
            const sessionId = requireSessionId(typeof body.sessionId === 'string' ? body.sessionId.trim() : '')
            const result = await recallQueueItem(ctx, sessionId, body.key)
            sendJson(res, 200, { ok: true, ...result })
          } catch (error) {
            const status = error instanceof HttpError ? error.status : 500
            const code = error instanceof HttpError ? error.code : 'internal'
            sendJson(res, status, { ok: false, code, error: String((error && error.message) || error) })
          }
        },
      }),
    )

  }

  const webServer = ctx.get('webServer')
  if (webServer) {
    registerRoutes(webServer, ctx)
  } else {
    ctx.inject(['webServer'], (sub) => registerRoutes(sub.webServer, sub))
  }
}
