import { createHmac, randomBytes } from 'node:crypto'
import { join } from 'node:path'
import type { HostResult } from 'orca/host'
import type { OrcaWorkerApi, PanelRequestContext } from 'orca/worker'
import { CANVAS_PATH, ensureCanvasPointer } from './canvas.ts'
import { createApplicabilityReader } from './kit.ts'
import type { ReadApplicability } from './kit.ts'
import { boundReportPath, commits, healthStatus, parseMetrics, readEvidence, safeLabel } from './evidence.ts'
import { attachWatchers, CACHE, canonicalDirectory, gitCheckout, gitHash, HOME, ignoreReposPath, isPstackProject, json, MODELS, readCli, readFile, readHead, readIgnoredProjects, VERIFY_RUNS, within } from './local.ts'
import type { DispatchIdentity, ReadCli, WatchTarget } from './local.ts'
import { agentState, configuredReviewer, githubRepository, matchesAgent, readInBatches, readOrchestration, readRunDetails, safeModel, sessionUuid, settledRun, taskRole, watchPrReadiness, withHistoryPage } from './orchestration.ts'
import type { MemberObservation, Orchestration, RunObservation } from './orchestration.ts'
import { asRecord, CANVAS, CANVAS_INTENT_TTL, CIRCUIT_UNLOCK_LIMIT, CI_UNCONFIRMED_LABEL, emptyEvidence, emptySnapshot, isSwarmSurface, OPEN_CANVAS, recordList, timestamp, unlockQuotaAvailable } from './protocol.ts'
import type { Alert, CanvasIntent, CanvasNavigation, ExternalAlert, FocusResult, Member, PostDetail, ReportRef, RunScope, Slice, Snapshot, TimelineEvent } from './protocol.ts'
import { redactText } from './redaction.ts'
import { createUnlockRunner, registerUnlock, unlockAudit, unlockMetrics } from './unlock.ts'
import type { UnlockRunner, UnlockTarget } from './unlock.ts'
import { automaticRun, historyInboxRuns, readInbox, rosterKey, swarmView, verifiedGates, watchPrHandoff } from './swarm.ts'
import type { InboxPostSource, WorktreeView } from './swarm.ts'

type ProjectRow = { id: string; name: string; path: string }

type Jump = { workspaceId: string; terminalId?: string }
type ReportTarget = { root: string; primary: string; projectId: string; workspaceId: string; ref: ReportRef }
type Inventory = { id: string; workspaceId: string; identity: string | null; path: string; head: string | null;
  displayName: unknown; isMainWorktree: boolean; managed: boolean; botManaged: boolean;
  active: boolean; coordinator: boolean; comment: unknown; linkedPR: unknown; inReview: boolean }
type Sources = {
  cli: ReadCli
  home: string
  watch: typeof attachWatchers
  evidence?: typeof readEvidence
  readApplicability?: ReadApplicability
  unlock?: UnlockRunner
}
type Observation = {
  at: number
  scope: string
  facts: Orchestration
  inbox: Map<string, { run: RunObservation; rows: Record<string, unknown>[] }>
  stale: boolean
}

const PIN = 'pinnedProject'
const ORCHESTRATION_INTERVAL = 20_000
const DEBOUNCE = 200
const MAX_TREES = 100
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
  if (ready) return 5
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
    (!intent.taskId || snapshot.tasks.some((task) => task.id === intent.taskId))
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

function summary(data: Snapshot) {
  if (data.availability === 'non-pstack') {
    return { id: 'pstack', text: 'Pstack · 非工作流项目', tone: 'neutral' as const, tooltip: '当前项目未启用 pstack 工作流' }
  }
  const gates = data.alerts.filter((alert) => alert.kind !== 'circuit').length
  const circuit = data.slices.some((slice) => slice.circuitOpen)
  const complete = data.availability === 'ready' && data.orchestration === 'available' &&
    !data.inventoryTruncated && data.historyScope?.gatesChecked === data.runCount &&
    (!data.selectedRun || data.runCount === 1)
  const slices = data.slices.filter((slice) => !data.selectedRun || slice.runScope === 'current')
  const unconfirmed = slices.filter((slice) => slice.ci?.status === 'unconfirmed').length
  const circuitKnown = data.availability === 'ready' && !data.inventoryTruncated && data.metrics === 'available' &&
    data.slices.length > 0 && data.slices.every((slice) => slice.failures !== null)
  const health = { pass: '正常', fail: '异常', stale: '陈旧', unknown: '未知' }[data.health]
  return {
    id: 'pstack', text: `待 Gate ${complete ? gates : gates ? `≥${gates}` : '未知'} · ${circuit ? '已熔断' : circuitKnown ? '未熔断' : '熔断未知'} · 主机${health}${unconfirmed ? ` · ${CI_UNCONFIRMED_LABEL} ${unconfirmed}` : ''}`,
    tone: circuit || data.health === 'fail' ? 'danger' as const : gates > 0 || unconfirmed > 0 ? 'warning' as const : 'neutral' as const,
    tooltip: `${data.projects.find((project) => project.key === data.project)?.label ?? '无聚焦项目'} · 本机健康 · 点击开合右侧栏，活动栏可选 Pstack Swarm`
  }
}

function worktreeScope(
  workspace: string, members: MemberObservation[], source: Orchestration,
  dispatch: DispatchIdentity | null, selected?: RunObservation
): RunScope {
  if (!selected) return 'project'
  if (dispatch?.run && dispatch.run !== selected.id) return 'other'
  const active = new Set(members.filter((member) => member.state !== 'done').map((member) => member.run))
  if (dispatch?.run === selected.id) return [...active].some((id) => id !== selected.id) ? 'shared' : 'current'
  if (source.tasksComplete === false) return 'shared'
  const explicit = source.runs.filter((run) => run.taskWorkspaces.has(workspace))
  const current = explicit.includes(selected) || members.some((member) => member.run === selected.id)
  if (!current) {
    if (active.size > 1 || explicit.length > 1) return 'shared'
    return explicit.length || members.length ? 'other' : dispatch ? 'current' : 'project'
  }
  if (explicit.length === 1 && explicit[0] === selected &&
      !members.some((member) => member.run !== selected.id && member.state !== 'done' && member.task)) return 'current'
  return explicit.some((run) => run !== selected) || [...active].some((id) => id !== selected.id) ? 'shared' : 'current'
}

export function activateWorker(orca: OrcaWorkerApi, sources: Sources): () => void {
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
  let observation: Observation | null = null
  const agentRetries = new Map<string, number>()
  const agentCache = new Map<string, { at: number; agents: HostResult<'agents.list'>['agents'] }>()
  let listCache: { at: number; root: string; data: NonNullable<ReturnType<typeof inventory>> } | null = null
  let selectedId: string | null = null
  let historyPage = 0
  const runSelections = new Map<string, string | null>()
  const cliRequests = new Set<Promise<Record<string, unknown>>>()
  let postSources = new Map<string, InboxPostSource>()
  let reportTargets = new Map<string, ReportTarget>()
  let pendingCanvasIntent: CanvasNavigation | null = null
  let canvasOpen = 0
  let serial = 0
  let alertsFor: string | null = null
  let previousAlerts = new Set<string>()
  let storageWrite = Promise.resolve()
  let selections = 0
  let unlockTargets = new Map<string, UnlockTarget>()
  const homeDir = sources.home
  const cache = sources.home === HOME ? CACHE : join(homeDir, '.cache/orca-pstack-kit')
  const models = sources.home === HOME ? MODELS : join(homeDir, '.agents/pstack-models.md')
  const metricsPath = join(cache, 'review-metrics.jsonl')
  const healthPath = join(cache, 'last-orca-health.json')
  const baseTargets = [metricsPath, healthPath, models, ignoreReposPath(homeDir)].map((path) => ({ root: homeDir, path }))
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

  function publish(next: Snapshot) {
    if (stopping) return
    const pending = pendingCanvasIntent
    const sameScope = next.availability === 'ready' && next.project === snapshot.project &&
      next.pinned === snapshot.pinned && next.selectedRun === snapshot.selectedRun
    snapshot = { ...next, stream, revision: snapshot.revision + 1 }
    pendingCanvasIntent = pending && sameScope && pending.project === snapshot.project &&
      pending.expiresAt > Date.now() && canvasTargetsPresent(snapshot, pending.intent)
      ? { ...pending, revision: snapshot.revision } : null
    orca.panels.post('swarm.snapshot', snapshot)
    const item = summary(snapshot)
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
    unlock?.invalidate()
    unlockTargets.clear()
    controller.abort()
    controller = new AbortController()
    watchController.abort()
    jumps = new Map()
    workspaceIds = new Set()
    selectedId = null
    historyPage = 0
    postSources.clear()
    reportTargets.clear()
    alertsFor = null
    previousAlerts.clear()
    observation = null
    agentRetries.clear()
    agentCache.clear()
    listCache = null
    publish({ ...emptySnapshot(), projects: snapshot.projects, pinned: pin ? opaque(pin) : null })
  }

  async function refresh(generation: number, force: boolean, navigate: boolean, signal: AbortSignal) {
    const startedAt = Date.now()
    const current = () => !stopping && !signal.aborted && generation === serial
    const read: ReadCli = async (query, querySignal) => {
      while (current() && cliRequests.size >= 4) await Promise.race(cliRequests).catch(() => {})
      if (!current() || querySignal.aborted) throw invalid()
      const request = sources.cli(query, querySignal)
      cliRequests.add(request)
      try {
        return await request
      } finally {
        cliRequests.delete(request)
      }
    }
    const [projectData, workspaceData, context, healthFile, metricsFile, modelFile, ignored] = await Promise.all([
      orca.host.call('project.list', {}, { signal }).catch(() => null),
      orca.host.call('workspace.list', {}, { signal }).catch(() => null),
      orca.host.call('workspace.readContext', {}, { signal }).catch(() => null),
      readFile(homeDir, healthPath),
      readFile(homeDir, metricsPath, 2 * 1024 * 1024, true),
      readFile(homeDir, models),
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
      configuredReviewer: configuredReviewer(modelFile?.text ?? ''),
      availability: !projectData || !workspaceData || !ignored || (pin && !project) || (candidate && !mainRoot) ? 'unavailable'
        : project ? 'ready' : candidate ? 'non-pstack' : 'no-project'
    }
    if (project?.id !== selectedId) {
      sources.readApplicability?.invalidate?.()
      unlock?.invalidate()
      unlockTargets.clear()
      jumps = new Map()
      workspaceIds = new Set()
      listCache = null
      observation = null
      agentRetries.clear()
      agentCache.clear()
      historyPage = 0
      selectedId = project?.id ?? null
    }
    const targets: WatchTarget[] = [...baseTargets]
    const nextJumps = new Map<string, Jump>()
    const nextUnlockTargets = new Map<string, UnlockTarget>()
    const nextReportTargets = new Map<string, ReportTarget>()
    const nextPostSources = new Map<string, InboxPostSource>()
    const nextWorkspaceIds = new Set<string>()
    let nextObservation: Observation | null = null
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
      const listFresh = listCache?.root === mainRoot && Date.now() - listCache.at < ORCHESTRATION_INTERVAL
      const cached = !force && !navigate && listFresh ? listCache?.data : null
      const list = cached ?? await read({ kind: 'trees', projectPath: project.path }, signal)
        .then((response) => inventory(response, project)).catch(() => null)
      if (!current()) return
      if (!list) {
        next.availability = 'unavailable'
        listCache = null
      } else {
        if (!await checkAdmission()) return
        if (!cached) listCache = { at: Date.now(), root: mainRoot, data: list }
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
        const mainHead = mainCheckout ? (await readHead(mainCheckout)).head : null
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
              readApplicability: sources.readApplicability, requiresDispatch: tree.managed } : undefined
          const evidence = checkout && root && current() ? await readTreeEvidence(root, key, head, metrics, options) : null
          return { tree, key, root, main, checkout, first, head, evidence }
        }))
        if (!current() || !await checkAdmission()) return

        const identities = new Map<string, DispatchIdentity[]>()
        const gateTrees = checkouts.map(({ tree, main, evidence }) => {
          const dispatch = evidence?.dispatch
          if (!main && dispatch) identities.set(tree.id, [dispatch, ...evidence.dispatchHistory])
          return { id: tree.id, dispatch, tier: evidence?.tier, explore: evidence?.explore }
        })
        let selected = runSelections.get(project.id)
        const scope = JSON.stringify([project.id, mainRoot, list.partial, gateTrees, [...identities],
          [...hostWorkspaces.values()].map(({ id, path }) => [id, path]),
          checkouts.map(({ tree, root, head }) => [tree.id, tree.identity, root, head])])
        const previous = observation
        const incompleteInventory = list.partial || workspaceData?.truncated === true
        const fresh = () => !!previous && !force && !incompleteInventory && !previous.stale && previous.scope === scope &&
          Date.now() >= previous.at && Date.now() - previous.at < ORCHESTRATION_INTERVAL
        const cachedFacts = previous && fresh() ? withHistoryPage(previous.facts, historyPage) : null
        const planned = cachedFacts ? historyInboxRuns(cachedFacts, selected, verifiedGates(cachedFacts.runs, gateTrees).runs) : []
        const refreshRuns = new Set(planned.filter((run) => !previous?.inbox.has(run.id)).map(({ id }) => id))
        // A navigation may reuse complete reads. Any newly requested inbox must follow a current
        // member read and a current task read, including when the window is still fresh.
        let reuseView = cachedFacts && !navigate && refreshRuns.size === 0
        let facts = reuseView ? cachedFacts : await readOrchestration(read, project.id, signal, identities, selected, historyPage,
          cachedFacts ? { source: cachedFacts, refreshRuns, fresh } : undefined)
        if (!current() || !await checkAdmission()) return
        if ((reuseView || facts.reused) && !fresh()) {
          reuseView = false
          facts = await readOrchestration(read, project.id, signal, identities, selected, historyPage)
          if (!current() || !await checkAdmission()) return
        }
        if (selected && facts.revokedRun === selected) {
          runSelections.delete(project.id)
          selected = undefined
        }
        historyPage = facts.history?.page ?? 0
        const gates = verifiedGates(facts.runs, gateTrees)
        const inboxRuns = historyInboxRuns(facts, selected, gates.runs)
        const reuse = !!previous && (reuseView || facts.reused) && fresh()
        const loaded = reuse ? new Map(previous.inbox) : new Map<string, { run: RunObservation; rows: Record<string, unknown>[] }>()
        const missing = inboxRuns.filter((run) => !loaded.has(run.id) || (!reuseView && !settledRun(run)))
        const details = await readRunDetails(read, signal, facts, missing)
        if (!current()) return
        next.orchestration = details.state
        next.inventoryTruncated = list.partial
        next.metrics = metrics.state
        next.metricsReason = metrics.reason
        const inboxRows = await readInBatches(missing, async ({ id }) =>
          [id, await readInbox(read, id, signal)] as const)
        if (!current()) return
        for (const [id, rows] of inboxRows) {
          if (rows) loaded.set(id, { run: details.runs.find((run) => run.id === id)!, rows })
          else loaded.delete(id)
        }
        const inbox = new Map(inboxRuns.flatMap(({ id }) => {
          const entry = loaded.get(id)
          return entry ? [[id, entry.rows] as const] : []
        }))
        const orchestration = { ...details, runs: details.runs.map((run) => {
          const detail = inbox.has(run.id) ? loaded.get(run.id)?.run : undefined
          return detail ? { ...run, at: detail.at, goal: detail.goal, coordinator: detail.coordinator } : run
        }) }
        nextObservation = { at: reuse ? previous.at : startedAt, facts, scope, inbox: loaded,
          stale: incompleteInventory || details.state !== 'available' || inboxRows.some(([, rows]) => !rows) }
        const handoffs = orchestration.runs.flatMap((run) => (inbox.get(run.id) ?? []).flatMap((row) => {
          const handoff = watchPrHandoff(run, row, prRepository)
          return handoff ? [handoff] : []
        }))

        const checkedTrees = await Promise.all(checkouts.map(async (entry, index) => {
          const last = entry.checkout ? await readHead(entry.checkout) : null
          const consistent = entry.head !== null && entry.head === last?.head
          const explore = entry.evidence?.explore ?? false
          const linked = prNumber(entry.tree.linkedPR)
          const readiness = consistent && entry.tree.inReview && !explore && linked !== null
            ? watchPrReadiness(entry.evidence?.watchPrReceipt ?? null, entry.tree.comment, linked, prRepository, entry.head, handoffs) : null
          return { ...entry, index, last, consistent, explore, linked, readiness }
        }))
        if (!current() || !await checkAdmission()) return
        let visibleRun = orchestration.runs.find((run) => run.id === selected)
        if (selected === undefined) {
          const previewTrees = new Map(checkedTrees.map(({ tree, evidence }) =>
            [tree.id, { path: null, label: '', jump: null, reviewDispatches: evidence?.reviewDispatches }]))
          const slices = checkedTrees.map(({ key, main, linked, readiness }) => ({
            ...emptyEvidence(), key, main, pr: linked,
            ci: readiness ? { status: readiness.status, at: readiness.at, armedAt: readiness.armedAt } : undefined
          }) as Slice)
          const pendingRuns = new Set<string>()
          const pendingSlices = new Set<string>()
          swarmView(orchestration, null, previewTrees, metrics, inbox, opaque, !list.partial,
            undefined, { repository: prRepository, slices }, pendingRuns, pendingSlices)
          const candidate = automaticRun(orchestration, gates.runs, pendingRuns)
          if (candidate && inbox.has(candidate.id) && !checkedTrees.some(({ tree, key, main, evidence, consistent, readiness }) => {
            const projectAlert = !facts.tasksComplete && (evidence?.circuitOpen || readiness?.status === 'ready' ||
              readiness?.status === 'unconfirmed' || readiness?.mergeRestriction || (consistent && !evidence?.explore &&
                (evidence?.verify === 'fail' || evidence?.verify === 'invalid' || evidence?.crossReview === 'fail')))
            if (!projectAlert && !pendingSlices.has(key) && !gates.byTree.get(tree.id)?.has(candidate.id)) return false
            return worktreeScope(tree.id, orchestration.members.filter((m) => m.workspace === tree.id),
              orchestration, main ? null : evidence?.dispatch ?? null, candidate) !== 'current'
          })) visibleRun = candidate
        }

        const rows = await Promise.all(checkedTrees.map(async ({
          tree, key, root, main, checkout, first, last, head, consistent, explore, linked, readiness, evidence, index
        }) => {
          const dispatch = evidence?.dispatch ?? null
          const membersOfTree = orchestration.members.filter((member) => member.workspace === tree.id)
          const runScope = worktreeScope(tree.id, membersOfTree, orchestration, main ? null : dispatch, visibleRun)
          const observed = visibleRun && runScope === 'current' ? membersOfTree.filter((member) => member.run === visibleRun.id) : membersOfTree
          const gateRuns = gates.byTree.get(tree.id)
          const gate1 = Boolean(gateRuns && (visibleRun && runScope === 'current' ? gateRuns.has(visibleRun.id) : gateRuns.size > 0))
          const tier = evidence?.tier ?? (gate1 ? 'L3' : null)
          const ready = readiness?.status === 'ready'
          const slice: Slice = {
            ...emptyEvidence(),
            explore, mergeRestriction: readiness?.mergeRestriction ?? null,
            ci: readiness ? { status: readiness.status, at: readiness.at, armedAt: readiness.armedAt } : undefined,
            key, label: main ? 'main' : safeLabel(tree.displayName, `工作树 ${index + 1}`), main,
            botManaged: tree.botManaged,
            head: consistent ? head.slice(0, 8) : null, pr: linked, tier: tier ?? null, stage: null,
            implementation: null,
            review: consistent ? evidence?.review ?? null : null, failures: evidence?.failures ?? null,
            circuitOpen: evidence?.circuitOpen ?? false,
            lastRound: evidence?.lastRound ?? null, receiptHead: evidence?.receiptHead ?? null,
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
          if (gate1) alerts.push({ slice: key, kind: 'gate1' })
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
          const hasCommit = timeline.some((event) => event.kind === 'commit' && event.head === slice.head)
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
            const reviewProvider = observation && evidence?.reviewDispatches.get(observation.dispatch)
            if ((role === 'implementer' || role === 'member') && (agent.state !== 'done' || terminalId || agent.sessionId)) {
              liveImplementation = true
            }
            members.push({
              member: {
                key: opaque(`${tree.id}:${terminalId ?? session ?? memberIndex}`), slice: key, role,
                engine: safeLabel(agent.agent, '') || observation?.engine || safeLabel(reviewProvider?.engine, '') || null,
                model: observation?.model ?? safeModel(reviewProvider?.model),
                state: agentState(agent.state), since: timestamp(agent.stateStartedAt), jump: terminalId ? 'terminal' : 'workspace'
              },
              jump: { workspaceId: workspace, terminalId },
              rosterKey: observation ? rosterKey(opaque, observation) : undefined,
              live: true
            })
          }
          for (const member of observed.slice(0, 30)) {
            if ((member.session && usedSessions.has(member.session)) ||
                (!member.session && member.terminal && usedTerminals.has(member.terminal))) continue
            if (member.session) usedSessions.add(member.session)
            if (member.terminal) usedTerminals.add(member.terminal)
            const reviewProvider = evidence?.reviewDispatches.get(member.dispatch)
            members.push({
              member: {
                key: opaque(`${tree.id}:${member.dispatch}`), slice: key, role: roles.get(member) ?? 'member',
                engine: member.engine || safeLabel(reviewProvider?.engine, '') || null,
                model: member.model ?? safeModel(reviewProvider?.model), state: member.state, since: null,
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
            reviewDispatchByReviewId: evidence?.reviewDispatchByReviewId
          }
          const rosterJumps = new Map<string, Jump>()
          if (workspace) for (const member of observed) {
            const exact = roster.find((agent) => agent.terminalId && matchesAgent(member, agent))
            rosterJumps.set(rosterKey(opaque, member), { workspaceId: workspace, terminalId: exact?.terminalId ?? undefined })
          }
          return {
            id: tree.id, treeView, rosterJumps, slice, members, timeline, alerts,
            decisions: evidence?.decisions ?? [], targets: rowTargets, latestReview: consistent ? evidence?.latestReview : null
          }
        }))
        if (!current() || !await checkAdmission()) return
        if (sources.readApplicability && mainCheckout && (await readHead(mainCheckout)).head !== mainHead) {
          if (current()) schedule(false)
          return
        }
        const trees = new Map(rows.map((row) => [row.id, row.treeView]))
        const view = swarmView(orchestration, visibleRun?.id ?? null, trees, metrics, inbox, opaque, !list.partial, nextPostSources,
          { repository: prRepository, slices: rows.map(({ slice }) => slice) })
        if (visibleRun && typeof selected === 'string' && view.historyScope) delete view.historyScope.batch
        const failedRuns = inboxRuns.length - inbox.size
        if (failedRuns) view.inboxScope.failedRuns = failedRuns
        Object.assign(next, view)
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
          next.slices.push(row.slice)
          targets.push(...row.targets)
          if (visibleRun && row.slice.runScope !== 'current') {
            if (row.slice.runScope === 'other' || row.slice.runScope === 'shared') {
              const reason: ExternalAlert['reason'] = row.slice.runScope === 'other' ? 'other-run' : 'shared-worktree'
              next.externalAlerts.push(...row.alerts.map((alert) => ({ ...alert, label: row.slice.label, reason })))
            }
          } else {
            next.alerts.push(...row.alerts)
            next.timeline.push(...row.timeline)
            next.decisions.push(...row.decisions)
          }
          for (const [key, jump] of row.rosterJumps) {
            const member = liveRoster.get(key)
            if (!member) continue
            member.jump = jump.terminalId ? 'terminal' : 'workspace'
            nextJumps.set(key, jump)
          }
          const rowMembers = visibleRun && row.slice.runScope !== 'current'
            ? (row.slice.main ? row.members.filter((entry) => entry.live && entry.member.role === 'main') : [])
            : row.slice.main
              ? row.members.filter((entry) => entry.live || entry.member.role !== 'main')
              : row.members
          for (const { member, jump, rosterKey: matchedKey } of rowMembers) {
            if (next.members.length >= 120) break
            const aligned = matchedKey && liveRoster.has(matchedKey) ? matchedKey : member.key
            const alignedMember = aligned === member.key ? member : { ...member, key: aligned }
            if (aligned !== member.key) {
              const entry = liveRoster.get(aligned)
              if (entry) {
                alignedMember.role = entry.role
                entry.engine = entry.engine ?? alignedMember.engine
                entry.model = entry.model ?? alignedMember.model
                alignedMember.engine ??= entry.engine
                alignedMember.model ??= entry.model
                if (entry.since === null && alignedMember.since !== null) entry.since = alignedMember.since
                if (alignedMember.since === null && entry.since !== null) alignedMember.since = entry.since
                if (alignedMember.state !== 'unknown') entry.state = alignedMember.state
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
        next.timeline.sort((a, b) => (b.at ?? -1) - (a.at ?? -1))
        next.timeline = next.timeline.slice(0, 120)
        next.decisions.sort((a, b) => b.at - a.at)
        next.decisions = next.decisions.slice(0, 120)
        limitExcerpts(next)
      }
    }
    if (!current()) return
    if (nextObservation && nextObservation.at < startedAt && Date.now() - nextObservation.at >= ORCHESTRATION_INTERVAL) {
      return refresh(generation, true, false, signal)
    }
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
    observation = nextObservation
    publish(next)
    const alerts = new Set(next.alerts.map(({ kind, slice }) => `${slice}:${kind}`))
    const notify = alertsFor === selectedId && [...alerts].some((alert) => !previousAlerts.has(alert))
    previousAlerts = alerts
    alertsFor = selectedId
    if (notify) {
      const settings = await orca.settings.get().catch(() => ({}))
      if (current() && asRecord(settings).notifyOnAlert === true) {
        await orca.host.call('notifications.show', { title: 'Pstack Swarm', body: '当前项目有新的关卡或熔断记录。' }).catch(() => {})
      }
    }
  }

  let inFlight: Promise<void> | undefined
  function run(generation: number, force: boolean, navigate = false) {
    if (force) sources.readApplicability?.invalidate?.()
    const signal = controller.signal
    const request = refresh(generation, force, navigate, signal).catch(() => {
      if (stopping || signal.aborted || generation !== serial) return
      jumps = new Map()
      unlockTargets.clear()
      reportTargets.clear()
      postSources.clear()
      observation = null
      publish({ ...emptySnapshot(), projects: snapshot.projects, pinned: snapshot.pinned, availability: 'unavailable' })
    }).finally(() => {
      if (inFlight === request) inFlight = undefined
    })
    inFlight = request
    return request
  }

  let queuedForce = false
  function supersede() {
    controller.abort()
    controller = new AbortController()
    return ++serial
  }
  function schedule(force: boolean) {
    if (stopping) return
    queuedForce ||= force
    const generation = supersede()
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      const reload = queuedForce
      queuedForce = false
      void run(generation, reload)
    }, DEBOUNCE)
  }

  async function reload(force = true, navigate = false) {
    await pinReady
    if (timer) clearTimeout(timer)
    timer = undefined
    force ||= queuedForce
    queuedForce = false
    await run(supersede(), force, navigate)
    return snapshot
  }

  async function softRefresh() {
    await pinReady
    if (!inFlight && !stopping && !timer &&
        (snapshot.at === null || Date.now() - (observation?.at ?? snapshot.at) >= ORCHESTRATION_INTERVAL)) run(supersede(), false)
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
    if (!source || signal.aborted || !readyRevision(revision) || !observation || timer) return absent
    const { project, selectedRun } = snapshot
    if (Date.now() - observation.at >= ORCHESTRATION_INTERVAL) await softRefresh()
    const detail = postSources.get(id)
    if (signal.aborted || timer || inFlight || !observation || Date.now() - observation.at >= ORCHESTRATION_INTERVAL ||
        !readyRevision(snapshot.revision) ||
        snapshot.project !== project || snapshot.selectedRun !== selectedRun || !detail || detail.body !== source.body) return absent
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
    orca.panels.handle('swarm.selectRun', async (value, context) => {
      await pinReady
      assertCaller(context)
      const { runId } = validInput(value, ['runId'])
      if (stopping || selections || !selectedId || snapshot.project !== opaque(selectedId)) throw invalid()
      const run = observation?.facts.runs.find((item) => typeof runId === 'string' && opaque(item.id) === runId)
      if (runId !== null && (!run || !snapshot.runs.some((item) => item.id === runId))) throw invalid()
      runSelections.set(selectedId, run?.id ?? null)
      return reload(false, true)
    }),
    orca.panels.handle('swarm.get', (value, context) => {
      assertCaller(context)
      if (value !== undefined && value !== null) throw invalid()
      return snapshot
    }),
    orca.panels.handle('swarm.refresh', (value, context) => {
      assertCaller(context)
      if (value == null) return reload()
      const { force, historyStep, revision } = validInput(value, [], ['force', 'historyStep', 'revision'])
      if (Object.hasOwn(asRecord(value), 'historyStep')) {
        validInput(value, ['historyStep', 'revision'])
        const batch = snapshot.historyScope?.batch
        if ((historyStep !== 'previous' && historyStep !== 'next') || !readyRevision(revision) || !batch ||
            context.signal.aborted) throw invalid()
        const page = batch.index + (historyStep === 'next' ? 1 : -1)
        if (page < 0 || page >= batch.total) throw invalid()
        historyPage = page
        return reload(false, true)
      }
      if (Object.hasOwn(asRecord(value), 'revision') || (force !== undefined && typeof force !== 'boolean')) throw invalid()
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
      observation = null
      schedule(false)
    }),
    orca.events.on('workspace.removed', ({ workspaceId, workspaceListId }) => {
      unlock?.invalidate()
      if (workspaceIds.has(workspaceListId ?? workspaceId)) reset()
      agentCache.clear()
      listCache = null
      observation = null
      schedule(false)
    }),
    orca.events.on('agent.status.changed', ({ workspaceId, workspaceListId, sessionId, terminalId, paneKey }) => {
      const id = workspaceListId ?? workspaceId
      if (!id || !workspaceIds.has(id)) return
      const tree = listCache?.data.trees.find((tree) => tree.id === id || tree.workspaceId === id)
      if (tree && observation && !observation.facts.members.some((member) =>
        member.workspace === tree.id && matchesAgent(member, { sessionId, terminalId }))) {
        const now = Date.now()
        for (const [key, at] of agentRetries) if (now - at >= ORCHESTRATION_INTERVAL) agentRetries.delete(key)
        const key = JSON.stringify([tree.id, sessionUuid(sessionId) ?? terminalId ?? paneKey])
        if (agentRetries.has(key)) return schedule(false)
        agentRetries.set(key, now)
      }
      if (observation) observation.stale = true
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
    watchController.abort()
    unlock?.dispose()
    for (const item of disposables) item.dispose()
  }
}

let stop: (() => void) | undefined

export default function activate(orca: OrcaWorkerApi) {
  stop = activateWorker(orca, {
    cli: readCli, home: HOME, watch: attachWatchers, readApplicability: createApplicabilityReader(HOME),
    unlock: createUnlockRunner(HOME)
  })
}

export function deactivate() {
  stop?.()
  stop = undefined
}
