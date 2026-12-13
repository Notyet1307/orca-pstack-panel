import { createHmac, randomBytes } from 'node:crypto'
import { join } from 'node:path'
import type { OrcaWorkerApi, PanelRequestContext } from 'orca/worker'
import { commits, healthStatus, parseMetrics, readEvidence, safeLabel } from './evidence.ts'
import { attachWatchers, CACHE, canonicalDirectory, gitCheckout, HOME, json, MODELS, readCli, readFile, readHead } from './local.ts'
import type { ReadCli, WatchTarget } from './local.ts'
import { agentState, configuredReviewer, readOrchestration, readyPr, safeModel, sessionUuid, taskRole } from './orchestration.ts'
import type { MemberObservation, Orchestration } from './orchestration.ts'
import { asRecord, emptySnapshot, PANEL, recordList, timestamp } from './protocol.ts'
import type { Alert, FocusResult, Member, Slice, Snapshot, TimelineEvent } from './protocol.ts'

type ProjectRow = { id: string; name: string; path: string }

type Jump = { workspaceId: string; terminalId?: string }
type Inventory = { id: string; workspaceId: string; path: string; displayName: unknown; isMainWorktree: boolean; comment: unknown; linkedPR: unknown; inReview: boolean }
type Sources = {
  cli: ReadCli
  home: string
  watch: typeof attachWatchers
}

const PIN = 'pinnedProject'
const ORCHESTRATION_INTERVAL = 20_000
const DEBOUNCE = 200
const MAX_TREES = 100

function inventory(raw: Record<string, unknown>, project: ProjectRow) {
  const scope = asRecord(raw.hostScope)
  if (!Array.isArray(raw.worktrees) || !Array.isArray(scope.hostIds) || !scope.hostIds.includes('local')) return null
  const seen = new Set<string>()
  const trees: Inventory[] = []
  for (const row of recordList(raw.worktrees).slice(0, MAX_TREES)) {
    if (row.hostId !== 'local' || row.repoId !== project.id || typeof row.id !== 'string' ||
        typeof row.path !== 'string' || row.isBare === true || row.isArchived === true || seen.has(row.id)) continue
    seen.add(row.id)
    const identityKey = asRecord(row.identity).key
    const workspaceId = typeof identityKey === 'string' && identityKey.length > 0 ? `identity:${identityKey}` : row.id
    trees.push({
      id: row.id, workspaceId, path: row.path, displayName: row.displayName, isMainWorktree: row.isMainWorktree === true,
      comment: row.comment, linkedPR: row.linkedPR, inReview: row.workspaceStatus === 'in-review'
    })
  }
  return { trees, partial: raw.truncated !== false }
}

function stageOf(slice: Slice, waitingGate1: boolean, pr: number | null, ready: boolean, hasCommit: boolean) {
  if (ready) return 5
  if (pr !== null) return 4
  if (waitingGate1) return 0
  if (slice.crossReview === 'fail') return 1
  if (slice.crossReview === 'pending' || slice.crossReview === 'pass') return 3
  if (slice.verify === 'pass') return 3
  if (slice.verify === 'fail' || hasCommit) return 2
  if (slice.implementation) return 1
  return null
}

function prNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null
}

function validInput(value: unknown, keys: string[]) {
  const row = asRecord(value)
  if (Object.keys(row).length !== keys.length || !keys.every((key) => Object.hasOwn(row, key))) {
    throw Object.assign(new Error('请求格式无效'), { code: 'invalid_params' })
  }
  return row
}

function invalid() {
  return Object.assign(new Error('目标已失效或请求格式无效'), { code: 'invalid_params' })
}

function assertCaller(context: PanelRequestContext) {
  if (context.panel.surface !== 'panel' || context.panel.contributionId !== PANEL || context.signal.aborted) throw invalid()
}

function summary(data: Snapshot) {
  const gates = data.alerts.filter((alert) => alert.kind !== 'circuit').length
  const circuit = data.alerts.some((alert) => alert.kind === 'circuit')
  const complete = data.availability === 'ready' && data.orchestration === 'available'
  const circuitKnown = data.availability === 'ready' && data.slices.length > 0 &&
    data.slices.every((slice) => slice.failures !== null)
  const health = { pass: '正常', fail: '异常', stale: '陈旧', unknown: '未知' }[data.health]
  return {
    id: 'pstack', text: `待 Gate ${gates || (complete ? '0' : '?')} · ${circuit ? '已熔断' : circuitKnown ? '未熔断' : '熔断?'} · ${health}`,
    tone: circuit || data.health === 'fail' ? 'danger' as const : gates > 0 ? 'warning' as const : 'neutral' as const,
    tooltip: `${data.projects.find((project) => project.key === data.project)?.label ?? '无聚焦项目'} · 本机健康 · 点击开合右侧栏，活动栏可选 Pstack Swarm`
  }
}

export function activateWorker(orca: OrcaWorkerApi, sources: Sources): () => void {
  const secret = randomBytes(32)
  const opaque = (value: string) => createHmac('sha256', secret).update(value).digest('hex').slice(0, 24)
  let snapshot = emptySnapshot()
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
  let memberCache: { at: number; source: Orchestration } | null = null
  let listCache: { at: number; data: NonNullable<ReturnType<typeof inventory>> } | null = null
  let selectedId: string | null = null
  let serial = 0
  let alertsFor: string | null = null
  let previousAlerts = new Set<string>()
  let storageWrite = Promise.resolve()
  const homeDir = sources.home
  const cache = sources.home === HOME ? CACHE : join(homeDir, '.cache/orca-pstack-kit')
  const models = sources.home === HOME ? MODELS : join(homeDir, '.agents/pstack-models.md')
  const metricsPath = join(cache, 'review-metrics.jsonl')
  const healthPath = join(cache, 'last-orca-health.json')
  const baseTargets = [metricsPath, healthPath, models].map((path) => ({ root: homeDir, path }))

  function publish(next: Snapshot) {
    if (stopping) return
    snapshot = { ...next, revision: snapshot.revision + 1 }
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
    controller.abort()
    controller = new AbortController()
    watchController.abort()
    jumps = new Map()
    workspaceIds = new Set()
    selectedId = null
    alertsFor = null
    previousAlerts.clear()
    memberCache = null
    listCache = null
    publish({ ...emptySnapshot(), projects: snapshot.projects, pinned: pin ? opaque(pin) : null })
  }

  async function refresh(generation: number, force: boolean, signal: AbortSignal) {
    const current = () => !stopping && !signal.aborted && generation === serial
    const [projectData, workspaceData, context, healthFile, metricsFile, modelFile] = await Promise.all([
      orca.host.call('project.list', {}, { signal }).catch(() => null),
      orca.host.call('workspace.list', {}, { signal }).catch(() => null),
      orca.host.call('workspace.readContext', {}, { signal }).catch(() => null),
      readFile(homeDir, healthPath),
      readFile(homeDir, metricsPath, 2 * 1024 * 1024, true),
      readFile(homeDir, models)
    ])
    if (!current()) return
    projects = new Map(
      (projectData?.projects ?? []).filter((row) => row.hostId === 'local' && row.kind === 'git' && !row.hidden)
        .slice(0, 150).map((row) => [opaque(row.id), row])
    )
    focused = context?.workspaceId
    const workspaces = (workspaceData?.workspaces ?? []).filter((row) => row.kind === 'worktree' && row.hostId === 'local')
    const focus = workspaces.find((row) => row.id === focused)
    const project = projects.get(opaque(pin ?? focus?.projectId ?? ''))
    const metrics = parseMetrics(metricsFile)
    const next: Snapshot = {
      ...emptySnapshot(),
      projects: [...projects].map(([key, row], i) => ({ key, label: safeLabel(row.name, `项目 ${i + 1}`) })),
      project: project ? opaque(project.id) : null, pinned: pin ? opaque(pin) : null,
      at: Date.now(), health: healthStatus(json(healthFile?.text), Date.now()),
      configuredReviewer: configuredReviewer(modelFile?.text ?? ''),
      availability: !projectData || !workspaceData ? 'unavailable' : project ? 'ready' : pin ? 'unavailable' : 'no-project'
    }
    if (project?.id !== selectedId) {
      jumps = new Map()
      workspaceIds = new Set()
      listCache = null
      memberCache = null
      selectedId = project?.id ?? null
    }
    const targets: WatchTarget[] = [...baseTargets]
    const nextJumps = new Map<string, Jump>()
    const nextWorkspaceIds = new Set<string>()
    if (project && next.availability === 'ready') {
      const listFresh = listCache && Date.now() - listCache.at < ORCHESTRATION_INTERVAL
      const cached = !force && listFresh ? listCache?.data : null
      const [mainRoot, list] = await Promise.all([
        canonicalDirectory(project.path),
        cached ?? sources.cli({ kind: 'trees', projectPath: project.path }, signal)
          .then((response) => inventory(response, project)).catch(() => null)
      ])
      if (!current()) return
      if (!mainRoot || !list) {
        next.availability = 'unavailable'
        listCache = null
      } else {
        if (!cached) listCache = { at: Date.now(), data: list }
        const hostWorkspaces = new Map(workspaces.filter((row) => row.projectId === project.id).map((row) => [row.id, row]))
        for (const tree of list.trees) {
          nextWorkspaceIds.add(tree.id)
          nextWorkspaceIds.add(tree.workspaceId)
        }
        const orchestration = memberCache && !force && Date.now() - memberCache.at < ORCHESTRATION_INTERVAL ?
          memberCache.source : await readOrchestration(sources.cli, nextWorkspaceIds, signal)
        if (!current()) return
        if (!memberCache || orchestration !== memberCache.source) memberCache = { at: Date.now(), source: orchestration }
        next.orchestration = list.partial ? 'partial' : orchestration.state
        next.metrics = metrics.state
        const rows = await Promise.all(list.trees.map(async (tree, index) => {
          const key = opaque(tree.id)
          const root = await canonicalDirectory(tree.path)
          const main = tree.isMainWorktree && root === mainRoot
          const checkout = root ? await gitCheckout(mainRoot, root) : null
          const first = checkout ? await readHead(checkout) : null
          const head = first?.head ?? null
          const evidence = checkout && root ? await readEvidence(root, key, head, metrics) : null
          const last = checkout ? await readHead(checkout) : null
          const consistent = head !== null && head === last?.head
          const observed = orchestration.members.filter((member) => member.workspace === tree.id)
          const tier = evidence?.tier ??
            (orchestration.waitingGate1.has(`${tree.id}\u0000L3`) ? 'L3' : null)
          const gate1 = tier === 'L3' && (orchestration.waitingGate1.has(`${tree.id}\u0000L3`) ||
            orchestration.waitingGate1.has(`${tree.id}\u0000unknown`))
          const linked = prNumber(tree.linkedPR)
          const ready = tree.inReview && readyPr(tree.comment, linked) !== null
          const slice: Slice = {
            key, label: main ? 'main' : safeLabel(tree.displayName, `工作树 ${index + 1}`), main,
            head: consistent ? head.slice(0, 8) : null, tier: tier ?? null, stage: null,
            implementation: null,
            review: consistent ? evidence?.review ?? null : null, failures: evidence?.failures ?? null,
            verify: consistent ? evidence?.verify ?? 'unknown' : 'unknown',
            crossReview: consistent ? evidence?.crossReview ?? 'unknown' : 'unknown',
            decisions: evidence?.decisions.length ?? 0, report: consistent ? evidence?.report ?? null : null
          }
          const alerts: Alert[] = []
          if (gate1) alerts.push({ slice: key, kind: 'gate1' })
          if (slice.failures !== null && slice.failures >= 3) alerts.push({ slice: key, kind: 'circuit' })
          if (ready) alerts.push({ slice: key, kind: 'gate2' })

          const rowTargets = [...(last?.targets ?? first?.targets ?? [])]
          if (root && checkout) {
            const audit = join(root, '.audit')
            rowTargets.push({ root, path: audit, audit: true }, { root, path: audit })
          }
          const reflog = checkout ? await readFile(checkout.common, join(checkout.dir, 'logs/HEAD'), 256 * 1024, true) : null
          const timeline = [...commits(reflog?.text ?? '', key),
            ...(evidence?.timeline.filter((event) => consistent || event.kind.startsWith('review-')) ?? [])]
          const hasCommit = timeline.some((event) => event.kind === 'commit' && event.head === slice.head)
          if (linked !== null) timeline.push({ slice: key, at: null, kind: 'pr', head: null, round: null })
          if (ready) timeline.push({ slice: key, at: null, kind: 'ci-ready', head: null, round: null })
          const hostWorkspace = hostWorkspaces.get(tree.workspaceId)
          const workspace = hostWorkspace?.path === tree.path ? hostWorkspace.id : null
          const canListAgents = workspace && (orca.api.minor >= 10 || workspace === focused)
          const roster = canListAgents ? await orca.host.call('agents.list',
            orca.api.minor >= 10 ? { workspaceId: workspace } : {}, { signal })
            .then((data) => data.agents).catch(() => []) : []
          const usedSessions = new Set<string>()
          const members: { member: Member; jump: Jump | null }[] = []
          const roleOf = (observation: MemberObservation | undefined, title?: string): Member['role'] => {
            if (observation && evidence?.reviewDispatches.has(observation.dispatch)) return 'reviewer'
            if (observation && observation.role !== 'member') return observation.role
            const role = taskRole(title)
            return role === 'member' && main ? 'main' : role
          }
          const implementations = new Set(observed.filter((member) => roleOf(member) === 'implementer')
            .map((member) => member.dispatch))
          for (const [memberIndex, agent] of roster.entries()) {
            if (!workspace) continue
            const session = sessionUuid(agent.sessionId)
            if (session && usedSessions.has(session)) continue
            const observation = session ? observed.find((member) => member.session === session) : undefined
            if (session) usedSessions.add(session)
            const role = roleOf(observation, agent.task?.title)
            const reviewProvider = observation && evidence?.reviewDispatches.get(observation.dispatch)
            if (observation && role === 'implementer') implementations.add(observation.dispatch)
            const terminalId = agent.terminalId ?? undefined
            members.push({
              member: {
                key: opaque(`${tree.id}:${terminalId ?? session ?? memberIndex}`), slice: key, role,
                engine: safeLabel(agent.agent, '') || observation?.engine || safeLabel(reviewProvider?.engine, '') || null,
                model: observation?.model ?? safeModel(reviewProvider?.model),
                state: agentState(agent.state), since: timestamp(agent.stateStartedAt), jump: terminalId ? 'terminal' : 'workspace'
              },
              jump: { workspaceId: workspace, terminalId }
            })
          }
          for (const member of observed.slice(0, 30)) {
            if (member.session && usedSessions.has(member.session)) continue
            if (member.session) usedSessions.add(member.session)
            const reviewProvider = evidence?.reviewDispatches.get(member.dispatch)
            members.push({
              member: {
                key: opaque(`${tree.id}:${member.dispatch}`), slice: key, role: roleOf(member),
                engine: member.engine || safeLabel(reviewProvider?.engine, '') || null,
                model: member.model ?? safeModel(reviewProvider?.model), state: member.state, since: null,
                jump: workspace ? 'workspace' : null
              }, jump: workspace ? { workspaceId: workspace } : null
            })
          }
          if (main && !members.length) members.push({
            member: { key: opaque(`${tree.id}:main`), slice: key, role: 'main', engine: null, model: null,
              state: 'unknown', since: null, jump: workspace ? 'workspace' : null },
            jump: workspace ? { workspaceId: workspace } : null
          })
          slice.implementation = implementations.size || null
          slice.stage = main && !tier && !gate1 && linked === null && !slice.implementation ?
            null : stageOf(slice, gate1, linked, ready, hasCommit)
          return { slice, members, timeline, alerts, decisions: evidence?.decisions ?? [], targets: rowTargets }
        }))
        if (!current()) return
        for (const row of rows) {
          next.slices.push(row.slice)
          next.alerts.push(...row.alerts)
          next.timeline.push(...row.timeline)
          next.decisions.push(...row.decisions)
          targets.push(...row.targets)
          for (const { member, jump } of row.members) {
            if (next.members.length >= 120) break
            next.members.push(member)
            if (jump) nextJumps.set(member.key, jump)
          }
        }
        if (list.partial) next.availability = 'unavailable'
        next.timeline.sort((a, b) => (b.at ?? -1) - (a.at ?? -1))
        next.timeline = next.timeline.slice(0, 120)
        next.decisions.sort((a, b) => b.at - a.at)
        next.decisions = next.decisions.slice(0, 120)
      }
    }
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
    workspaceIds = nextWorkspaceIds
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

  function run(generation: number, force: boolean) {
    const signal = controller.signal
    return refresh(generation, force, signal).catch(() => {
      if (stopping || signal.aborted || generation !== serial) return
      jumps = new Map()
      publish({ ...emptySnapshot(), projects: snapshot.projects, pinned: snapshot.pinned, availability: 'unavailable' })
    })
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

  async function reload() {
    await pinReady
    if (timer) clearTimeout(timer)
    timer = undefined
    queuedForce = false
    ++serial
    await run(serial, true)
    return snapshot
  }

  const disposables = [
    orca.panels.handle('swarm.get', (value, context) => {
      assertCaller(context)
      if (value !== undefined && value !== null) throw invalid()
      return snapshot
    }),
    orca.panels.handle('swarm.refresh', (value, context) => {
      assertCaller(context)
      if (value !== undefined && value !== null) throw invalid()
      return reload()
    }),
    orca.panels.handle('swarm.select', async (value, context) => {
      await pinReady
      assertCaller(context)
      const { key } = validInput(value, ['key'])
      const project = typeof key === 'string' ? projects.get(key) : undefined
      if (key !== null && !project) throw invalid()
      const nextPin = project?.id ?? null
      if (nextPin === pin) return snapshot
      const write = storageWrite.then(() => orca.storage.set(PIN, nextPin))
      storageWrite = write.then(() => {}, () => {})
      await write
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
      if (id !== focused && !pin && (!id || !workspaceIds.has(id))) reset()
      focused = id
      schedule(false)
    }),
    orca.events.on('workspace.created', () => {
      listCache = null
      memberCache = null
      schedule(false)
    }),
    orca.events.on('workspace.removed', ({ workspaceId, workspaceListId }) => {
      if (workspaceIds.has(workspaceListId ?? workspaceId)) reset()
      listCache = null
      memberCache = null
      schedule(false)
    }),
    orca.events.on('agent.status.changed', ({ workspaceId, workspaceListId }) => {
      const id = workspaceListId ?? workspaceId
      if (id && workspaceIds.has(id)) schedule(false)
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
    for (const item of disposables) item.dispose()
  }
}

let stop: (() => void) | undefined

export default function activate(orca: OrcaWorkerApi) {
  stop = activateWorker(orca, { cli: readCli, home: HOME, watch: attachWatchers })
}

export function deactivate() {
  stop?.()
  stop = undefined
}
