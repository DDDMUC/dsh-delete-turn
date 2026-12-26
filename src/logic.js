// dsh-delete-turn - pure session-log logic.
//
// Everything here operates on the plain event JSON read back through the
// host's public sessionQuery service, so the module has no DSH SDK imports and
// runs unchanged under `node --test`. The two central pieces are the official
// surface fold (which nodes the model currently sees, and which earlier nodes a
// replacement shadowed) and the range planner that turns one UI target into a
// canonical, contiguous surface-replace range. A whole-turn delete is just the
// widest range: every live surface node of the addressed turn, replaced by one
// turn-less carrier - no replay, no renumbering, one append.
//
// The only import is the platform's own id generator: a replay copy must carry
// a FRESH message id, never the id of the message it copies.

import { randomUUID } from 'node:crypto'

/** Plugin id shared by the host and browser halves. */
export const PLUGIN_ID = 'dsh-delete-turn'

/** The four event types that may carry `surfaceOp` (official surface contract). */
const SURFACE_TYPES = new Set([
  'system/message',
  'user/message',
  'assistant/message',
  'tool/result',
])

/**
 * Whether one event participates in the model-visible surface.
 * @param event - raw session event.
 * @returns true for a message-producing event type.
 */
export function isSurfaceEvent(event) {
  return SURFACE_TYPES.has(event.type)
}

/**
 * Replay the surface operations of a complete log.
 *
 * Mirrors the official fold: `append` pushes the event onto the tail; a
 * `replace` swaps the inclusive window between its two surface nodes for the
 * replacing event. Replacements whose anchors are no longer present are
 * skipped defensively (a corrupt log must not throw inside an HTTP handler).
 *
 * @param events - complete contiguous raw event log in seq order.
 * @returns current surface seqs in model order plus every landed replacement
 *   with the exact seqs it shadowed.
 */
export function foldSurface(events) {
  const nodes = []
  const replacements = []
  for (const event of events) {
    const op = event.surfaceOp
    if (op === undefined) continue
    if (op === 'append') {
      nodes.push(event.seq)
      continue
    }
    if (op === null || typeof op !== 'object' || op.op !== 'replace') continue
    const startIdx = nodes.indexOf(op.startSeq)
    const endIdx = nodes.indexOf(op.endSeq)
    if (startIdx === -1 || endIdx === -1 || startIdx > endIdx) continue
    const shadowed = nodes.slice(startIdx, endIdx + 1)
    nodes.splice(startIdx, endIdx - startIdx + 1, event.seq)
    replacements.push({ seq: event.seq, startSeq: op.startSeq, endSeq: op.endSeq, shadowed })
  }
  return { nodes, replacements }
}

/**
 * Durable message identity of one surface event.
 * @param event - raw session event.
 * @returns the message id, or undefined for an event without one.
 */
export function messageIdOf(event) {
  const data = event.data
  if (!data || typeof data !== 'object') return undefined
  if (event.type === 'user/message') return typeof data.id === 'string' ? data.id : undefined
  if (event.type === 'assistant/message' || event.type === 'tool/result' || event.type === 'system/message') {
    const message = data.message
    return message && typeof message.id === 'string' ? message.id : undefined
  }
  return undefined
}

/**
 * Whether one message source belongs to this plugin.
 *
 * DSH 0.1.7 migrated stored logs to session format v4, whose canonicalization
 * flattens plugin sources: `{ kind: 'plugin', plugin: X }` becomes
 * `{ kind: 'plugin:X' }`. Both shapes must be recognized, because a session
 * keeps its on-disk v3 log until it is opened, and reads after that return the
 * canonical v4 shape. Deletion carriers written as system messages cannot use a
 * plugin kind at all — both replay validators require `system-prompt` — so they
 * carry the plugin id in an extra `plugin` key instead.
 * @param source - message source object from a log event.
 * @returns true when the source names this plugin.
 */
export function sourceOwnsPlugin(source) {
  if (!source || typeof source !== 'object') return false
  if (source.kind === 'plugin' && source.plugin === PLUGIN_ID) return true
  if (source.kind === 'system-prompt' && source.plugin === PLUGIN_ID) return true
  return source.kind === `plugin:${PLUGIN_ID}`
}

/**
 * Rebuild this plugin's deletion ledger from the log alone.
 *
 * Every deletion is one replacement event whose message source is
 * `{ kind: 'plugin', plugin: 'dsh-delete-turn' }` (v3) or
 * `{ kind: 'plugin:dsh-delete-turn' }` (v4). The mode is inferred from
 * the shadowed window: one user message is a single-message delete, one step's
 * assistant/tool nodes are a step delete, anything wider is a reply delete.
 * A replacement landed by any other producer — compaction, for instance — is
 * ignored.
 *
 * @param events - complete contiguous raw event log.
 * @returns one entry per hidden seq: `{ seq, mode, replacement }`.
 */
export function hiddenEntries(events) {
  return hiddenEntriesOfFold(foldSurface(events), events)
}

/**
 * Rebuild the deletion ledger from an existing fold result.
 * @param folded - result of {@link foldSurface}.
 * @param events - the same log the fold was computed from.
 * @returns one entry per hidden seq: `{ seq, mode, replacement }`.
 */
export function hiddenEntriesOfFold(folded, events, bySeq = new Map(events.map((event) => [event.seq, event]))) {
  const out = []
  for (const replacement of folded.replacements) {
    const event = bySeq.get(replacement.seq)
    const data = event && event.data
    const source = data && (data.source || (data.message && data.message.source))
    if (!sourceOwnsPlugin(source)) continue
    const mode = inferMode(bySeq, replacement.shadowed)
    for (const seq of replacement.shadowed) out.push({ seq, mode, replacement: replacement.seq })
  }
  return out
}

/**
 * Turns whose reply window still holds deletable surface content.
 *
 * The transcript keeps rows whose content left the model context through a
 * compaction (that is the whole point of compaction), so the browser half must
 * not offer a delete action on them. Use the same live membership and last
 * human boundary as the planner. The host still verifies the window on delete.
 *
 * @param events - complete contiguous raw event log.
 * @param surfaceNodes - current surface seqs in model order.
 * @returns turn numbers with at least one non-prompt surface node after the
 *   turn's last human prompt.
 */
export function deletableReplyTurns(events, surfaceNodes, index = indexSnapshot(events, surfaceNodes)) {
  const out = []
  for (const [turn, group] of index.turns) {
    if (group.replyStart < group.members.length) out.push(turn)
  }
  return out.sort((a, b) => a - b)
}

/**
 * Classify one deletion from its shadowed window, so a reloaded client can
 * tell a step deletion (the process row survives) from a reply deletion.
 * @param bySeq - seq -> event lookup of the same log.
 * @param shadowed - shadowed surface seqs in model order.
 * @returns `message`, `step` or `reply`.
 */
export function inferMode(bySeq, shadowed) {
  const members = shadowed.map((seq) => bySeq.get(seq)).filter((event) => event !== undefined)
  if (members.length === 1 && members[0].type === 'user/message') return 'message'
  if (members.length > 0 && members.every((event) => event.type === 'assistant/message' || event.type === 'tool/result')) {
    const turn = members[0].data && members[0].data.turn
    const step = members[0].data && members[0].data.step
    if (members.every((event) => event.data && event.data.turn === turn && event.data.step === step)) return 'step'
  }
  // A window that carries the turn's own human prompt - and is not the single
  // message shape above - is a whole-turn delete.
  if (members.some((event) => event.type === 'user/message' && event.data && event.data.source && event.data.source.kind === 'user')) return 'turn'
  return 'reply'
}

/**
 * In-place content rewrites landed by other producers.
 *
 * The official transcript keeps the original row of a shadowed event and draws
 * the replacement content in its place (dsh-edit-turn does exactly this for an
 * edited message), so the browser half needs `from -> to` pairs to keep that
 * row's actions and to address the live node.
 *
 * Only a single-node replacement of the same event type counts as an in-place
 * rewrite: it is the shape dsh-edit-turn lands when it rewrites one message in
 * place, and it cannot impersonate the mixed rows of a rollback window, whose
 * content the edit already superseded. This plugin's own deletion placeholders
 * and the official compaction checkpoints rewrite context, not content, and
 * are excluded — a compacted row must keep offering no delete action.
 *
 * @param folded - result of {@link foldSurface}.
 * @param events - the same log the fold was computed from.
 * @returns `[shadowedSeq, replacementSeq]` pairs, one per edited node.
 */
export function contentEditPairs(folded, events, bySeq = new Map(events.map((event) => [event.seq, event]))) {
  const out = []
  for (const replacement of folded.replacements) {
    if (replacement.shadowed.length !== 1) continue
    const event = bySeq.get(replacement.seq)
    if (!event) continue
    const data = event.data
    const source = data && (data.source || (data.message && data.message.source))
    if (sourceOwnsPlugin(source)) continue
    if (source && source.kind === 'compact-checkpoint') continue
    const shadowed = bySeq.get(replacement.shadowed[0])
    if (!shadowed || shadowed.type !== event.type) continue
    out.push([replacement.shadowed[0], replacement.seq])
  }
  return out
}

/**
 * Index a single immutable history, including edits made outside a bracket.
 * Only a one-prompt rewrite can inherit its predecessor's turn. A compaction,
 * deletion, rerun or unrelated plugin replacement is not a human prompt, even
 * if it happens to replace exactly one user message. Never treat seq as offset.
 */
function indexEvents(events) {
  const bySeq = new Map()
  const turnOf = new Map()
  const prompts = new Set()
  let current
  for (const event of events) {
    bySeq.set(event.seq, event)
    if (event.type === 'turn/start') {
      current = event.data && event.data.turn
      turnOf.set(event.seq, current)
      continue
    }
    if (event.type === 'turn/end') {
      turnOf.set(event.seq, current)
      current = undefined
      continue
    }
    const data = event.data
    let turn = typeof data?.turn === 'number' ? data.turn : current
    if (event.type === 'user/message') {
      const source = data?.source
      const op = event.surfaceOp
      if (op?.op === 'replace') {
        const legacyEdit = source?.kind === 'plugin:dsh-edit-turn' || (source?.kind === 'plugin' && source.plugin === 'dsh-edit-turn')
        const humanEdit = source?.kind === 'user' || (legacyEdit && Array.isArray(data.content) &&
          data.content.some((part) => part && (part.type !== 'text' || /[^\s\u200b]/u.test(part.text ?? ''))))
        if (humanEdit && op.startSeq === op.endSeq && prompts.has(op.startSeq)) {
          turn = turnOf.get(op.startSeq)
          prompts.add(event.seq)
        }
      } else if (source?.kind === 'user') {
        prompts.add(event.seq)
      }
    }
    turnOf.set(event.seq, turn)
  }
  return { bySeq, turnOf, prompts }
}

export function turnIndex(events) {
  return indexEvents(events).turnOf
}

// Surface order, not append order, defines the window. Build once per state
// read or deletion request; never retain an index across writes or forks.
export function indexSnapshot(events, surfaceNodes) {
  const { bySeq, turnOf, prompts } = indexEvents(events)
  const nodeIndex = new Map()
  const turns = new Map()
  for (const [position, seq] of surfaceNodes.entries()) {
    nodeIndex.set(seq, position)
    const event = bySeq.get(seq)
    const turn = turnOf.get(seq)
    if (!event || event.type === 'system/message' || typeof turn !== 'number') continue
    let group = turns.get(turn)
    if (!group) {
      group = { members: [], replyStart: 0, steps: new Map() }
      turns.set(turn, group)
    }
    group.members.push(seq)
    if (position === 0 || prompts.has(seq)) group.replyStart = group.members.length
    if (event.type === 'assistant/message' || event.type === 'tool/result') {
      const step = event.data?.step
      if (event.data?.turn !== turn || typeof step !== 'number') continue
      if (!group.steps.has(step)) group.steps.set(step, [])
      group.steps.get(step).push(seq)
    }
  }
  return { bySeq, turnOf, prompts, nodeIndex, turns }
}

// Shared eligibility gate. Foreign rows require confirmation, not exclusion.
function canDeleteTurn(group, head) {
  return group !== undefined && group.members[0] !== head
}

/** The turn still awaiting its `turn/end`, or null when every turn closed. */
export function openTurn(events) {
  let open = null
  for (const event of events) {
    if (event.type === 'turn/start') open = event.data && event.data.turn
    else if (event.type === 'turn/end' && (open === null || event.data.turn === open)) open = null
  }
  return open
}

/** Whether an operation is in flight that will still write the surface. */
export function isBusy(events) {
  if (openTurn(events) !== null) return true
  let compaction = false
  for (const event of events) {
    if (event.type === 'compaction/start') compaction = true
    else if (event.type === 'compaction/end') compaction = false
  }
  return compaction
}

/** Planner rejection with a machine code the HTTP layer forwards verbatim. */
export class PlanError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'PlanError'
    this.code = code
  }
}

/**
 * Whether one event is this plugin's own empty deletion placeholder.
 * Placeholders are no-ops already removed from the context, so a later window
 * may shadow them again; any other foreign node keeps its veto.
 * @param event - raw session event.
 * @returns true for a user/message produced by this plugin.
 */
export function isOwnPlaceholder(event) {
  const data = event && event.data
  const source = data && (data.source || (data.message && data.message.source))
  return sourceOwnsPlugin(source)
}

/**
 * The nodes a planned window would swallow that belong to none of its members
 * and carry real content - a foreign node (another plugin's injected row, say)
 * that sits between the target's own nodes. Own placeholders and other plugins'
 * silent carriers are NOT foreign: they carry nothing the model or the
 * transcript can see, so retiring them costs nothing and must never make the
 * user confirm. A non-empty list does not refuse the plan; the route requires an
 * explicit `force` before it deletes these along with the target, and the client
 * turns that into a forced confirmation.
 * @param shadowed - the window's surface seqs, in order.
 * @param members - the seqs that legitimately belong to the target.
 * @param bySeq - seq -> event lookup.
 * @returns the foreign seqs, in window order.
 */
function foreignNodes(shadowed, members, bySeq) {
  const allowed = new Set(members)
  const out = []
  for (const seq of shadowed) {
    if (allowed.has(seq)) continue
    const event = bySeq.get(seq)
    if (isOwnPlaceholder(event) || isSilentPluginCarrier(event)) continue
    out.push(seq)
  }
  return out
}

/**
 * Turn one UI target into a canonical replacement range.
 *
 * Modes:
 *   - `message`: exactly the addressed user message (human prompt or injected
 *     context) — never a system prompt, never an assistant message;
 *   - `step`: the addressed step's assistant message plus every tool result
 *     that step produced, so a tool_use/tool_result pair never splits;
 *   - `reply`: every surface node of the addressed turn after its last human
 *     prompt (injected context, assistant steps, tool results), so the
 *     question survives while the whole answer attempt leaves the context;
 *   - `turn`: every surface node of the addressed turn - its prompt, injected
 *     context and whole reply - as one range (a whole-turn delete, no replay).
 *
 * The window is contiguous in surface order. Foreign nodes inside it must be
 * reported to the route for explicit confirmation before the write.
 *
 * @param events - complete contiguous raw event log.
 * @param surfaceNodes - current surface seqs in model order.
 * @param request - `{ mode, seq?, messageId?, turn? }`.
 * @returns `{ mode, targetSeq, startSeq, endSeq, shadowed, foreign, turn, step }`.
 * @throws {PlanError} with a stable code when the target cannot be planned.
 */
/**
 * 窗口里不能包含表面节点 0（system prompt 头）：宿主的 append 合同只允许
 * `system/message` 重写「恰好那一节点」，而我们的载体是一条无 turn 的
 * `user/message`，覆盖到头节点会被 `assertSystemHeadRewrite` 直接拒收。
 *
 * 所以把头节点从窗口里摘掉，窗口从下一个节点开始。整段都是头节点时拒绝。
 *
 * @param {number[]} shadowed - 表面节点 seq 的连续窗口。
 * @param {number} head - 表面节点 0 的 seq。
 * @returns {number[]} 去掉头节点后的窗口。
 */
function withoutHead(shadowed, head) {
  if (shadowed.length === 0 || shadowed[0] !== head) return shadowed
  const rest = shadowed.slice(1)
  if (rest.length === 0) throw new PlanError('not-deletable', 'the window would cover the system prompt head')
  return rest
}

export function planRange(events, surfaceNodes, request, index = indexSnapshot(events, surfaceNodes)) {
  const mode = request && request.mode
  const { bySeq, nodeIndex, turnOf, turns } = index

  const targetSeq = resolveTargetSeq(index, request, mode)
  if (targetSeq === undefined) throw new PlanError('not-deletable', 'target not found')
  if (!nodeIndex.has(targetSeq)) throw new PlanError('already-deleted', 'target is not on the current surface')
  const target = bySeq.get(targetSeq)
  if (!target) throw new PlanError('not-deletable', 'target event not found')

  // Surface node 0 is the system prompt head: the official append contract only
  // lets a system/message rewrite exactly that node, and no UI row targets it.
  if (targetSeq === surfaceNodes[0]) throw new PlanError('not-deletable', 'the system prompt head cannot be deleted')
  if (target.type === 'system/message') throw new PlanError('not-deletable', 'the system prompt cannot be deleted')

  if (mode === 'message') {
    if (target.type !== 'user/message') {
      throw new PlanError('not-deletable', 'only user messages can be removed on their own')
    }
    const turn = turnOf.get(targetSeq)
    return {
      mode,
      targetSeq,
      startSeq: targetSeq,
      endSeq: targetSeq,
      shadowed: [targetSeq],
      foreign: [],
      turn: typeof turn === 'number' ? turn : 0,
      step: 0,
    }
  }

  if (mode === 'step') {
    if (target.type !== 'assistant/message' && target.type !== 'tool/result') {
      throw new PlanError('not-deletable', 'step deletion requires an assistant message or a tool result')
    }
    const turn = target.data && target.data.turn
    const step = target.data && target.data.step
    if (typeof turn !== 'number' || typeof step !== 'number') {
      throw new PlanError('not-deletable', 'step deletion requires a closed step')
    }
    const members = turns.get(turn)?.steps.get(step)
    if (!members?.includes(targetSeq)) {
      throw new PlanError('already-deleted', 'this step is no longer on the surface')
    }
    const startIdx = nodeIndex.get(members[0])
    const endIdx = nodeIndex.get(members.at(-1))
    const shadowed = withoutHead(surfaceNodes.slice(startIdx, endIdx + 1), surfaceNodes[0])
    const foreign = foreignNodes(shadowed, members, bySeq)
    return {
      mode,
      targetSeq,
      startSeq: shadowed[0],
      endSeq: shadowed[shadowed.length - 1],
      shadowed,
      foreign,
      turn,
      step,
    }
  }

  if (mode === 'reply' || mode === 'turn') {
    const turn = turnOf.get(targetSeq)
    if (typeof turn !== 'number') throw new PlanError('not-deletable', 'the target does not belong to a turn')
    const group = turns.get(turn)
    if (!group) throw new PlanError('nothing-to-delete', 'the turn has no surface content left')
    if (mode === 'turn' && !canDeleteTurn(group, surfaceNodes[0])) {
      throw new PlanError('not-deletable', 'the window would cover the system prompt head')
    }
    const members = mode === 'reply' ? group.members.slice(group.replyStart) : group.members
    if (members.length === 0) throw new PlanError('nothing-to-delete', 'the turn has no reply content left')
    const startIdx = nodeIndex.get(members[0])
    const endIdx = nodeIndex.get(members[members.length - 1])
    const shadowed = surfaceNodes.slice(startIdx, endIdx + 1)
    const foreign = foreignNodes(shadowed, members, bySeq)
    const closing = bySeq.get(members[members.length - 1])
    const step = closing && closing.type === 'assistant/message' && typeof closing.data.step === 'number' ? closing.data.step : 0
    return {
      mode,
      targetSeq,
      startSeq: shadowed[0],
      endSeq: shadowed[shadowed.length - 1],
      shadowed,
      foreign,
      turn,
      step,
    }
  }

  throw new PlanError('not-deletable', `unsupported mode ${String(mode)}`)
}

/**
 * Plan several UI targets into the fewest disjoint surface windows.
 *
 * A multi-select delete is not N independent deletes. Two selected rows can
 * share one window (a step inside a reply, a message inside its turn), and
 * deleting the first would make the second's anchors stale before it is even
 * attempted. Every target is therefore planned against the SAME pre-delete
 * surface, the windows are sorted by surface position, and neighbours —
 * overlapping or directly adjacent — are fused into one replacement. Fusing
 * only neighbours keeps the union exact: no node is swallowed that was not
 * already inside one of the parts, so the foreign report stays the one the
 * single-target path would have produced.
 *
 * @param events - complete contiguous raw event log.
 * @param surfaceNodes - current surface seqs in model order.
 * @param targets - array of `{ mode, seq?, messageId?, turn? }`.
 * @returns one plan per fused window, in surface order. `mode` is the single
 *   part's mode when nothing was fused and `batch` otherwise; `parts` names the
 *   targets the window covers.
 * @throws {PlanError} when any target cannot be planned.
 */
export function planBatch(events, surfaceNodes, targets, index = indexSnapshot(events, surfaceNodes)) {
  if (!Array.isArray(targets) || targets.length === 0) {
    throw new PlanError('invalid', 'targets must be a non-empty array')
  }
  const { nodeIndex } = index
  const plans = []
  const seen = new Set()
  for (const request of targets) {
    if (!request || typeof request !== 'object') throw new PlanError('invalid', 'every target must be an object')
    const key = [request.mode, request.seq, request.turn, request.messageId].join('|')
    if (seen.has(key)) continue
    seen.add(key)
    const plan = planRange(events, surfaceNodes, request, index)
    plans.push({ plan, startIdx: nodeIndex.get(plan.startSeq), endIdx: nodeIndex.get(plan.endSeq) })
  }
  plans.sort((a, b) => a.startIdx - b.startIdx || a.endIdx - b.endIdx)
  const groups = []
  for (const item of plans) {
    const last = groups[groups.length - 1]
    if (last !== undefined && item.startIdx <= last.endIdx + 1) {
      last.endIdx = Math.max(last.endIdx, item.endIdx)
      last.parts.push(item.plan)
      continue
    }
    groups.push({ startIdx: item.startIdx, endIdx: item.endIdx, parts: [item.plan] })
  }
  return groups.map((group) => {
    const shadowed = surfaceNodes.slice(group.startIdx, group.endIdx + 1)
    // A foreign node inside one window is not selected unless another part
    // explicitly owns it. Unioning the shadowed ranges would erase that veto.
    const members = new Set()
    for (const plan of group.parts) {
      const unrelated = new Set(plan.foreign)
      for (const seq of plan.shadowed) if (!unrelated.has(seq)) members.add(seq)
    }
    const foreign = shadowed.filter((seq) => !members.has(seq))
    const first = group.parts[0]
    return {
      mode: group.parts.length === 1 ? first.mode : 'batch',
      targetSeq: first.targetSeq,
      startSeq: shadowed[0],
      endSeq: shadowed[shadowed.length - 1],
      shadowed,
      foreign,
      turn: first.turn,
      step: first.step,
      parts: group.parts.map((plan) => ({ mode: plan.mode, targetSeq: plan.targetSeq })),
    }
  })
}

// --- target resolution -------------------------------------------------------

/**
 * Resolve the event one request addresses, shared by every mode.
 *
 * `seq` is the durable address the browser half reads off the official
 * `data-chat-flow-*` anchors; `messageId` is what the official
 * assistant-actions slot hands over; `turn` is the fallback for rows that only
 * carry a turn number (the process/disclosure row). A turn address binds to the
 * LAST surface node of that turn, which is the node whose removal covers the
 * whole attempt.
 *
 * @param index - index of the planning snapshot.
 * @param request - `{ seq?, messageId?, turn? }`.
 * @param mode - calling mode; only the turn-addressed modes use `turn`.
 * @returns the target seq, or undefined when nothing matches.
 */
function resolveTargetSeq(index, request, mode) {
  let targetSeq = typeof request.seq === 'number' ? request.seq : undefined
  if (targetSeq === undefined && typeof request.messageId === 'string' && request.messageId !== '') {
    // Use the first occurrence in the full log, preserving stale-id rejection.
    if (!index.messageIds) {
      index.messageIds = new Map()
      for (const event of index.bySeq.values()) {
        const id = messageIdOf(event)
        if (id && !index.messageIds.has(id)) index.messageIds.set(id, event.seq)
      }
    }
    targetSeq = index.messageIds.get(request.messageId)
  }
  if (targetSeq === undefined && (mode === 'reply' || mode === 'turn') && typeof request.turn === 'number') {
    targetSeq = index.turns.get(request.turn)?.members.at(-1)
  }
  return targetSeq
}

/**
 * Whether one event is a plugin silent carrier rather than conversation
 * content.
 *
 * The ecosystem convention (dsh-rerun-turn's README, shared by this plugin):
 * a `user/message` whose source kind starts with `plugin:` and whose content is
 * EMPTY is a bookkeeping carrier - every shipped adapter drops it before the
 * request, so it carries no model-visible content. Such a node standing inside
 * a window may be retired without a copy.
 *
 * @param event - raw session event.
 * @returns true for a silent plugin carrier.
 */
export function isSilentPluginCarrier(event) {
  if (!event || event.type !== 'user/message') return false
  const data = event.data
  if (!data || typeof data !== 'object') return false
  const source = data.source
  if (!source || typeof source.kind !== 'string' || !source.kind.startsWith('plugin:')) return false
  return Array.isArray(data.content) && data.content.length === 0
}

/**
 * The live human-prompt seqs a whole-turn delete would accept right now.
 *
 * This is the ADVERTISEMENT the state route publishes so a row only offers the
 * action the host will actually accept. Share the planner's eligibility gate,
 * but materialize and check foreign rows only when planning the actual window.
 *
 * @param events - complete contiguous raw event log.
 * @param surfaceNodes - current surface seqs in model order.
 * @returns the deletable prompt seqs, in surface order.
 */
export function turnableSeqs(events, surfaceNodes, index = indexSnapshot(events, surfaceNodes)) {
  const { turns, turnOf, prompts } = index
  return surfaceNodes.filter((seq) => prompts.has(seq) && canDeleteTurn(turns.get(turnOf.get(seq)), surfaceNodes[0]))
}
