import { normalizedRoster } from '../graph-state.ts'
import { CIRCUIT_LIMIT } from '../protocol.ts'
import type { BoardPost, RosterMember, Snapshot } from '../protocol.ts'
import {
  buildBoardThreads,
  buildDispatchGroups,
  hasSliceLiveRunEvidence,
  isBroadcastHandle,
  isHandoffWithPrefix,
  isMainHandle,
  isSliceCircuitOpen,
  newestBoard,
  pickPrimarySituation,
  resolveEffectiveTaskState,
  resolveSliceReviewJudgment
} from './format.ts'
import type { BoardThread, BoardThreadNode, DispatchGroup, TaskStateKind } from './format.ts'

export const KEY_THREAD_LIMIT = 6
export const HEALTHY_THREAD_NODE_CAP = 5
export const BLOCKED_THREAD_NODE_CAP = 12

export type KeyHandoffPlan = {
  posts: BoardPost[]
  nodePosts: BoardPost[]
  threads: BoardThread[]
  attachedByPostId: Map<string, BoardPost[]>
  foldedByThreadKey: Map<string, number>
  priorityByThreadKey: Map<string, number>
  hiddenThreadCount: number
  hiddenCompletedCount: number
}

function isCircuitTriggerPost(post: BoardPost): boolean {
  return post.kind === 'review' &&
    post.round !== null &&
    post.round >= CIRCUIT_LIMIT &&
    (post.type.trim().toUpperCase() === 'REJECTED' || post.outcome?.trim().toUpperCase() === 'FAIL')
}

function isUnlockPost(post: BoardPost): boolean {
  return post.kind === 'unlock' || /^CIRCUIT_(UNLOCK|ACK)$/i.test(post.type.trim())
}

function isSettledReviewPost(post: BoardPost): boolean {
  return post.kind === 'review' && post.type.trim().toUpperCase() !== 'STARTED'
}

type ProtectionTier = 0 | 1 | 2 | 3

type KeyThreadContext = {
  snapshot: Snapshot
  roster: readonly RosterMember[]
  dispatchGroups: readonly DispatchGroup[]
  effectiveTaskKind: ReadonlyMap<string, TaskStateKind>
  priorTaskIds: ReadonlySet<string>
  situationPostId: string | null
}

type KeyThreadCandidates = {
  keptIds: Set<string>
  attachedByHostId: Map<string, BoardPost[]>
}

type KeyThreadStage1 = KeyThreadCandidates & {
  nodes: readonly BoardThreadNode[]
  priority: 0 | 1 | 2
  cap: number
  rootId: string | null
  nodeTier: ReadonlyMap<string, ProtectionTier>
  initialCandidateCount: number
  foldedPriorAttempts: number
}

export function compactKeyThreadStage1(thread: BoardThread, context: KeyThreadContext): KeyThreadStage1 {
  const { snapshot, roster, dispatchGroups, effectiveTaskKind, priorTaskIds, situationPostId } = context
  const nodes = thread.nodes
  const nodeById = new Map(nodes.map((n) => [n.post.id, n]))
  const openQSet = new Set(thread.openQuestionIds)
  const threadTaskIds = new Set(nodes.map((n) => n.post.taskId).filter((id): id is string => Boolean(id)))
  const threadGroups = dispatchGroups.filter((g) =>
    (thread.sliceKey !== null && g.sliceKey === thread.sliceKey) ||
    g.taskIds.some((id) => threadTaskIds.has(id))
  )

  const ownedSlice = thread.slice
  const ownedJudgment = ownedSlice ? resolveSliceReviewJudgment(ownedSlice) : null
  const ownedSliceBlocked = Boolean(
    ownedSlice && (
      isSliceCircuitOpen(ownedSlice) ||
      ownedJudgment?.kind === 'settled-fail' ||
      ownedJudgment?.kind === 'unsettled-fail' ||
      ownedSlice.verify === 'fail' ||
      ownedSlice.verify === 'invalid'
    )
  )
  const handoffPosts = nodes
    .map((n) => n.post)
    .filter((p) => p.kind === 'inbox' && /^handoff$/i.test(p.type))
    .sort((a, b) => a.at - b.at || (a.sequence ?? 0) - (b.sequence ?? 0))
  const latestHandoff = handoffPosts.at(-1) ?? null
  const latestHandoffBlocked = Boolean(latestHandoff && isHandoffWithPrefix(latestHandoff, /^\[ci-blocked\]/i))

  const isPriorPost = (p: BoardPost): boolean => Boolean(p.taskId && priorTaskIds.has(p.taskId))

  const hasCurrentAttemptBlocker = nodes.some(({ post }) => {
    if (post.kind !== 'inbox' || isPriorPost(post)) return false
    const tKind = post.taskId ? effectiveTaskKind.get(post.taskId) : undefined
    if (tKind === 'superseded' || tKind === 'archived-failed' || tKind === 'reported' || tKind === 'cancelled') {
      return false
    }
    if (/^escalation$/i.test(post.type)) {
      return openQSet.has(post.id) || tKind === 'blocked'
    }
    if (/^worker_done$/i.test(post.type) && /^(fail|failed|blocked|rejected)$/i.test(post.outcome ?? '')) {
      return true
    }
    return false
  })

  const isBlocked = Boolean(
    ownedSliceBlocked ||
    threadGroups.some((g) => g.badge.palette === 'circuit' || g.badge.palette === 'danger') ||
    thread.openQuestionIds.length > 0 ||
    hasCurrentAttemptBlocker ||
    latestHandoffBlocked
  )

  const isActive = !isBlocked && Boolean(
    threadGroups.some((g) => g.badge.palette === 'active' || g.executionBadge.palette === 'active') ||
    (ownedSlice && hasSliceLiveRunEvidence(snapshot, ownedSlice, roster))
  )

  const priority = isBlocked ? 0 : isActive ? 1 : 2

  const settledRoundsBySlice = new Map<string, { rounds: Set<number>; maxRound: number; maxAt: number }>()
  for (const { post } of nodes) {
    if (!isSettledReviewPost(post)) continue
    const sk = post.sliceKey ?? '__default__'
    let entry = settledRoundsBySlice.get(sk)
    if (!entry) {
      entry = { rounds: new Set(), maxRound: -1, maxAt: -Infinity }
      settledRoundsBySlice.set(sk, entry)
    }
    if (post.round !== null) {
      entry.rounds.add(post.round)
      if (post.round > entry.maxRound) entry.maxRound = post.round
    }
    if (post.at > entry.maxAt) entry.maxAt = post.at
  }

  const isPrunedStarted = (post: BoardPost): boolean => {
    if (post.kind !== 'review' || post.type.trim().toUpperCase() !== 'STARTED') return false
    const sk = post.sliceKey ?? '__default__'
    const settled = settledRoundsBySlice.get(sk)
    if (!settled) return false
    if (post.round !== null && (settled.rounds.has(post.round) || settled.maxRound >= post.round)) return true
    return settled.maxAt >= post.at
  }

  const keptIds = new Set<string>()
  const nodeTier = new Map<string, ProtectionTier>()
  const prunedPriorTasks = new Set<string>()

  const keep = (id: string, tier: ProtectionTier = 0) => {
    keptIds.add(id)
    const prev = nodeTier.get(id) ?? -1
    if (tier > prev) nodeTier.set(id, tier)
  }

  for (const { post } of nodes) {
    if (openQSet.has(post.id)) keep(post.id, 3)
  }

  const answeredQaPairs: Array<{ questionId: string; replyIds: string[]; at: number; sequence: number }> = []
  for (const node of nodes) {
    const { post } = node
    if (post.kind !== 'inbox') continue
    if (!isBlocked && isPriorPost(post)) {
      if (/^(dispatch|assignment|worker_start|worker_done|escalation)$/i.test(post.type) && post.taskId) {
        prunedPriorTasks.add(post.taskId)
      }
      continue
    }
    if (/^(question|ask)$/i.test(post.type)) {
      const replies = nodes
        .filter((n) => n.parentId === post.id && /^reply$/i.test(n.post.type) && (isBlocked || !isPriorPost(n.post)))
        .sort((a, b) => a.post.at - b.post.at || (a.post.sequence ?? 0) - (b.post.sequence ?? 0))
      if (replies.length > 0) {
        const qaTier: 0 | 1 = isPriorPost(post) ? 0 : 1
        keep(post.id, qaTier)
        for (const r of replies) keep(r.post.id, isPriorPost(r.post) ? 0 : qaTier)
        answeredQaPairs.push({
          questionId: post.id,
          replyIds: replies.map((r) => r.post.id),
          at: post.at,
          sequence: post.sequence ?? 0
        })
      }
    }
  }
  answeredQaPairs.sort((a, b) => a.at - b.at || a.sequence - b.sequence)

  const inboxNodes = nodes.filter(({ post }) => post.kind === 'inbox')
  const currentInbox = isBlocked ? inboxNodes : inboxNodes.filter(({ post }) => !isPriorPost(post))
  const canonicalRootNode = nodes.find((n) => n.depth === 0) ?? null
  const rootWasPrunedPrior = Boolean(canonicalRootNode && !isBlocked && isPriorPost(canonicalRootNode.post))
  const promotedRootId = rootWasPrunedPrior
    ? [...currentInbox]
        .map((n) => n.post)
        .sort((a, b) => a.at - b.at || (a.sequence ?? 0) - (b.sequence ?? 0))
        .find((p) => isMainHandle(p.from) && /^(dispatch|assignment|worker_start)/i.test(p.type))?.id ?? null
    : null
  const latestDonePosts: BoardPost[] = []
  const nonRootInitiatorPairs: Array<{ initiatorId: string; doneId: string; at: number; sequence: number }> = []
  const byTaskScope = new Map<string, BoardPost[]>()
  for (const { post } of currentInbox) {
    const scopeKey = post.taskId ?? post.dispatchId ?? '__thread__'
    const list = byTaskScope.get(scopeKey)
    if (list) list.push(post)
    else byTaskScope.set(scopeKey, [post])
  }
  for (const scopePosts of byTaskScope.values()) {
    const chronological = [...scopePosts].sort((a, b) => a.at - b.at || (a.sequence ?? 0) - (b.sequence ?? 0))
    const initiator = chronological.find((p) => /^(dispatch|assignment|worker_start)/i.test(p.type))
    const isRootNode = Boolean(
      initiator && (nodeById.get(initiator.id)?.depth === 0 || initiator.id === promotedRootId)
    )
    if (initiator) {
      keep(initiator.id, isRootNode ? 3 : 0)
    }
    const donePosts = chronological.filter((p) => /^worker_done$/i.test(p.type))
    const latestDone = donePosts.at(-1)
    if (latestDone) {
      keep(latestDone.id, 2)
      latestDonePosts.push(latestDone)
      if (initiator && !isRootNode) {
        nonRootInitiatorPairs.push({
          initiatorId: initiator.id,
          doneId: latestDone.id,
          at: initiator.at,
          sequence: initiator.sequence ?? 0
        })
      }
    }
    if (isBlocked) {
      for (const p of chronological) {
        if (/^escalation$/i.test(p.type)) keep(p.id, 0)
        if (/^worker_done$/i.test(p.type) && /^(fail|failed|blocked|rejected)$/i.test(p.outcome ?? '')) {
          keep(p.id, 0)
        }
      }
    }
  }
  const latestDoneIds = latestDonePosts
    .sort((a, b) => a.at - b.at || (a.sequence ?? 0) - (b.sequence ?? 0))
    .map((p) => p.id)
  nonRootInitiatorPairs.sort((a, b) => a.at - b.at || a.sequence - b.sequence)

  const triadMerges: Array<{ triggerId: string | null; unlockId: string; afterId: string | null; latestRevId: string | null }> = []
  let latestThreadReviewId: string | null = null
  let latestThreadReviewAt = -Infinity
  const reviewsBySlice = new Map<string, BoardPost[]>()
  for (const { post } of nodes) {
    if (post.kind !== 'review' && post.kind !== 'unlock') continue
    if (isPrunedStarted(post)) continue
    const sk = post.sliceKey ?? '__default__'
    const list = reviewsBySlice.get(sk)
    if (list) list.push(post)
    else reviewsBySlice.set(sk, [post])
  }
  for (const slicePosts of reviewsBySlice.values()) {
    const chronological = [...slicePosts].sort(
      (a, b) => a.at - b.at || (a.round ?? -1) - (b.round ?? -1) || a.id.localeCompare(b.id)
    )
    const latestRev = chronological.at(-1)
    if (latestRev) {
      keep(latestRev.id, 2)
      if (latestRev.at >= latestThreadReviewAt) {
        latestThreadReviewAt = latestRev.at
        latestThreadReviewId = latestRev.id
      }
    }

    const unlocks = chronological.filter(isUnlockPost)
    if (unlocks.length > 0) {
      const latestUnlock = unlocks.at(-1)!
      const unlockIdx = chronological.indexOf(latestUnlock)
      keep(latestUnlock.id, 2)
      const triggerBefore = [...chronological.slice(0, unlockIdx)].reverse().find(isCircuitTriggerPost) ??
        [...chronological.slice(0, unlockIdx)].reverse().find(
          (p) => p.kind === 'review' && (p.type.trim().toUpperCase() === 'REJECTED' || p.outcome?.trim().toUpperCase() === 'FAIL')
        )
      if (triggerBefore) keep(triggerBefore.id, 2)
      const latestAfterUnlock = [...chronological.slice(unlockIdx + 1)].reverse().find((p) => p.kind === 'review')
      if (latestAfterUnlock) keep(latestAfterUnlock.id, 2)
      triadMerges.push({
        triggerId: triggerBefore?.id ?? null,
        unlockId: latestUnlock.id,
        afterId: latestAfterUnlock?.id ?? null,
        latestRevId: latestRev?.id ?? null
      })
    } else {
      const latestTrigger = [...chronological].reverse().find(isCircuitTriggerPost)
      if (latestTrigger) keep(latestTrigger.id, 2)
    }

    if (isBlocked) {
      for (const unlockPost of unlocks) keep(unlockPost.id, 0)
      const failedReviews = chronological.filter(
        (p) => p.kind === 'review' && (p.type.trim().toUpperCase() === 'REJECTED' || p.outcome?.trim().toUpperCase() === 'FAIL')
      )
      for (const failPost of failedReviews) {
        keep(failPost.id, 0)
      }
    }
  }

  if (latestHandoff) keep(latestHandoff.id, 2)
  const latestReadyHandoff = [...handoffPosts].reverse().find((p) => isHandoffWithPrefix(p, /^\[ready\]/i))
  if (latestReadyHandoff) keep(latestReadyHandoff.id, !isBlocked || latestReadyHandoff === latestHandoff ? 2 : 0)
  const latestBlockedHandoff = [...handoffPosts].reverse().find((p) => isHandoffWithPrefix(p, /^\[ci-blocked\]/i))
  if (latestBlockedHandoff) keep(latestBlockedHandoff.id, isBlocked ? 2 : 0)

  if (situationPostId && nodeById.has(situationPostId)) {
    keep(situationPostId, 2)
  }

  for (const id of [...keptIds]) {
    let cur = nodeById.get(id)
    while (cur && cur.parentId) {
      const parent = nodeById.get(cur.parentId)
      if (!parent) break
      if (!isBlocked && isPriorPost(parent.post)) break
      if (isPrunedStarted(parent.post)) break
      keep(parent.post.id, parent.depth === 0 ? 3 : 0)
      cur = parent
    }
  }

  const attachedByHostId = new Map<string, BoardPost[]>()
  const cap = isBlocked ? BLOCKED_THREAD_NODE_CAP : HEALTHY_THREAD_NODE_CAP
  const initialCandidateCount = keptIds.size
  const rootId = canonicalRootNode && keptIds.has(canonicalRootNode.post.id)
    ? canonicalRootNode.post.id
    : promotedRootId && keptIds.has(promotedRootId)
      ? promotedRootId
      : null
  const hasKeptChild = (id: string): boolean =>
    nodes.some((n) => n.parentId === id && keptIds.has(n.post.id))

  if (keptIds.size > cap) {
    const attachCompanion = (hostId: string | null, companionId: string | null): boolean => {
      if (!hostId || !companionId || hostId === companionId) return false
      if (!keptIds.has(hostId) || !keptIds.has(companionId)) return false
      if (companionId === rootId || hasKeptChild(companionId)) return false
      const companionNode = nodeById.get(companionId)
      if (!companionNode) return false
      const carried = attachedByHostId.get(companionId) ?? []
      attachedByHostId.delete(companionId)
      const existing = attachedByHostId.get(hostId) ?? []
      const merged = [...existing, companionNode.post, ...carried].sort(
        (a, b) => a.at - b.at || (a.sequence ?? 0) - (b.sequence ?? 0) || a.id.localeCompare(b.id)
      )
      attachedByHostId.set(hostId, merged)
      keptIds.delete(companionId)
      return true
    }

    for (const pair of answeredQaPairs) {
      if (keptIds.size <= cap) break
      for (const replyId of pair.replyIds) {
        if (keptIds.size <= cap) break
        attachCompanion(pair.questionId, replyId)
      }
    }

    for (const triad of triadMerges) {
      if (keptIds.size <= cap) break
      if (!attachCompanion(triad.triggerId, triad.unlockId)) {
        attachCompanion(triad.afterId ?? triad.latestRevId, triad.unlockId)
      }
    }

    if (latestHandoff) {
      for (const h of handoffPosts) {
        if (keptIds.size <= cap) break
        if (h.id !== latestHandoff.id) attachCompanion(latestHandoff.id, h.id)
      }
    }

    const doneHost = !isBlocked
      ? (latestHandoff && keptIds.has(latestHandoff.id) ? latestHandoff.id : null) ??
        (latestThreadReviewId && keptIds.has(latestThreadReviewId) ? latestThreadReviewId : null)
      : null
    if (doneHost) {
      for (const doneId of latestDoneIds) {
        if (keptIds.size <= cap) break
        attachCompanion(doneHost, doneId)
      }
    }

    const attachCircuitTriggers = () => {
      for (const { afterId, latestRevId, triggerId } of triadMerges) {
        if (keptIds.size <= cap) break
        attachCompanion(afterId ?? latestRevId, triggerId)
      }
    }
    attachCircuitTriggers()

    if (keptIds.size > cap) {
      const keptQuestionIds = answeredQaPairs
        .map((pair) => pair.questionId)
        .filter((id) => keptIds.has(id))
      if (keptQuestionIds.length > 1) {
        const latestQuestionId = keptQuestionIds.at(-1)!
        for (const olderQuestionId of keptQuestionIds.slice(0, -1)) {
          if (keptIds.size <= cap) break
          attachCompanion(latestQuestionId, olderQuestionId)
        }
      }
    }

    for (const pair of nonRootInitiatorPairs) {
      if (keptIds.size <= cap) break
      const hostId = keptIds.has(pair.doneId) ? pair.doneId : doneHost
      attachCompanion(hostId, pair.initiatorId)
    }

    attachCircuitTriggers()
  }

  return {
    nodes,
    priority,
    cap,
    rootId,
    nodeTier,
    initialCandidateCount,
    keptIds,
    attachedByHostId,
    foldedPriorAttempts: isBlocked ? 0 : prunedPriorTasks.size
  }
}

export function evictKeyThreadStage2(stage: KeyThreadStage1): KeyThreadCandidates {
  if (stage.keptIds.size <= stage.cap) return stage

  const { nodes, cap, rootId, nodeTier } = stage
  const keptIds = new Set(stage.keptIds)
  const attachedByHostId = new Map(stage.attachedByHostId)
  const candidates = nodes
    .filter(({ post }) => post.id !== rootId && keptIds.has(post.id))
    .sort((a, b) =>
      (nodeTier.get(a.post.id) ?? 0) - (nodeTier.get(b.post.id) ?? 0) ||
      a.post.at - b.post.at ||
      (a.post.sequence ?? 0) - (b.post.sequence ?? 0)
    )
  while (keptIds.size > cap) {
    const victim = candidates.find(({ post }) =>
      keptIds.has(post.id) && !nodes.some((n) => n.parentId === post.id && keptIds.has(n.post.id))
    )
    if (!victim) break
    keptIds.delete(victim.post.id)
    attachedByHostId.delete(victim.post.id)
  }

  return { keptIds, attachedByHostId }
}

export function buildKeyHandoffPlan(snapshot: Snapshot): KeyHandoffPlan {
  const allPosts = newestBoard(snapshot)
  const emptyPlan: KeyHandoffPlan = {
    posts: [],
    nodePosts: [],
    threads: [],
    attachedByPostId: new Map(),
    foldedByThreadKey: new Map(),
    priorityByThreadKey: new Map(),
    hiddenThreadCount: 0,
    hiddenCompletedCount: 0
  }
  if (!allPosts.length) return emptyPlan

  const roster = normalizedRoster(snapshot)
  const canonicalThreads = buildBoardThreads(snapshot, allPosts, roster)
  const dispatchGroups = buildDispatchGroups(snapshot)
  const situationPostId = pickPrimarySituation(snapshot, snapshot.at ?? 0).postId
  const effectiveTaskKind = new Map(
    snapshot.tasks.map((t) => [t.id, resolveEffectiveTaskState(t, snapshot.tasks, roster, snapshot.slices).kind])
  )

  const priorTaskIds = new Set<string>()
  for (const group of dispatchGroups) {
    for (const prior of group.priorAttempts) priorTaskIds.add(prior.task.id)
  }

  type ScoredThread = {
    thread: BoardThread
    priority: number
    keptIds: Set<string>
    attachedByHostId: Map<string, BoardPost[]>
    foldedPriorAttempts: number
    latestAt: number
    latestSequence: number
  }

  const scoredThreads: ScoredThread[] = []

  for (const thread of canonicalThreads) {
    if (thread.key.startsWith('singleton:')) {
      const single = thread.nodes[0]?.post
      if (!single) continue
      const isBroadcast = single.kind === 'inbox' && isBroadcastHandle(single.to)
      const isPlainChat = single.kind === 'inbox' && /^(message|reply)$/i.test(single.type)
      const keepSingle = single.id === situationPostId ||
        single.kind === 'review' ||
        single.kind === 'unlock' ||
        (!isBroadcast && !isPlainChat && /^(handoff|question|ask|escalation|worker_done)$/i.test(single.type))
      if (!keepSingle) continue
      const isBlockedSingle = single.kind === 'inbox' &&
        (/^(escalation)$/i.test(single.type) ||
          (/^handoff$/i.test(single.type) && isHandoffWithPrefix(single, /^\[ci-blocked\]/i)) ||
          thread.openQuestionIds.includes(single.id))
      scoredThreads.push({
        thread,
        priority: isBlockedSingle ? 0 : 2,
        keptIds: new Set([single.id]),
        attachedByHostId: new Map(),
        foldedPriorAttempts: 0,
        latestAt: single.at,
        latestSequence: single.sequence ?? -1
      })
      continue
    }

    const stage1 = compactKeyThreadStage1(thread, {
      snapshot, roster, dispatchGroups, effectiveTaskKind, priorTaskIds, situationPostId
    })
    const { keptIds, attachedByHostId } = evictKeyThreadStage2(stage1)
    if (keptIds.size === 0) continue

    const keptList = [
      ...thread.nodes.filter((n) => keptIds.has(n.post.id)).map((n) => n.post),
      ...[...attachedByHostId.values()].flat()
    ]
    const keptLatestAt = keptList.reduce((max, p) => Math.max(max, p.at), -Infinity)
    const keptLatestSeq = keptList.reduce((max, p) => Math.max(max, p.sequence ?? -1), -1)

    scoredThreads.push({
      thread,
      priority: stage1.priority,
      keptIds,
      attachedByHostId,
      foldedPriorAttempts: stage1.foldedPriorAttempts,
      latestAt: keptLatestAt,
      latestSequence: keptLatestSeq
    })
  }

  scoredThreads.sort(
    (a, b) =>
      a.priority - b.priority ||
      b.latestAt - a.latestAt ||
      b.latestSequence - a.latestSequence ||
      a.thread.key.localeCompare(b.thread.key)
  )

  const shown = scoredThreads.slice(0, KEY_THREAD_LIMIT)
  const hidden = scoredThreads.slice(KEY_THREAD_LIMIT)
  const shownNodeIds = new Set<string>()
  const shownAllIds = new Set<string>()
  const attachedByPostId = new Map<string, BoardPost[]>()
  const foldedByThreadKey = new Map<string, number>()
  const priorityByThreadKey = new Map<string, number>()

  for (const item of shown) {
    for (const id of item.keptIds) {
      shownNodeIds.add(id)
      shownAllIds.add(id)
    }
    for (const [hostId, list] of item.attachedByHostId) {
      if (!shownNodeIds.has(hostId) || !list.length) continue
      attachedByPostId.set(hostId, list)
      for (const att of list) shownAllIds.add(att.id)
    }
    if (item.foldedPriorAttempts > 0) foldedByThreadKey.set(item.thread.key, item.foldedPriorAttempts)
    priorityByThreadKey.set(item.thread.key, item.priority)
  }

  const nodePosts = allPosts.filter((p) => shownNodeIds.has(p.id))
  const keptPosts = allPosts.filter((p) => shownAllIds.has(p.id))
  const rebuiltThreads = buildBoardThreads(snapshot, nodePosts, roster).map((t) => {
    let latestAt = t.latestAt
    let latestSequence = t.latestSequence
    const nodes = t.nodes.map((node) => {
      const attached = attachedByPostId.get(node.post.id)
      if (!attached?.length) return node
      for (const att of attached) {
        if (att.at > latestAt) latestAt = att.at
        if ((att.sequence ?? -1) > latestSequence) latestSequence = att.sequence ?? -1
      }
      return { ...node, attachedPosts: attached }
    })
    return {
      ...t,
      latestAt,
      latestSequence,
      foldedPriorAttempts: foldedByThreadKey.get(t.key) ?? 0,
      nodes
    }
  })
  rebuiltThreads.sort(
    (a, b) =>
      (priorityByThreadKey.get(a.key) ?? 2) - (priorityByThreadKey.get(b.key) ?? 2) ||
      b.latestAt - a.latestAt ||
      b.latestSequence - a.latestSequence ||
      a.key.localeCompare(b.key)
  )

  return {
    posts: keptPosts,
    nodePosts,
    threads: rebuiltThreads,
    attachedByPostId,
    foldedByThreadKey,
    priorityByThreadKey,
    hiddenThreadCount: hidden.length,
    hiddenCompletedCount: hidden.filter((item) => item.priority === 2).length
  }
}

export function pickKeyHandoffs(snapshot: Snapshot, limit?: number): BoardPost[] {
  const plan = buildKeyHandoffPlan(snapshot)
  if (limit === undefined) return plan.posts
  return limit <= 0 ? [] : plan.posts.slice(0, limit)
}
