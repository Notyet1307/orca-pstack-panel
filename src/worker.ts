import { createHmac, randomBytes } from 'node:crypto'
import { join } from 'node:path'
import type { HostResult } from 'orca/host'
import type { OrcaWorkerApi, PanelRequestContext } from 'orca/worker'
import { CANVAS_PATH, ensureCanvasPointer } from './canvas.ts'
import { createApplicabilityReader, createRouteReader } from './kit.ts'
import type { ReadApplicability, ReadRoutes } from './kit.ts'
import { boundReportPath, commits, healthStatus, parseMetrics, readEvidence, safeLabel } from './evidence.ts'
import { attachWatchers, CACHE, canonicalDirectory, gitCheckout, gitHash, HOME, ignoreReposPath, isPstackProject, json, limitCli, readCli, readFile, readHead, readIgnoredProjects, VERIFY_RUNS, within } from './local.ts'
import type { DispatchIdentity, ReadCli, WatchTarget } from './local.ts'
import { memberModel, modelSettings } from './model-evidence.ts'
import { agentState, githubRepository, matchesAgent, readOrchestration, readWorkerEvidence, sessionUuid, taskRole, watchPrReadiness, workerDetailTargets } from './orchestration.ts'
import type { MemberObservation, Orchestration, RunObservation, WorkerDetail } from './orchestration.ts'
import { asRecord, CANVAS, CANVAS_INTENT_TTL, CIRCUIT_UNLOCK_LIMIT, CI_UNCONFIRMED_LABEL, emptyEvidence, emptySnapshot, isSwarmSurface, localAcceptanceGaps, OPEN_CANVAS, recordList, RETRY_PAUSED_LABEL, timestamp, unlockQuotaAvailable } from './protocol.ts'
import type { Alert, AlertKind, CanvasIntent, CanvasNavigation, ExternalAlert, FocusResult, Member, PostDetail, ProjectDecision, ReportRef, RunScope, Slice, Snapshot, TimelineEvent } from './protocol.ts'
import { redactText } from './redaction.ts'
import type { RouteAuthor } from './routes.ts'
import { createUnlockRunner, registerUnlock, unlockAudit, unlockMetrics } from './unlock.ts'
import type { UnlockRunner, UnlockTarget } from './unlock.ts'
import { canConfirmMerge, isCurrentDeliveryMerged } from './views/format.ts'
import { deliveryIndex, isLinkedToDeliveryPr, prEvent, scopeDeliveryPr } from './views/delivery-state.ts'
import { readInbox, rosterKey, swarmView, taskKey, watchPrHandoff } from './swarm.ts'
import { applyDeliveryReceptions, readDeliveryHistory, readDeliverySources } from './deliveries.ts'
import type { DeliverySources } from './deliveries.ts'
import type { InboxPostSource, InboxRead, WorktreeView } from './swarm.ts'

type ProjectRow = { id: string; name: string; path: string }

type Jump = { workspaceId: string; terminalId?: string }
type ReportTarget = { root: string; primary: string; projectId: string; workspaceId: string; ref: ReportRef }
type Inventory = { id: string; workspaceId: string; identity: string | null; path: string; head: string | null;
  displayName: unknown; isMainWorktree: boolean; managed: boolean; botManaged: boolean;
  active: boolean; coordinator: boolean; comment: unknown; linkedPR: unknown; inReview: boolean }
type AlertCoverage = { gate1: boolean; gate2: boolean; circuit: boolean }
type TreeAlertFacts = { gate2: boolean; circuit: boolean }
type ProjectAlerts = {
  active: Alert[]; covered: AlertCoverage; bySlice: ReadonlyMap<string, TreeAlertFacts>; inventoryComplete: boolean
  gatesKnown: ReadonlySet<string>; allGatesKnown: boolean; gate1: ReadonlyMap<string, string>
}
type TreeAlertBaseline = Partial<Record<Exclude<AlertKind, 'gate1'>, boolean>>
type AlertBaseline = {
  bySlice: Map<string, TreeAlertBaseline>; inventoryComplete: boolean; gate1: Map<string, string>; gatesObserved: ReadonlySet<string>; allGatesKnown: boolean
}
type Sources = {
  cli: ReadCli
  home: string
  watch: typeof attachWatchers
  evidence?: typeof readEvidence
  readApplicability?: ReadApplicability
  readRoutes?: ReadRoutes
  unlock?: UnlockRunner
}

const PIN = 'pinnedProject'
const ORCHESTRATION_INTERVAL = 20_000
const DEBOUNCE = 200
const MAX_TREES = 100
const PROJECT_INBOX_RUNS = 4
const EVIDENCE_BUDGET = 64 * 1024

function inventory(raw: Record<string, unknown>, project: ProjectRow) {
  const scope = asRecord(raw.hostScope)
  if (!Array.isArray(raw.worktrees) || !Array.isArray(scope.hostIds) || !scope.hostIds.includes('local')) return null
  const seen = new Set<string>()
  const trees: Inventory[] = []
  let partial = raw.truncated !== false || raw.worktrees.length > MAX_TREES
  for (const row of recordList(raw.worktrees).slice(0, MAX_TREES)) {
    if (row.hostId !== 'local' || row.repoId !== project.id || typeof row.id !== 'string' ||
        typeof row.path !== 'string' || row.isBare === true || row.isArchived === true) continue
    if (seen.has(row.id)) {
      partial = true
      continue
    }
    seen.add(row.id)
    const identity = asRecord(row.identity)
    const identityKey = identity.key
    const workspaceId = typeof identityKey === 'string' && identityKey.length > 0 ? `identity:${identityKey}` : row.id
    trees.push({
      id: row.id, workspaceId, path: row.path, displayName: row.displayName, isMainWorktree: row.isMainWorktree === true,
      identity: identity.executionHostId === 'local' && typeof identityKey === 'string' && identityKey &&
        typeof row.instanceId === 'string' && row.instanceId && row.instanceId === identity.instanceId ?
        `${identityKey}:${row.instanceId}` : null,
      head: gitHash(row.head) ? row.head : null,
      managed: row.orchestrationProvenance != null || asRecord(row.lineage).origin === 'orchestration',
      botManaged: Object.keys(asRecord(row.botOwner)).length > 0,
      active: row.isArchived === false && row.isBare === false && row.isMainWorktree === false,
      coordinator: row.isArchived === false && row.isBare === false && row.isMainWorktree === true,
      comment: row.comment, linkedPR: row.linkedPR, inReview: row.workspaceStatus === 'in-review'
    })
  }
  return { trees, partial }
}

function stageOf(slice: Slice, waitingGate1: boolean, pr: number | null, ready: boolean, hasCommit: boolean, started: boolean) {
  if (slice.circuitOpen) return 3
  if (ready && !slice.explore && !slice.mergeRestriction && !localAcceptanceGaps(slice).length) return 5
  if (pr !== null) return 4
  if (waitingGate1) return 0
  if (slice.crossReview === 'fail') return 1
  if (slice.crossReview === 'pending' || slice.crossReview === 'pass') return 3
  if (slice.verify === 'pass') return 3
  if (slice.verify === 'fail' || slice.verify === 'pending' || hasCommit) return 2
  if (started && slice.head !== null) return 1
  return null
}

function prNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null
}

function validInput(value: unknown, keys: string[], optional: string[] = []) {
  const row = asRecord(value)
  if (row !== value || !keys.every((key) => Object.hasOwn(row, key)) ||
      Object.keys(row).some((key) => !keys.includes(key) && !optional.includes(key))) {
    throw Object.assign(new Error('请求格式无效'), { code: 'invalid_params' })
  }
  return row
}

function opaqueKey(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f\d]{24}$/.test(value)
}

function invalid() {
  return Object.assign(new Error('目标已失效或请求格式无效'), { code: 'invalid_params' })
}

function assertCaller(context: PanelRequestContext) {
  if (!isSwarmSurface(context.panel.surface, context.panel.contributionId) || context.signal.aborted) throw invalid()
}

function canvasTargetsPresent(snapshot: Snapshot, intent: CanvasIntent): boolean {
  return (!intent.sliceKey || snapshot.slices.some((slice) => slice.key === intent.sliceKey)) &&
    (!intent.taskId || snapshot.tasks.some((task) => task.id === intent.taskId) ||
      snapshot.deliveryCatalog?.extraTasks.some((task) => task.id === intent.taskId) === true)
}

function limitExcerpts(snapshot: Snapshot) {
  const alerts = new Set(snapshot.alerts.map((alert) => alert.slice))
  const priority = (slice: Slice) => alerts.has(slice.key) ? 0 : slice.runScope === 'current' ? 1 : 2
  let available = EVIDENCE_BUDGET
  for (const slice of [...snapshot.slices].sort((a, b) => priority(a) - priority(b))) {
    const bytes = Buffer.byteLength(JSON.stringify([
      slice.implicitDecisions, slice.notCovered, slice.independentVerification, slice.blockingFindings
    ]))
    if (bytes <= available) {
      available -= bytes
    } else {
      slice.implicitDecisions = []
      slice.notCovered = []
      slice.independentVerification = null
      slice.blockingFindings = []
    }
  }
}

function summary(data: Snapshot, risks?: ProjectAlerts) {
  if (data.availability === 'non-pstack') {
    return { id: 'pstack', text: 'Pstack · 非工作流项目', tone: 'neutral' as const, tooltip: '当前项目未启用 pstack 工作流' }
  }
  const gates = risks?.active.filter((alert) => alert.kind !== 'circuit').length ?? 0
  const circuit = risks?.active.some((alert) => alert.kind === 'circuit')
  const complete = risks?.covered.gate1 && risks.covered.gate2
  const unconfirmed = data.slices.filter((slice) => slice.ci?.status === 'unconfirmed').length
  const circuitKnown = risks?.covered.circuit && data.slices.length > 0
  const health = { pass: '正常', fail: '异常', stale: '陈旧', unknown: '未知' }[data.health]
  return {
    id: 'pstack', text: `待 Gate ${complete ? gates : gates ? `≥${gates}` : '未知'} · ${circuit ? RETRY_PAUSED_LABEL : circuitKnown ? '未熔断' : '熔断未知'} · 主机${health}${unconfirmed ? ` · ${CI_UNCONFIRMED_LABEL} ${unconfirmed}` : ''}`,
    tone: circuit || data.health === 'fail' ? 'danger' as const : gates > 0 || unconfirmed > 0 ? 'warning' as const : 'neutral' as const,
    tooltip: `${data.projects.find((project) => project.key === data.project)?.label ?? '无聚焦项目'} · 本机健康 · 点击开合右侧栏，活动栏可选 Pstack Swarm`
  }
}

function observeAlerts(risks: ProjectAlerts, previous: AlertBaseline | undefined, sameProject: boolean) {
  const bySlice: AlertBaseline['bySlice'] = risks.inventoryComplete ? new Map() : new Map(previous?.bySlice)
  const gate1 = new Map(risks.gate1)
  for (const [id, run] of previous?.gate1 ?? []) {
    if (!risks.gatesKnown.has(run)) gate1.set(id, run)
  }
  let notify = sameProject && [...risks.gate1].some(([id, run]) => !previous?.gate1.has(id) &&
    (previous?.allGatesKnown || previous?.gatesObserved.has(run)))
  for (const [slice, facts] of risks.bySlice) {
    const prior = previous?.bySlice.get(slice)
    bySlice.set(slice, { gate2: facts.gate2 ? false : prior?.gate2, circuit: facts.circuit ? false : prior?.circuit })
  }
  for (const alert of risks.active) {
    if (alert.kind === 'gate1') continue
    const prior = previous?.bySlice.get(alert.slice)
    if (sameProject && (prior ? prior[alert.kind] === false : previous?.inventoryComplete)) notify = true
    bySlice.get(alert.slice)![alert.kind] = true
  }
  const gatesObserved = risks.allGatesKnown ? risks.gatesKnown
    : new Set([...previous?.gatesObserved ?? [], ...risks.gatesKnown])
  return {
    baseline: { bySlice, inventoryComplete: risks.inventoryComplete, gate1, gatesObserved, allGatesKnown: risks.allGatesKnown },
    notify
  }
}

function watchHandoffRuns(
  source: Orchestration, workspace: string, dispatch: DispatchIdentity | null | undefined, notifyTarget: unknown
) {
  const { runs, runCount } = source
  const target = typeof notifyTarget === 'string' && notifyTarget ? notifyTarget : null
  if (!target && dispatch === undefined) return null
  const pinned = target?.startsWith('run:') ? target.slice(4) : target === null ? dispatch?.run : null
  const scopeKnown = (run: RunObservation) => run.exclusive && run.tasksKnown && run.detailKnown
  if (pinned) {
    const run = runs.find(({ id }) => id === pinned)
    return run && scopeKnown(run) ? [run] : null
  }
  if (!source.membersKnown || runs.length !== runCount) return null
  if (target) {
    if (!runs.every(scopeKnown)) return null
    const matches = runs.filter((run) => run.coordinator === target)
    return matches.length === 1 ? matches : null
  }
  if (!runs.every((run) => run.tasksKnown)) return null
  const owners = runs.filter((run) => run.taskWorkspaces.has(workspace) || run.members.some((m) => m.workspace === workspace))
  const candidates = owners.length ? owners : runs
  return candidates.every(scopeKnown) ? candidates : null
}

function worktreeScope(
  workspace: string, members: MemberObservation[], runs: RunObservation[],
  dispatch: DispatchIdentity | null, selected?: RunObservation
): RunScope {
  if (!selected) return 'project'
  if (dispatch?.run && dispatch.run !== selected.id) return 'other'
  const explicit = runs.filter((run) => run.taskWorkspaces.has(workspace))
  const active = new Set(members.filter((member) => member.state !== 'done').map((member) => member.run))
  if (dispatch?.run === selected.id) return [...active].some((id) => id !== selected.id) ? 'shared' : 'current'
  const current = explicit.includes(selected) || members.some((member) => member.run === selected.id)
  if (!current) {
    if (active.size > 1 || explicit.length > 1) return 'shared'
    return explicit.length || members.length ? 'other' : dispatch ? 'current' : 'project'
  }
  if (explicit.length === 1 && explicit[0] === selected &&
      !members.some((member) => member.run !== selected.id && member.state !== 'done' && member.task)) return 'current'
  return explicit.length > 1 || [...active].some((id) => id !== selected.id) ? 'shared' : 'current'
}

function missingDispatch(source: Orchestration, workspace: string, identity: DispatchIdentity) {
  const { run, task, dispatch } = identity
  if (run && !source.runs.some((entry) => entry.id === run)) return true
  return (dispatch !== null || task !== null) && !source.members.some((member) =>
    member.workspace === workspace && (!dispatch || member.dispatch === dispatch) &&
    (!task || member.task === task) && (!run || member.run === run))
}

export function activateWorker(orca: OrcaWorkerApi, sources: Sources): () => void {
  const cli = limitCli(sources.cli)
  const secret = randomBytes(32)
  const opaque = (value: string) => createHmac('sha256', secret).update(value).digest('hex').slice(0, 24)
  const stream = opaque('worker')
  let snapshot = { ...emptySnapshot(), stream }
  let projects = new Map<string, ProjectRow>()
  let jumps = new Map<string, Jump>()
  let workspaceIds = new Set<string>()
  let pin: string | null = null
  let focused: string | undefined
  let stopping = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let watchController = new AbortController()
  let controller = new AbortController()
  let status = ''
  let memberCache: {
    at: number; source: Orchestration; dispatches: Map<string, string>; stale: boolean
    details: Map<MemberObservation, WorkerDetail | null>
  } | null = null
  let historyCache: Orchestration['history']
  let deliveryHistory: { key: string; at: number; history: Awaited<ReturnType<typeof readDeliveryHistory>> } | null = null
  const agentRetries = new Map<string, number>()
  const agentCache = new Map<string, { at: number; agents: HostResult<'agents.list'>['agents'] }>()
  let listCache: { at: number; data: NonNullable<ReturnType<typeof inventory>> } | null = null
  let selectedId: string | null = null
  const runSelections = new Map<string, string | null>()
  const inboxCache = new Map<string, { at: number; inbox: InboxRead | null }>()
  const inboxReloads = new Map<string, Promise<InboxRead | null>>()
  let postSources = new Map<string, InboxPostSource>()
  let reportTargets = new Map<string, ReportTarget>()
  let pendingCanvasIntent: CanvasNavigation | null = null
  let canvasOpen = 0
  let serial = 0
  let alertsFor: string | null = null
  const alertBaselines = new Map<string, AlertBaseline>()
  let storageWrite = Promise.resolve()
  let selections = 0
  let unlockTargets = new Map<string, UnlockTarget>()
  let routeContext: { root: string; authors: Map<string, RouteAuthor> } | null = null
  const homeDir = sources.home
  const cache = sources.home === HOME ? CACHE : join(homeDir, '.cache/orca-pstack-kit')
  const metricsPath = join(cache, 'review-metrics.jsonl')
  const healthPath = join(cache, 'last-orca-health.json')
  const baseTargets = [metricsPath, healthPath, ignoreReposPath(homeDir)].map((path) => ({ root: homeDir, path }))
  const readTreeEvidence = sources.evidence ?? readEvidence

  async function stillAdmitted(root: string) {
    return isPstackProject(root, await readIgnoredProjects(homeDir))
  }

  async function currentHead(target: UnlockTarget) {
    if (await canonicalDirectory(target.root) !== target.root ||
        await canonicalDirectory(target.primary) !== target.primary) return null
    const checkout = await gitCheckout(target.primary, target.root)
    return checkout ? (await readHead(checkout)).head : null
  }

  const unlock = sources.unlock && registerUnlock(orca, {
    get: (key, revision) => !stopping && !selections && revision === snapshot.revision ? unlockTargets.get(key) : undefined,
    async read(target, signal) {
      if (stopping || selections || selectedId !== target.projectId || !await sources.unlock?.ready() ||
          !await stillAdmitted(target.primary) || signal.aborted) return null
      const [projectData, context, workspaceData, raw] = await Promise.all([
        orca.host.call('project.list', {}, { signal }),
        orca.host.call('workspace.readContext', {}, { signal }),
        orca.host.call('workspace.list', {}, { signal }),
        sources.cli({ kind: 'trees', projectPath: target.primary }, signal)
      ])
      const project = projectData.projects.find(({ id, hostId, kind, path, hidden }) =>
        id === target.projectId && hostId === 'local' && kind === 'git' && path === target.primary && !hidden)
      const list = project && inventory(raw, project)
      if (!list || list.partial || context?.workspaceId !== target.primaryId || within(target.root, target.primary)) return null
      const primary = list.trees.find((tree) => tree.coordinator && tree.identity &&
        tree.path === target.primary && tree.workspaceId === target.primaryId)
      const tree = list.trees.find((tree) => tree.id === target.id && tree.active &&
        tree.identity === target.identity && tree.path === target.root && tree.head === target.head)
      const known = (id: string, path: string) => workspaceData.workspaces.some((workspace) => workspace.id === id &&
        workspace.kind === 'worktree' && workspace.hostId === 'local' && workspace.projectId === target.projectId && workspace.path === path)
      if (!primary || !tree || !known(primary.workspaceId, target.primary) || !known(tree.workspaceId, target.root) ||
          !await stillAdmitted(target.primary) || signal.aborted) return null
      const [metrics, audit] = await Promise.all([
        unlockMetrics(homeDir, metricsPath, target.root), unlockAudit(target.root)
      ])
      const [head, finalFocus] = await Promise.all([currentHead(target), orca.host.call('workspace.readContext', {}, { signal })])
      if (!metrics?.circuitOpen || metrics.contextDigest !== target.contextDigest || metrics.unlocksUsed >= CIRCUIT_UNLOCK_LIMIT || !audit || head !== target.head ||
          finalFocus?.workspaceId !== target.primaryId || stopping || selections ||
          selectedId !== target.projectId || signal.aborted) return null
      return { head, audit, metrics }
    },
    async observe(target) {
      const [head, metrics] = await Promise.all([currentHead(target), unlockMetrics(homeDir, metricsPath, target.root)])
      return { head, metrics }
    },
    run: sources.unlock.run,
    refresh: () => schedule(true)
  })

  function publish(next: Snapshot, risks?: ProjectAlerts) {
    if (stopping) return
    const pending = pendingCanvasIntent
    const sameScope = next.availability === 'ready' && next.project === snapshot.project &&
      next.pinned === snapshot.pinned && next.selectedRun === snapshot.selectedRun
    snapshot = { ...next, stream, revision: snapshot.revision + 1 }
    pendingCanvasIntent = pending && sameScope && pending.project === snapshot.project &&
      pending.expiresAt > Date.now() && canvasTargetsPresent(snapshot, pending.intent)
      ? { ...pending, revision: snapshot.revision } : null
    orca.panels.post('swarm.snapshot', snapshot)
    const item = summary(snapshot, risks)
    const fingerprint = JSON.stringify(item)
    if (fingerprint !== status) {
      status = fingerprint
      void orca.host.call('statusBar.update', item).catch(() => {
        if (status === fingerprint) status = ''
      })
    }
  }

  function reset() {
    sources.readApplicability?.invalidate?.()
    sources.readRoutes?.invalidate()
    routeContext = null
    unlock?.invalidate()
    unlockTargets.clear()
    controller.abort()
    controller = new AbortController()
    watchController.abort()
    jumps = new Map()
    workspaceIds = new Set()
    selectedId = null
    inboxCache.clear()
    inboxReloads.clear()
    postSources.clear()
    reportTargets.clear()
    memberCache = null
    agentRetries.clear()
    agentCache.clear()
    listCache = null
    publish({ ...emptySnapshot(), projects: snapshot.projects, pinned: pin ? opaque(pin) : null })
  }

  async function refresh(generation: number, force: boolean, signal: AbortSignal) {
    const current = () => !stopping && !signal.aborted && generation === serial
    const [projectData, workspaceData, context, healthFile, metricsFile, ignored] = await Promise.all([
      orca.host.call('project.list', {}, { signal }).catch(() => null),
      orca.host.call('workspace.list', {}, { signal }).catch(() => null),
      orca.host.call('workspace.readContext', {}, { signal }).catch(() => undefined),
      readFile(homeDir, healthPath),
      readFile(homeDir, metricsPath, 2 * 1024 * 1024, true),
      readIgnoredProjects(homeDir)
    ])
    if (!current()) return
    const localProjects = (projectData?.projects ?? []).filter((row) => row.hostId === 'local' && row.kind === 'git' && !row.hidden)
    focused = context?.workspaceId
    const workspaces = (workspaceData?.workspaces ?? []).filter((row) => row.kind === 'worktree' && row.hostId === 'local')
    const focus = workspaces.find((row) => row.id === focused)
    const candidate = localProjects.find((row) => row.id === (pin ?? focus?.projectId))
    const options = localProjects.slice(0, 150)
    if (candidate && !options.includes(candidate)) options.push(candidate)
    const checked = await Promise.all(options.map(async (row) => {
      const root = await canonicalDirectory(row.path)
      const checkout = root ? await gitCheckout(root, root) : null
      return { row, root: checkout?.root, admitted: Boolean(checkout && await isPstackProject(checkout.root, ignored)) }
    }))
    if (!current()) return
    projects = new Map(checked.flatMap(({ row, admitted }) => admitted ? [[opaque(row.id), row] as const] : []))
    const selectedProject = checked.find(({ row }) => row === candidate)
    const mainRoot = selectedProject?.root
    const project = selectedProject?.admitted ? candidate : undefined
    const metrics = parseMetrics(metricsFile)
    const next: Snapshot = {
      ...emptySnapshot(),
      projects: [...projects].map(([key, row], i) => ({ key, label: safeLabel(row.name, `项目 ${i + 1}`) })),
      project: project ? opaque(project.id) : null, pinned: pin ? opaque(pin) : null,
      at: Date.now(), health: healthStatus(json(healthFile?.text), Date.now()),
      availability: !projectData || !workspaceData || !ignored || (!pin && context === undefined) ||
        (pin && !project) || (candidate && !mainRoot) ? 'unavailable'
        : project ? 'ready' : candidate ? 'non-pstack' : 'no-project'
    }
    if (project?.id !== selectedId) {
      sources.readApplicability?.invalidate?.()
      sources.readRoutes?.invalidate()
      routeContext = null
      unlock?.invalidate()
      unlockTargets.clear()
      jumps = new Map()
      workspaceIds = new Set()
      listCache = null
      memberCache = null
      deliveryHistory = null
      agentRetries.clear()
      agentCache.clear()
      inboxCache.clear()
      inboxReloads.clear()
      selectedId = project?.id ?? null
    }
    const targets: WatchTarget[] = [...baseTargets]
    const nextJumps = new Map<string, Jump>()
    const nextUnlockTargets = new Map<string, UnlockTarget>()
    const nextReportTargets = new Map<string, ReportTarget>()
    const nextPostSources = new Map<string, InboxPostSource>()
    const reviewAuthors = new Map<string, RouteAuthor>()
    const nextWorkspaceIds = new Set<string>()
    let projectAlerts: ProjectAlerts | undefined
    let nextHistory: Orchestration['history']
    if (project && mainRoot && next.availability === 'ready') {
      const checkAdmission = async () => {
        const admitted = await stillAdmitted(mainRoot)
        if (!current()) return false
        if (!admitted) {
          reset()
          schedule(false)
        }
        return admitted
      }
      targets.push(...['AGENTS.md', '.pstack', '.github/workflows/pr-delivery-guardrail.yml']
        .map((path) => ({ root: mainRoot, path: join(mainRoot, path) })))
      const listFresh = listCache && Date.now() - listCache.at < ORCHESTRATION_INTERVAL
      const cached = !force && listFresh ? listCache?.data : null
      const list = cached ?? await cli({ kind: 'trees', projectPath: project.path }, signal)
        .then((response) => inventory(response, project)).catch(() => null)
      if (!current()) return
      if (!list) {
        next.availability = 'unavailable'
        listCache = null
      } else {
        if (!await checkAdmission()) return
        if (!cached) listCache = { at: Date.now(), data: list }
        const hostWorkspaces = new Map(workspaces.filter((row) => row.projectId === project.id).map((row) => [row.id, row]))
        const primary = list.trees.find((tree) => tree.coordinator && tree.identity && tree.path === mainRoot && tree.workspaceId === focused)
        const canOfferUnlock = !list.partial && project.path === mainRoot && primary &&
          hostWorkspaces.get(primary.workspaceId)?.path === mainRoot && await sources.unlock?.ready()
        if (!current()) return
        for (const tree of list.trees) {
          nextWorkspaceIds.add(tree.id)
          nextWorkspaceIds.add(tree.workspaceId)
        }
        const mainCheckout = await gitCheckout(mainRoot, mainRoot)
        const primaryHead = mainCheckout ? await readHead(mainCheckout) : null
        const mainHead = primaryHead?.head ?? null
        const gitInputs = mainCheckout ? ['packed-refs', 'config', 'refs/remotes/origin/HEAD',
          'refs/remotes/origin/main', 'refs/remotes/origin/master', 'refs/remotes/upstream/main']
          .map((path) => ({ root: mainCheckout.common, path: join(mainCheckout.common, path) })) : []
        if (sources.readApplicability) targets.push(...gitInputs)
        const gitConfig = mainCheckout
          ? { root: mainCheckout.common, path: join(mainCheckout.common, 'config') } : null
        if (gitConfig && !sources.readApplicability) targets.push(gitConfig)
        const configText = gitConfig ? (await readFile(gitConfig.root, gitConfig.path))?.text ?? '' : ''
        const prRepository = githubRepository(project.id, configText)
        const gitFingerprint = sources.readApplicability ? createHmac('sha256', secret)
          .update(JSON.stringify(await Promise.all(gitInputs.map(async ({ root, path }) =>
            path === gitConfig?.path ? configText : (await readFile(root, path))?.text ?? null)))).digest('hex') : undefined
        const checkouts = await Promise.all(list.trees.map(async (tree) => {
          const key = opaque(tree.id)
          const root = await canonicalDirectory(tree.path)
          const main = tree.isMainWorktree && root === mainRoot
          const checkout = root ? await gitCheckout(mainRoot, root) : null
          const first = checkout ? await readHead(checkout) : null
          const head = first?.head ?? null
          const options = checkout && root !== mainRoot && sources.readApplicability
            ? { mainHead, gitFingerprint, commonGit: checkout.common, signal,
              readApplicability: sources.readApplicability, requiresDispatch: tree.managed,
              linkedPR: prNumber(tree.linkedPR) !== null } : undefined
          const evidence = checkout && root && current() ? await readTreeEvidence(root, key, head, metrics, options) : null
          return { tree, key, root, main, checkout, first, head, evidence }
        }))
        if (!current() || !await checkAdmission()) return

        const cachedMembers = memberCache
        const identities = new Map<string, DispatchIdentity[]>()
        const dispatches = new Map<string, string>()
        let dispatchChanged = false
        for (const { tree, main, evidence } of checkouts) {
          const dispatch = evidence?.dispatch
          if (main || !dispatch) continue
          identities.set(tree.id, [dispatch, ...evidence.dispatchHistory])
          const fingerprint = JSON.stringify(dispatch)
          dispatches.set(tree.id, fingerprint)
          if (cachedMembers && cachedMembers.dispatches.get(tree.id) !== fingerprint &&
              missingDispatch(cachedMembers.source, tree.id, dispatch)) dispatchChanged = true
        }
        const reuseMembers = cachedMembers && !force && !cachedMembers.stale && !dispatchChanged &&
          Date.now() - cachedMembers.at < ORCHESTRATION_INTERVAL
        const selected = runSelections.get(project.id)
        const orchestration = reuseMembers ? cachedMembers.source : await readOrchestration(cli, project.id, signal,
          identities, { history: historyCache, selected })
        if (!current() || !await checkAdmission()) return
        if (!reuseMembers) memberCache = {
          at: Date.now(), source: orchestration, dispatches, stale: false, details: new Map()
        }
        nextHistory = orchestration.history
        next.orchestration = orchestration.state
        next.inventoryTruncated = list.partial
        next.metrics = metrics.state
        next.metricsReason = metrics.reason
        const visibleRun = selected === null ? undefined : orchestration.runs.find((run) => run.id === selected) ??
          orchestration.runs.find((run) => run.members.some((member) => !member.offline && member.state === 'working')) ??
          orchestration.runs.find((run) => run.waitingGate1.length || run.members.some((member) =>
            !member.offline && (member.state === 'waiting' || member.state === 'blocked'))) ?? orchestration.runs[0]
        const inboxRuns = visibleRun ? [visibleRun] : orchestration.runs.slice(0, PROJECT_INBOX_RUNS)
        const loadedRuns = new Set(inboxRuns)
        const watches = checkouts.map(({ tree, main, head, evidence }) => {
          const pr = prNumber(tree.linkedPR)
          if (!head || pr === null || !tree.inReview || evidence?.explore) return null
          const receipt = evidence?.watchPrReceipt ?? null
          const inputs = [receipt, tree.comment, pr, prRepository, head] as const
          const state = watchPrReadiness(...inputs)
          if (!state.needsHandoff) return { state }
          const owners = checkouts.filter(({ tree }) => prNumber(tree.linkedPR) === pr)
          const children = owners.filter(({ main }) => !main)
          const unique = main ? children.length === 0 && owners.length === 1 : children.length === 1
          const candidates = unique
            ? watchHandoffRuns(orchestration, tree.id, evidence?.dispatch, receipt?.notify_target) : []
          if (!candidates) return { state }
          for (const run of candidates) loadedRuns.add(run)
          return { inputs, candidates }
        })
        const watchedRunIds = new Set(checkouts.flatMap(({ main, evidence }, i) =>
          !main && watches[i] && evidence?.dispatch?.run ? [evidence.dispatch.run] : []))
        const projectRuns = orchestration.runs.filter(({ id }) => watchedRunIds.has(id)).slice(0, PROJECT_INBOX_RUNS)
        for (const run of projectRuns) loadedRuns.add(run)
        const deliveryRuns = [...new Set([...projectRuns, ...(visibleRun ? loadedRuns : inboxRuns)])]
        const detailRuns = visibleRun ? deliveryRuns : [...new Set([...deliveryRuns, ...orchestration.runs])]
        const pendingDetails = workerDetailTargets(detailRuns, new Set(deliveryRuns))
          .filter((member) => !memberCache?.details.has(member))
        const loadingDetails = readWorkerEvidence(cli, pendingDetails, signal)
        const loadingInbox = Promise.all([...loadedRuns].map(async ({ id }) => {
          const cached = inboxCache.get(id)
          if (reuseMembers && cached?.inbox && Date.now() - cached.at < ORCHESTRATION_INTERVAL) return [id, cached.inbox] as const
          const inbox = await readInbox(cli, id, signal)
          if (current()) inboxCache.set(id, { at: Date.now(), inbox })
          return [id, inbox] as const
        }))
        const [inboxRows, details] = await Promise.all([loadingInbox, loadingDetails])
        if (!current()) return
        for (const [member, detail] of details) memberCache?.details.set(member, detail)
        const detailFailures = pendingDetails.length - details.size
        if (detailFailures) next.workerDetailFailures = detailFailures
        const readRows = new Map(inboxRows)
        const inbox = new Map(deliveryRuns.map(({ id }) => [id, readRows.get(id) ?? null]))
        const watchInboxes = new Map([...loadedRuns].map((run) => {
          const inbox = readRows.get(run.id)
          if (!inbox || inbox.incomplete) return [run, undefined] as const
          const handoffs = inbox.rows.flatMap((row) => {
            const handoff = watchPrHandoff(run, row, prRepository)
            return handoff ? [handoff] : []
          })
          return [run, { handoffs, capped: inbox.limited }] as const
        }))
        const knownGates = new Set(orchestration.gateScope?.checked)
        const checkoutById = new Map(checkouts.map((entry) => [entry.tree.id, entry]))
        const previousGates = alertBaselines.get(project.id)?.gate1
        const gateFacts = new Map<string, { runId: string; gate: RunObservation['waitingGate1'][number]; bound: boolean }>()
        let unclassifiedGate = false
        for (const [runId, gates] of orchestration.gateScope?.pending ?? []) for (const gate of gates) {
          const evidence = checkoutById.get(gate.workspace)?.evidence
          const dispatch = evidence?.dispatch
          const exact = dispatch?.run === runId && dispatch.task === gate.task
          const bound = exact || (!evidence?.explore && (!dispatch?.run || dispatch.run === runId) &&
            (!dispatch?.task || dispatch.task === gate.task))
          const tier = dispatch?.run === runId && dispatch.task === gate.task ? evidence?.dispatchTier : undefined
          if (tier && tier !== 'L3') continue
          const id = opaque(JSON.stringify(['gate1', runId, gate.task, gate.gate ?? null]))
          if (tier !== 'L3' && !gate.explicitL3 && !(gate.gate && previousGates?.has(id))) {
            unclassifiedGate = true
            knownGates.delete(runId)
            continue
          }
          gateFacts.set(id, { runId, gate, bound })
        }
        const allGatesKnown = orchestration.gateScope?.complete === true && !list.partial && !unclassifiedGate
        const gateRunsByWorkspace = new Map<string, Set<string>>()
        for (const { runId, gate, bound } of gateFacts.values()) {
          if (!bound) continue
          const runs = gateRunsByWorkspace.get(gate.workspace) ?? new Set<string>()
          runs.add(runId)
          gateRunsByWorkspace.set(gate.workspace, runs)
        }
        const rows = await Promise.all(checkouts.map(async ({ tree, key, root, main, checkout, first, head, evidence }, index) => {
          const last = checkout ? await readHead(checkout) : null
          const consistent = head !== null && head === last?.head
          const dispatch = evidence?.dispatch ?? null
          const membersOfTree = orchestration.members.filter((member) => member.workspace === tree.id)
          const runScope = worktreeScope(tree.id, membersOfTree, orchestration.runs, main ? null : dispatch, visibleRun)
          const observed = visibleRun && runScope === 'current' ? membersOfTree.filter((member) => member.run === visibleRun.id) : membersOfTree
          const gateRuns = gateRunsByWorkspace.get(tree.id)
          const explore = evidence?.explore ?? false
          const gate1 = !explore && Boolean(visibleRun ? gateRuns?.has(visibleRun.id) : gateRuns?.size)
          const tier = gate1 ? 'L3' : evidence?.tier ?? null
          const linked = prNumber(tree.linkedPR)
          const watch = watches[index]
          const readiness = !consistent || !watch ? null : watch.state ??
            watchPrReadiness(...watch.inputs, watch.candidates.map((run) => watchInboxes.get(run)))
          const gate2Covered = !tree.inReview || linked === null || explore ||
            (readiness !== null && !readiness.needsHandoff && evidence?.watchPrReceiptKnown === true && prRepository !== null)
          const ready = readiness?.status === 'ready'
          const slice: Slice = {
            ...emptyEvidence(),
            explore, mergeRestriction: readiness?.mergeRestriction ?? null,
            ci: readiness ? { status: readiness.status, at: readiness.at, armedAt: readiness.armedAt,
              ...(readiness.merged && { merged: true }) } : undefined,
            key, label: main ? 'main' : safeLabel(tree.displayName, `工作树 ${index + 1}`), main,
            botManaged: tree.botManaged,
            head: consistent ? head.slice(0, 8) : null, pr: linked, tier: tier ?? null, stage: null,
            implementation: null,
            review: consistent ? evidence?.review ?? null : null, failures: evidence?.failures ?? null,
            circuitOpen: evidence?.circuitOpen ?? false,
            lastRound: evidence?.lastRound ?? null, lastUnlockAt: evidence?.lastUnlockAt, receiptHead: evidence?.receiptHead ?? null,
            verifyHead: evidence?.verifyHead ?? null, unlocksUsed: evidence?.unlocksUsed ?? null, unlockLimit: CIRCUIT_UNLOCK_LIMIT,
            failuresLowerBound: evidence?.failuresLowerBound ?? null, runScope,
            verify: consistent ? evidence?.verify ?? 'unknown' : 'unknown',
            crossReview: consistent ? evidence?.crossReview ?? 'unknown' : 'unknown',
            decisions: evidence?.decisions.length ?? 0, report: consistent ? evidence?.report ?? null : null,
            unlockable: false
          }
          if (consistent && evidence) {
            slice.reviewRestartRequired = evidence.reviewRestartRequired
            slice.verifySummary = evidence.verifySummary
            slice.verifyChecks = evidence.verifyChecks
            slice.verifyReusedFrom = evidence.verifyReusedFrom
            slice.reviewReusedFrom = evidence.reviewReusedFrom
            slice.baselineStatus = evidence.baselineStatus
            if (evidence.targetBranch) slice.targetBranch = evidence.targetBranch
            if (evidence.reviewTargetStatus) slice.reviewTargetStatus = evidence.reviewTargetStatus
            slice.deliveryGaps = evidence.deliveryGaps
            slice.implicitDecisions = evidence.implicitDecisions
            slice.notCovered = evidence.notCovered
            slice.independentVerification = evidence.independentVerification
            slice.diffScope = evidence.diffScope
            slice.blockingFindings = evidence.blockingFindings
            if (root && evidence.reportRef && hostWorkspaces.get(tree.workspaceId)?.path === root) {
              slice.reportRef = evidence.reportRef
              nextReportTargets.set(key, { root, primary: mainRoot, projectId: project.id, workspaceId: tree.workspaceId, ref: evidence.reportRef })
            }
          }
          if (current() && canOfferUnlock && (!visibleRun || runScope === 'current') && primary && root && tree.active &&
              tree.identity && tree.path === root &&
              consistent && tree.head === head && hostWorkspaces.get(tree.workspaceId)?.path === root &&
              !within(root, mainRoot) && slice.circuitOpen) {
            const [freshMetrics, audit] = await Promise.all([unlockMetrics(homeDir, metricsPath, root), unlockAudit(root)])
            const checked = freshMetrics?.issueRef === evidence?.issueRef ? freshMetrics : null
            slice.unlocksUsed = checked?.unlocksUsed ?? null
            if (checked?.circuitOpen && unlockQuotaAvailable(slice) && audit) {
              slice.unlockable = true
              nextUnlockTargets.set(key, { key, projectId: project.id, projectLabel: safeLabel(project.name, '当前项目'),
                worktree: slice.label, primaryId: primary.workspaceId, primary: mainRoot, id: tree.id,
                identity: tree.identity, root, head, contextDigest: checked.contextDigest })
            }
          }
          const alerts: Alert[] = []
          if (slice.circuitOpen) alerts.push({ slice: key, kind: 'circuit' })
          if (ready) alerts.push({ slice: key, kind: 'gate2' })

          const rowTargets = [...(last?.targets ?? first?.targets ?? [])]
          if (root && checkout) {
            const audit = join(root, '.audit')
            rowTargets.push({ root, path: audit, audit: true }, { root, path: audit },
              { root, path: join(audit, VERIFY_RUNS), verifyRuns: true })
            for (const path of evidence?.baselineRefs ?? []) rowTargets.push({ root: checkout.common, path })
          }
          const reflog = checkout ? await readFile(checkout.common, join(checkout.dir, 'logs/HEAD'), 256 * 1024, true) : null
          const timeline = [...commits(reflog?.text ?? '', key),
            ...(evidence?.timeline.filter((event) => consistent || event.kind.startsWith('review-')) ?? [])]
          slice.verifiedAt = timeline.find((event) => event.kind === 'verify-pass' || event.kind === 'verify-fail')?.at
          const hasCommit = consistent && timeline.some((event) => event.kind === 'commit' && event.head === head)
          if (linked !== null) timeline.push({ slice: key, at: null, kind: 'pr', head: null, round: null })
          if (ready) timeline.push({ slice: key, at: readiness.at, kind: 'ci-ready', head: slice.head, round: null })
          const hostWorkspace = hostWorkspaces.get(tree.workspaceId) ?? hostWorkspaces.get(tree.id) ??
            [...hostWorkspaces.values()].find((row) => row.path === tree.path)
          const workspace = hostWorkspace?.path === tree.path ? hostWorkspace.id : null
          if (workspace) nextWorkspaceIds.add(workspace)
          const canListAgents = workspace && (orca.api.minor >= 10 || workspace === focused)
          const roster = canListAgents ? await orca.host.call('agents.list',
            orca.api.minor >= 10 ? { workspaceId: workspace } : {}, { signal })
            .then(({ agents }) => {
              if (current()) agentCache.set(workspace, { at: Date.now(), agents })
              return agents
            }, () => {
              const cached = agentCache.get(workspace)
              return cached && !signal.aborted && Date.now() - cached.at < ORCHESTRATION_INTERVAL ? cached.agents : []
            }) : []
          const usedSessions = new Set<string>()
          const usedTerminals = new Set<string>()
          const members: { member: Member; jump: Jump | null; rosterKey?: string; live: boolean }[] = []
          const roleOf = (observation: MemberObservation | undefined, agent?: typeof roster[number]): Member['role'] => {
            if (observation && (evidence?.reviewDispatches.has(observation.dispatch) ||
                evidence?.events.some((event) => event.effect !== 'reset' && event.dispatch === observation.dispatch))) return 'reviewer'
            if (observation && observation.role !== 'member') return observation.role
            const role = taskRole(agent?.task?.title ?? (main && !observation ? null : agent?.title))
            if (role !== 'member') return role
            if (observation && !main) return 'implementer'
            return main && (!observation || agent) ? 'main' : 'member'
          }
          const roles = new Map(membersOfTree.map((member) => [
            member, roleOf(member, roster.find((agent) => matchesAgent(member, agent)))
          ]))
          const implementations = new Set(observed.filter((member) => roles.get(member) === 'implementer')
            .map((member) => member.dispatch))
          let liveImplementation = false
          for (const [memberIndex, agent] of roster.entries()) {
            if (!workspace) continue
            const session = sessionUuid(agent.sessionId)
            const terminalId = agent.terminalId ?? undefined
            if ((session && usedSessions.has(session)) || (terminalId && usedTerminals.has(terminalId))) continue
            const observation = observed.find((member) => matchesAgent(member, agent))
            if (!observation && visibleRun && runScope === 'current' &&
                membersOfTree.some((member) => matchesAgent(member, agent))) continue
            if (session) usedSessions.add(session)
            if (terminalId) usedTerminals.add(terminalId)
            if (observation?.session) usedSessions.add(observation.session)
            const role = observation ? roles.get(observation) ?? 'member' : roleOf(undefined, agent)
            const matching = membersOfTree.filter((member) => matchesAgent(member, agent))
            const attached = observation && matching.length === 1 && (!session || observation.session === session) &&
              (!observation.owner || observation.owner === observation.dispatch) &&
              (!observation.settled || agent.state === 'done') ? observation : undefined
            const projection = modelSettings({ agent: agent.agent })
            if ((role === 'implementer' || role === 'member') && (agent.state !== 'done' || terminalId || agent.sessionId)) {
              liveImplementation = true
            }
            members.push({
              member: {
                key: opaque(`${tree.id}:${terminalId ?? session ?? memberIndex}`), slice: key, role,
                ...memberModel({ ...(projection && { observed: projection }), ...attached?.modelEvidence }),
                state: agentState(agent.state), since: timestamp(agent.stateStartedAt),
                ...(attached?.observedAt !== undefined && { observedAt: attached.observedAt }),
                jump: terminalId ? 'terminal' : 'workspace'
              },
              jump: { workspaceId: workspace, terminalId },
              rosterKey: attached ? rosterKey(opaque, attached) : undefined,
              live: true
            })
          }
          for (const member of observed.slice(0, 30)) {
            if ((member.session && usedSessions.has(member.session)) ||
                (!member.session && member.terminal && usedTerminals.has(member.terminal))) continue
            if (member.session) usedSessions.add(member.session)
            if (member.terminal) usedTerminals.add(member.terminal)
            members.push({
              member: {
                key: opaque(`${tree.id}:${member.dispatch}`), slice: key, role: roles.get(member) ?? 'member',
                ...memberModel(member.modelEvidence), state: member.state, since: null,
                ...(member.offline && { offline: true as const }),
                ...(member.activityUnverified && { activityUnverified: true as const }),
                jump: workspace ? 'workspace' : null
              },
              jump: workspace ? { workspaceId: workspace } : null,
              rosterKey: rosterKey(opaque, member),
              live: false
            })
          }
          slice.implementation = implementations.size || null
          const started = implementations.size > 0 ||
            (!main && (liveImplementation || (dispatch !== null && slice.verify !== 'invalid' && slice.crossReview !== 'invalid')))
          slice.stage = main && !tier && !gate1 && linked === null && !started ?
            null : stageOf(slice, gate1, linked, ready, hasCommit, started)
          const treeView: WorktreeView = {
            path: checkout ? root : null, label: slice.label, jump: workspace ? 'workspace' : null,
            runScope, roles, events: evidence?.events,
            reviewDispatches: evidence?.reviewDispatches,
            reviewDispatchByReviewId: evidence?.reviewDispatchByReviewId,
            delivery: tree.active && workspace && checkout && dispatch ? {
              dispatch, head: consistent ? head : null, history: evidence?.dispatchHistory, circuitMetrics: evidence?.circuitMetrics, slice, timeline,
              exclusiveAttempt: !membersOfTree.some((member) => {
                const role = roles.get(member)
                return member.dispatch !== dispatch.dispatch && role !== 'main' && role !== 'reviewer' && role !== 'watch-pr' &&
                  (!member.settled || !evidence?.dispatchHistory.some((past) =>
                    past.dispatch === member.dispatch && past.run === member.run && past.task === member.task))
              }),
              reviewUnstarted: consistent && !explore && slice.crossReview === 'unknown' &&
                !slice.reviewRestartRequired && !slice.circuitOpen && evidence?.hasReviewHistory === false &&
                slice.lastRound === null && slice.receiptHead === null && linked === null && !gate1
            } : undefined
          }
          const rosterJumps = new Map<string, Jump>()
          const attachedTerminals = new Map(members.flatMap(({ live, rosterKey, jump }) =>
            live && rosterKey && jump?.terminalId ? [[rosterKey, jump.terminalId] as const] : []))
          if (workspace) for (const member of observed) {
            const id = rosterKey(opaque, member)
            rosterJumps.set(id, { workspaceId: workspace, terminalId: attachedTerminals.get(id) })
          }
          return {
            id: tree.id, dispatch, watch, head, treeView, rosterJumps, slice, members, timeline, alerts,
            blockedMail: readiness?.blockedSequence && watch?.candidates?.length === 1
              ? opaque(`mail:${watch.candidates[0]!.id}:${readiness.blockedSequence}`) : null,
            facts: { gate2: gate2Covered, circuit: metrics.state === 'available' && slice.failures !== null },
            decisions: evidence?.decisions ?? [], targets: rowTargets, latestReview: consistent ? evidence?.latestReview : null
          }
        }))
        if (!current() || !await checkAdmission()) return
        if (sources.readApplicability && mainCheckout && (await readHead(mainCheckout)).head !== mainHead) {
          if (current()) schedule(false)
          return
        }
        const byWorkspace = new Map(rows.map((row) => [row.id, row]))
        const decisions: ProjectDecision[] = []
        const gateAlerts: Alert[] = []
        for (const [id, { runId, gate, bound }] of gateFacts) {
          const row = byWorkspace.get(gate.workspace)
          const label = row?.slice.label ?? (list.partial ? '工作树待核对' : '历史工作树')
          const sliceKey = bound && row?.treeView.path && row.treeView.jump ? row.slice.key : null
          decisions.push({ id, kind: 'gate1', runId: opaque(runId), taskId: taskKey(opaque, runId, gate.task),
            sliceKey, label, question: redactText(gate.question, 384).text })
          const alert: Alert = { slice: row?.slice.key ?? opaque(gate.workspace), kind: 'gate1' }
          gateAlerts.push(alert)
          if (row && bound && (!visibleRun || (visibleRun.id === runId && row.slice.runScope === 'current'))) {
            next.alerts.push(alert)
          } else {
            next.externalAlerts.push({ ...alert, label,
              reason: row?.slice.runScope === 'shared' ? 'shared-worktree' : row ? 'other-run' : 'unavailable-worktree' })
          }
        }
        const trees = new Map(rows.map((row) => [row.id, row.treeView]))
        const slicePrs: NonNullable<DeliverySources['slicePrs']> = new Map()
        const deliverySources: DeliverySources = { ...await readDeliverySources(homeDir,
          [...new Set([...deliveryRuns, ...(visibleRun ? [] : orchestration.runs)])], metrics),
          prClaims: new Map(), slicePrs }
        if (!current()) return
        const view = swarmView(orchestration, visibleRun?.id ?? null, trees, metrics, inbox, opaque, !list.partial, nextPostSources,
          { repository: prRepository, slices: rows.map(({ slice }) => slice),
            blocked: new Map(rows.flatMap(({ slice, blockedMail }) => blockedMail ? [[blockedMail, slice.key]] : [])) },
          memberCache?.details, reviewAuthors, deliverySources)
        if (view.deliveryCatalog && deliverySources.prClaims?.size && mainCheckout && prRepository &&
            githubRepository(project.id, configText, true) === prRepository) {
          const originHead = (await readFile(mainCheckout.common, join(mainCheckout.common, 'refs/remotes/origin/HEAD'), 4096))?.text.trim()
          const branch = originHead?.match(/^ref: refs\/remotes\/origin\/(.+)$/)?.[1] ??
            primaryHead?.ref?.match(/^refs\/heads\/(main|master)$/)?.[1]
          if (branch) {
            const key = JSON.stringify([mainRoot, prRepository, branch, mainHead, gitFingerprint])
            if (deliveryHistory?.key !== key || force || Date.now() - deliveryHistory.at >= ORCHESTRATION_INTERVAL) {
              deliveryHistory = { key, at: Date.now(), history: await readDeliveryHistory(homeDir, mainRoot, branch, signal) }
            }
            applyDeliveryReceptions(deliverySources.project?.records ?? view.deliveryCatalog.records, deliverySources.prClaims, deliveryHistory.history)
          }
        }
        if (!current()) return
        Object.assign(next, view)
        const evidence = deliverySources.project
        const uncertain = evidence?.uncertainSlices ?? new Set<string>()
        for (const row of rows) {
          const runId = row.dispatch?.run
          if (runId && row.slice.ci?.status === 'ready' &&
              (!inbox.get(runId) || !orchestration.runs.find(({ id }) => id === runId)?.tasksKnown)) {
            row.timeline = row.timeline.filter(({ kind }) => kind !== 'ci-ready')
            row.slice = { ...row.slice, ci: { status: 'unconfirmed', at: null, armedAt: null } }
            uncertain.add(row.slice.key)
          }
          const ownership = slicePrs.get(row.slice.key)
          if (isLinkedToDeliveryPr(ownership, row.slice)) continue
          row.timeline = row.timeline.filter(({ kind }) => !prEvent(kind))
          row.slice = scopeDeliveryPr(row.slice, ownership)
        }
        next.slices = rows.map((row) => row.slice)
        const gateSnapshot: Snapshot = { ...next, timeline: rows.flatMap((row) => row.timeline) }
        if (evidence && next.deliveryCatalog) {
          gateSnapshot.deliveryCatalog = { ...next.deliveryCatalog, records: evidence.records, extraTasks: evidence.tasks }
          gateSnapshot.board = [...next.board, ...evidence.blockers]
        }
        const index = deliveryIndex(gateSnapshot)
        for (const row of rows) {
          const scoped = index.slices.get(row.slice.key)!
          if (uncertain.has(row.slice.key)) row.facts.gate2 = false
          if (scoped.ci?.status !== 'ready' || isCurrentDeliveryMerged(scoped, gateSnapshot)) {
            row.alerts = row.alerts.filter((alert) => alert.kind !== 'gate2')
          }
        }
        projectAlerts = {
          active: [...gateAlerts, ...rows.flatMap(({ alerts }) => alerts)],
          bySlice: new Map(rows.map(({ slice, facts }) => [slice.key, facts])),
          inventoryComplete: !list.partial,
          gatesKnown: knownGates,
          allGatesKnown,
          gate1: new Map([...gateFacts].map(([id, { runId }]) => [id, runId])),
          covered: {
            gate1: allGatesKnown,
            gate2: !list.partial && rows.every(({ facts }) => facts.gate2),
            circuit: !list.partial && rows.every(({ facts }) => facts.circuit)
          }
        }
        if (next.runCoverage) {
          next.runCoverage.gatesComplete = allGatesKnown && uncertain.size === 0
          next.runCoverage.gatesChecked = knownGates.size
        }
        const liveRoster = new Map(view.roster.map((row) => [row.key, row]))
        for (const row of rows) {
          if (row.latestReview?.dispatch) {
            const round = row.latestReview
            const reviewers = orchestration.members.filter((member) => member.workspace === row.id && member.dispatch === round.dispatch)
            if (reviewers.length === 1) {
              const reviewer = reviewers[0]
              const sender = rosterKey(opaque, reviewer)
              const dispatch = opaque(`dispatch:${reviewer.run}:${reviewer.dispatch}`)
              row.slice.reviewMessageId = view.board.find((post) => post.kind === 'inbox' && post.member === sender &&
                post.from === '@reviewer' && post.dispatchId === dispatch && post.at >= round.at && post.body)?.id ?? null
            }
          }
          targets.push(...row.targets)
          const scope = row.slice.runScope
          if (row.alerts.some((alert) => alert.kind === 'gate2') &&
              canConfirmMerge(row.slice, gateSnapshot)) {
            const delivery = index.bySlice.get(row.slice.key)
            const assignment = row.dispatch
            const owner = assignment?.run && orchestration.runs.find((run) => run.id === assignment.run &&
              run.members.some((member) => member.workspace === row.id && member.task === assignment.task &&
                (!assignment.dispatch || member.dispatch === assignment.dispatch)))
            const sourceRun = owner || (row.watch?.candidates?.length === 1 ? row.watch.candidates[0] : null)
            decisions.push({ id: opaque(JSON.stringify(['gate2', row.id, row.slice.pr, row.head])),
              kind: 'gate2', runId: delivery?.runId ?? (sourceRun ? opaque(sourceRun.id) : null),
              taskId: delivery?.taskId ?? (owner && assignment?.task ? taskKey(opaque, owner.id, assignment.task) : null),
              sliceKey: row.treeView.jump && row.treeView.path ? row.slice.key : null, label: row.slice.label })
          }
          for (const alert of row.alerts) {
            if (!visibleRun || scope === 'current') {
              next.alerts.push(alert)
            } else {
              const reason: ExternalAlert['reason'] = scope === 'project' ? 'unassigned-worktree'
                : scope === 'shared' ? 'shared-worktree' : 'other-run'
              next.externalAlerts.push({ ...alert, label: row.slice.label, reason })
            }
          }
          if (!visibleRun || scope === 'current') {
            next.timeline.push(...row.timeline.map((event) => event.kind === 'commit'
              ? { ...event, head: event.head?.slice(0, 8) ?? null } : event))
            next.decisions.push(...row.decisions)
          }
          for (const [key, jump] of row.rosterJumps) {
            const member = liveRoster.get(key)
            if (!member || member.retired) continue
            member.jump = jump.terminalId ? 'terminal' : 'workspace'
            nextJumps.set(key, jump)
          }
          const rowMembers = visibleRun && row.slice.runScope !== 'current'
            ? (row.slice.main ? row.members.filter((entry) => entry.live && entry.member.role === 'main') : [])
            : row.slice.main
              ? row.members.filter((entry) => entry.live || entry.member.role !== 'main')
              : row.members
          for (const { member, jump, rosterKey: matchedKey, live } of rowMembers) {
            if (next.members.length >= 120) break
            const aligned = matchedKey && liveRoster.has(matchedKey) ? matchedKey : member.key
            if (liveRoster.get(aligned)?.retired) continue
            const alignedMember = aligned === member.key ? member : { ...member, key: aligned }
            if (aligned !== member.key) {
              const entry = liveRoster.get(aligned)
              if (entry) {
                alignedMember.role = entry.role
                const model = memberModel({ ...alignedMember.modelEvidence, ...entry.modelEvidence })
                Object.assign(alignedMember, model)
                Object.assign(entry, model)
                if (entry.since === null && alignedMember.since !== null) entry.since = alignedMember.since
                if (alignedMember.since === null && entry.since !== null) alignedMember.since = entry.since
                if (alignedMember.state !== 'unknown') {
                  entry.state = alignedMember.state
                  if (live) {
                    delete entry.activityUnverified
                    delete entry.offline
                  }
                }
                if (jump?.terminalId && entry.jump !== 'terminal') {
                  entry.jump = 'terminal'
                  nextJumps.set(aligned, jump)
                }
              }
            }
            next.members.push(alignedMember)
            if (jump && !nextJumps.has(aligned)) nextJumps.set(aligned, jump)
          }
        }
        for (const member of [...next.members, ...view.roster]) {
          const jump = nextJumps.get(member.key)
          if (member.jump !== 'terminal' || !jump?.terminalId) continue
          const key = opaque(JSON.stringify(['workspace-jump', member.key]))
          member.workspaceJumpKey = key
          nextJumps.set(key, { workspaceId: jump.workspaceId })
        }
        next.projectDecisions = decisions
        next.timeline.sort((a, b) => (b.at ?? -1) - (a.at ?? -1))
        next.timeline = next.timeline.slice(0, 120)
        next.decisions.sort((a, b) => b.at - a.at)
        next.decisions = next.decisions.slice(0, 120)
        limitExcerpts(next)
      }
    }
    if (!current()) return
    const alertUpdate = project && projectAlerts
      ? observeAlerts(projectAlerts, alertBaselines.get(project.id), alertsFor === project.id) : null
    const settings = alertUpdate?.notify ? await orca.settings.get().catch(() => ({})) : null
    if (!current()) return
    const nextWatch = new AbortController()
    await sources.watch(targets, () => schedule(false), nextWatch.signal)
    if (!current()) {
      nextWatch.abort()
      return
    }
    watchController.abort()
    watchController = nextWatch
    jumps = nextJumps
    unlockTargets = nextUnlockTargets
    reportTargets = nextReportTargets
    postSources = nextPostSources
    workspaceIds = nextWorkspaceIds
    routeContext = mainRoot && next.availability === 'ready' ? { root: mainRoot, authors: reviewAuthors } : null
    if (project && alertUpdate) {
      alertBaselines.set(project.id, alertUpdate.baseline)
      alertsFor = project.id
    } else if ((project && alertsFor !== project.id) || next.availability === 'non-pstack' || next.availability === 'no-project') {
      alertsFor = null
    }
    if (nextHistory) historyCache = nextHistory
    publish(next, projectAlerts)
    if (alertUpdate?.notify && asRecord(settings).notifyOnAlert === true) {
      await orca.host.call('notifications.show', { title: 'Pstack Swarm', body: '当前项目有新的关卡或熔断记录。' }).catch(() => {})
    }
  }

  let inFlight: Promise<void> | undefined
  function run(generation: number, force: boolean) {
    if (force) {
      sources.readApplicability?.invalidate?.()
      sources.readRoutes?.invalidate()
      routeContext = null
    }
    const signal = controller.signal
    const request = refresh(generation, force, signal).catch(() => {
      if (stopping || signal.aborted || generation !== serial) return
      jumps = new Map()
      unlockTargets.clear()
      reportTargets.clear()
      postSources.clear()
      routeContext = null
      publish({ ...emptySnapshot(), projects: snapshot.projects, pinned: snapshot.pinned, availability: 'unavailable' })
    }).finally(() => {
      if (inFlight === request) inFlight = undefined
    })
    inFlight = request
    return request
  }

  let queuedForce = false
  function schedule(force: boolean) {
    if (stopping) return
    queuedForce ||= force
    const generation = ++serial
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      const reload = queuedForce
      queuedForce = false
      void run(generation, reload)
    }, DEBOUNCE)
  }

  async function reload(force = true) {
    await pinReady
    if (timer) clearTimeout(timer)
    timer = undefined
    queuedForce = false
    ++serial
    await run(serial, force)
    return snapshot
  }

  async function softRefresh() {
    await pinReady
    if (!inFlight && !stopping && !timer &&
        (snapshot.at === null || Date.now() - snapshot.at >= ORCHESTRATION_INTERVAL)) run(++serial, false)
    await inFlight
    return snapshot
  }

  function readyRevision(revision: unknown) {
    return !stopping && !selections && snapshot.availability === 'ready' && revision === snapshot.revision &&
      selectedId !== null && snapshot.project === opaque(selectedId)
  }

  async function openReport(revision: number, key: string, signal: AbortSignal) {
    const target = reportTargets.get(key)
    const fresh = () => readyRevision(revision) && !signal.aborted && reportTargets.get(key) === target
    if (!target || !fresh()) return { opened: false }
    try {
      const [projectData, workspaceData, context] = await Promise.all([
        orca.host.call('project.list', {}, { signal }),
        orca.host.call('workspace.list', {}, { signal }),
        orca.host.call('workspace.readContext', {}, { signal })
      ])
      const local = workspaceData.workspaces.filter((row) => row.kind === 'worktree' && row.hostId === 'local')
      const project = projectData.projects.find((row) => row.id === target.projectId && row.path === target.primary &&
        row.hostId === 'local' && row.kind === 'git' && !row.hidden)
      if (!project || target.projectId !== (pin ?? local.find((row) => row.id === context?.workspaceId)?.projectId) ||
          !local.some((row) => row.id === target.workspaceId && row.path === target.root && row.projectId === project.id) ||
          !await stillAdmitted(target.primary)) return { opened: false }
      const checkout = await gitCheckout(target.primary, target.root)
      if (!checkout || (await readHead(checkout)).head !== target.ref.head) return { opened: false }
      if (!pin && (await orca.host.call('workspace.readContext', {}, { signal }))?.workspaceId !== context?.workspaceId) {
        return { opened: false }
      }
      const path = await boundReportPath(target.root, target.ref)
      if (!path || (await readHead(checkout)).head !== target.ref.head || !fresh()) return { opened: false }
      return await orca.host.call('editor.open', { workspaceId: target.workspaceId, path }, { signal })
    } catch {
      return { opened: false }
    }
  }

  async function postDetail(revision: number, id: string, signal: AbortSignal): Promise<PostDetail> {
    const absent = { available: false, body: null, truncated: false } as const
    const source = postSources.get(id)
    const fresh = () => readyRevision(revision) && !signal.aborted && postSources.get(id) === source
    if (!source || !fresh()) return absent
    const runId = source.runId
    let cached = inboxCache.get(runId)
    if (!cached?.inbox || Date.now() - cached.at >= ORCHESTRATION_INTERVAL) {
      let loading = inboxReloads.get(runId)
      if (!loading) {
        loading = readInbox(cli, runId, controller.signal)
        inboxReloads.set(runId, loading)
      }
      const inbox = await loading
      if (inboxReloads.get(runId) === loading) inboxReloads.delete(runId)
      if (!readyRevision(revision) || postSources.get(id) !== source) return absent
      if (inboxCache.get(runId) === cached) inboxCache.set(runId, { at: Date.now(), inbox })
      cached = inboxCache.get(runId)
    }
    if (!fresh() || !cached?.inbox) return absent
    const rows = cached.inbox.rows
    const detail = rows === source.rows ? source : source.recheck(rows)
    if (!detail) return absent
    const { text, truncated } = redactText(detail.body, 8192, detail.role)
    return { available: true, body: text, truncated }
  }

  async function openCanvas(signal: AbortSignal, intent?: CanvasIntent) {
    await pinReady
    if (stopping || signal.aborted || selections) return { opened: false }
    const requestedPin = pin
    const revision = snapshot.revision
    const projectKey = snapshot.project
    if (intent && (!readyRevision(revision) || !canvasTargetsPresent(snapshot, intent))) return { opened: false }
    const opening = ++canvasOpen
    pendingCanvasIntent = null
    try {
      const [projectData, workspaceData, context] = await Promise.all([
        orca.host.call('project.list', {}, { signal }),
        orca.host.call('workspace.list', {}, { signal }),
        orca.host.call('workspace.readContext', {}, { signal })
      ])
      const local = workspaceData.workspaces.filter((row) => row.kind === 'worktree' && row.hostId === 'local')
      const active = local.find((row) => row.id === context?.workspaceId)
      const project = projectData.projects.find((row) => row.id === (requestedPin ?? active?.projectId) &&
        row.hostId === 'local' && row.kind === 'git' && !row.hidden)
      if (!project || !await stillAdmitted(project.path) || signal.aborted || pin !== requestedPin || stopping) {
        return { opened: false }
      }
      if (intent && projectKey !== opaque(project.id)) return { opened: false }
      const workspace = active?.projectId === project.id ? active :
        local.find((row) => row.projectId === project.id && row.path === project.path)
      if (!workspace || await canonicalDirectory(workspace.path) !== workspace.path ||
          !(await gitCheckout(project.path, workspace.path))) return { opened: false }
      if (!requestedPin && (await orca.host.call('workspace.readContext', {}, { signal }))?.workspaceId !== active?.id) {
        return { opened: false }
      }
      if (!await stillAdmitted(project.path) || stopping || signal.aborted || pin !== requestedPin || selections ||
          !await ensureCanvasPointer(workspace.path, signal)) return { opened: false }
      if (stopping || signal.aborted || pin !== requestedPin || selections) return { opened: false }
      if (!requestedPin && (await orca.host.call('workspace.readContext', {}, { signal }))?.workspaceId !== active?.id) {
        return { opened: false }
      }
      const result = await orca.host.call('editor.open', { workspaceId: workspace.id, path: CANVAS_PATH }, { signal })
      if (result.opened && intent && projectKey && opening === canvasOpen && readyRevision(revision) && !signal.aborted &&
          pin === requestedPin && snapshot.project === projectKey) {
        pendingCanvasIntent = { intent, stream, project: projectKey, revision, expiresAt: Date.now() + CANVAS_INTENT_TTL }
        orca.panels.post('swarm.intent', pendingCanvasIntent)
      }
      return result
    } catch {
      return { opened: false }
    }
  }

  const disposables = [
    orca.commands.register(OPEN_CANVAS, async (_args, { signal }) =>
      (await openCanvas(signal)).opened ? undefined : '无法打开 Swarm 面板。请检查本机工作树及 .orca 指针。'),
    orca.panels.handle('swarm.openCanvas', (value, context) => {
      assertCaller(context)
      const { sliceKey, taskId, tab, detail } = validInput(value, [], ['sliceKey', 'taskId', 'tab', 'detail'])
      if ((sliceKey != null && !opaqueKey(sliceKey)) || (taskId != null && !opaqueKey(taskId)) ||
          (tab != null && tab !== 'progress' && tab !== 'board' && tab !== 'members') ||
          (detail !== undefined && typeof detail !== 'boolean')) throw invalid()
      const intent = sliceKey || taskId || tab || detail ? value : undefined
      return openCanvas(context.signal, intent)
    }),
    orca.panels.handle('swarm.consumeIntent', (value, context) => {
      assertCaller(context)
      if (context.panel.contributionId !== CANVAS || (value !== undefined && value !== null)) throw invalid()
      const intent = pendingCanvasIntent
      pendingCanvasIntent = null
      return intent && readyRevision(intent.revision) && intent.project === snapshot.project && Date.now() < intent.expiresAt
        ? intent : null
    }),
    orca.panels.handle('swarm.openReport', (value, context) => {
      assertCaller(context)
      const { revision, key } = validInput(value, ['revision', 'key'])
      if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0 || !opaqueKey(key)) throw invalid()
      return openReport(revision, key, context.signal)
    }),
    orca.panels.handle('swarm.post.detail', (value, context) => {
      assertCaller(context)
      const { revision, postId } = validInput(value, ['revision', 'postId'])
      if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0 || !opaqueKey(postId)) throw invalid()
      return postDetail(revision, postId, context.signal)
    }),
    orca.panels.handle('swarm.routes', async (value, context) => {
      assertCaller(context)
      const { revision, taskId } = validInput(value, ['revision'], ['taskId'])
      if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0 ||
          (taskId !== undefined && !opaqueKey(taskId))) throw invalid()
      const source = routeContext
      const author = typeof taskId === 'string' && source?.authors.get(taskId) || undefined
      const fresh = () => readyRevision(revision) && routeContext === source && !context.signal.aborted
      if (!source || !sources.readRoutes || (taskId !== undefined && !author) || !fresh()) return null
      try {
        if (!await stillAdmitted(source.root) || !fresh()) return null
        const routes = await sources.readRoutes(source.root, author)
        return fresh() ? routes : null
      } catch {
        return null
      }
    }),
    orca.panels.handle('swarm.selectRun', async (value, context) => {
      await pinReady
      assertCaller(context)
      const { runId } = validInput(value, ['runId'])
      if (stopping || selections || !selectedId || snapshot.project !== opaque(selectedId)) throw invalid()
      const run = memberCache?.source.runs.find((item) => typeof runId === 'string' && opaque(item.id) === runId)
      if (runId !== null && (!run || !snapshot.runs.some((item) => item.id === runId))) throw invalid()
      runSelections.set(selectedId, run?.id ?? null)
      routeContext = null
      return reload(false)
    }),
    orca.panels.handle('swarm.get', (value, context) => {
      assertCaller(context)
      if (value !== undefined && value !== null) throw invalid()
      return snapshot
    }),
    orca.panels.handle('swarm.refresh', (value, context) => {
      assertCaller(context)
      if (value == null) return reload()
      const { force } = validInput(value, [], ['force'])
      if (force !== undefined && typeof force !== 'boolean') throw invalid()
      return force === false ? softRefresh() : reload()
    }),
    orca.panels.handle('swarm.select', async (value, context) => {
      await pinReady
      assertCaller(context)
      const { key } = validInput(value, ['key'])
      const project = typeof key === 'string' ? projects.get(key) : undefined
      if (key !== null && !project) throw invalid()
      const nextPin = project?.id ?? null
      if (nextPin === pin) return snapshot
      unlock?.invalidate()
      selections += 1
      const write = storageWrite.then(() => orca.storage.set(PIN, nextPin))
      storageWrite = write.then(() => {}, () => {})
      try {
        await write
      } finally {
        selections -= 1
      }
      if (stopping) return snapshot
      if (nextPin && nextPin !== selectedId) alertsFor = null
      pin = nextPin
      reset()
      return reload()
    }),
    orca.panels.handle('swarm.focus', async (value, context): Promise<FocusResult> => {
      assertCaller(context)
      const { revision, key } = validInput(value, ['revision', 'key'])
      const target = typeof key === 'string' ? jumps.get(key) : undefined
      if (!target || revision !== snapshot.revision) return { result: 'unavailable' }
      const fresh = () => !stopping && !context.signal.aborted && revision === snapshot.revision && jumps.get(key as string) === target
      try {
        if (target.terminalId) {
          const listed = await orca.host.call('terminal.list', { workspaceId: target.workspaceId }, { signal: context.signal })
          if (!fresh() || !listed.terminals.some((terminal) => terminal.id === target.terminalId)) return { result: 'unavailable' }
          const answer = await orca.host.call('terminal.focus', { terminalId: target.terminalId }, { signal: context.signal })
          return { result: answer.focused ? 'terminal' : 'unavailable' }
        }
        if (!fresh()) return { result: 'unavailable' }
        const answer = await orca.host.call('workspace.open', { workspaceId: target.workspaceId }, { signal: context.signal })
        return { result: answer.opened ? 'workspace' : 'unavailable' }
      } catch {
        return { result: 'unavailable' }
      }
    }),
    orca.events.on('workspace.changed', ({ context }) => {
      const id = context?.workspaceId
      if (id !== focused) unlock?.invalidate()
      if (id !== focused && !pin && (!id || !workspaceIds.has(id))) reset()
      focused = id
      schedule(false)
    }),
    orca.events.on('workspace.created', () => {
      unlock?.invalidate()
      listCache = null
      memberCache = null
      schedule(false)
    }),
    orca.events.on('workspace.removed', ({ workspaceId, workspaceListId }) => {
      unlock?.invalidate()
      if (workspaceIds.has(workspaceListId ?? workspaceId)) reset()
      agentCache.clear()
      listCache = null
      memberCache = null
      schedule(false)
    }),
    orca.events.on('agent.status.changed', ({ workspaceId, workspaceListId, sessionId, terminalId, paneKey }) => {
      const id = workspaceListId ?? workspaceId
      if (!id || !workspaceIds.has(id)) return
      inboxCache.clear()
      const tree = listCache?.data.trees.find((tree) => tree.id === id || tree.workspaceId === id)
      if (tree && memberCache && !memberCache.source.members.some((member) =>
        member.workspace === tree.id && matchesAgent(member, { sessionId, terminalId }))) {
        const now = Date.now()
        for (const [key, at] of agentRetries) if (now - at >= ORCHESTRATION_INTERVAL) agentRetries.delete(key)
        const key = JSON.stringify([tree.id, sessionUuid(sessionId) ?? terminalId ?? paneKey])
        if (!agentRetries.has(key)) {
          agentRetries.set(key, now)
          memberCache.stale = true
        }
      }
      schedule(false)
    })
  ]

  const pinReady = orca.storage.get(PIN).catch(() => null).then((value) => {
    if (stopping) return
    if (typeof value === 'string' && value.length <= 128) pin = value
    schedule(false)
  })

  return () => {
    stopping = true
    if (timer) clearTimeout(timer)
    controller.abort()
    sources.readRoutes?.invalidate()
    watchController.abort()
    unlock?.dispose()
    for (const item of disposables) item.dispose()
  }
}

let stop: (() => void) | undefined

export default function activate(orca: OrcaWorkerApi) {
  stop = activateWorker(orca, {
    cli: readCli, home: HOME, watch: attachWatchers, readApplicability: createApplicabilityReader(HOME),
    readRoutes: createRouteReader(HOME),
    unlock: createUnlockRunner(HOME)
  })
}

export function deactivate() {
  stop?.()
  stop = undefined
}
