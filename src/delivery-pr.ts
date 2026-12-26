import { reportedVersion } from './delivery-versions.ts'
import { parsePrRef } from './orchestration.ts'

const REPORT_LIMIT = 16 * 1024
const reference = /(?<![\w./#@-])(?:https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*\/?|[\w.-]+\/[\w.-]+#[1-9]\d*|#[1-9]\d*)(?![\w/#-])/gi
const markdownLink = /\[([^\][\r\n]*)\]\([ \t]*((?:[^\s()]|\([^\s()]*\))+)(?:[ \t]+(?:"[^"\r\n]*"|'[^'\r\n]*'))?[ \t]*\)/
const token = new RegExp(markdownLink.source + '|' + reference.source, 'gi')
const placeholder = '\uFFFC'
type Reference = { qualified: boolean; numbers: number[]; mismatch: boolean }

function references(line: string, repository: string) {
  const refs: Reference[] = []
  const text = line.replaceAll(placeholder, ' ').replace(token, (value, label: string, destination: string) => {
    const url = destination?.replace(/^<([^<>]+)>$/, '$1')
    const target = parsePrRef(url ?? value)
    if (url && (!target || !/^https:\/\//i.test(url))) return label
    const repo = target?.repo ?? repository
    const number = target?.number ?? Number(value.slice(1))
    const numbers = new Set<number>()
    if (repo === repository && Number.isSafeInteger(number)) numbers.add(number)
    let mismatch = false
    let marked = false
    const visible = (label ?? '').replace(reference, (alias) => {
      const named = parsePrRef(alias)
      const scope = named?.repo ?? repo
      const n = named?.number ?? Number(alias.slice(1))
      if (scope !== repo || n !== number) mismatch = true
      if (scope === repository && Number.isSafeInteger(n)) numbers.add(n)
      if (marked) return ''
      marked = true
      return placeholder
    })
    refs.push({ qualified: !!target, numbers: [...numbers], mismatch })
    if (marked) return visible
    return prLabel.test(visible) ? visible + placeholder : placeholder + visible
  })
  return { text: text.replace(/<\uFFFC>/g, placeholder).replace(/[\x60*_~[\]()（）]/g, '').replace(/\s+/g, ' ').trim(), refs }
}

const background = /基于|基线|目标|对照|参考|参照|引用|提及|相关|另一|其他|其它|旧|历史|先前|之前|此前|曾经?|[上前]一?(?:轮|次|版)|示例|样例|议题|详见|(?<![\w./-])(?:baseline|based on|target(?:ing)?|related|references?|history|prior|previous(?:ly)?|old|earlier|examples?|issue|another|other)(?![\w./-])/i
const pending = /计划|打算|建议|准备|将|拟|待|需要|没有|并非|未|不|如果|(?<![\w./-])(?:plan|planned|not|never|no|if|will|would|pending)(?![\w./-])|n['’]t\b/i
const localOnly = /^(?:仅|只) ?(?:(?:交付?|提交)(?:在)? ?本地|保留 ?在 ?本地$|在? ?本地 ?(?:交付|提交))|^(?:未|没(?:有)?|无需|不(?:会|再|需要)?) ?(?:开|创建|提交|发起) ?(?:正式|增量|新(?:的)?|任何)? ?(?:PR\b|pull request\b)|^(?:local[- ]only (?:delivery|submission)|(?:delivery|submission) (?:was )?local only|no (?:PR|pull request)|(?:did not|didn't) (?:open|create|submit) (?:a )?(?:PR|pull request))\b/i
const referenceSuffix = /^(?:[”」"'] ?)?(?:(?:仅|只)? ?(?:供|作|作为|用作)? ?(?:参考|基线|对照|示例)|(?:是|为|作为|属于|来自) ?(?:历史|旧|上|之前|其他|另一)|并?非本次|不是本次|(?:is|was|as) (?:the )?(?:baseline|reference)|for reference\b)/i
const subject = /^(?:我(?:们)?|[本这](?:次|轮|项)(?:任务|派工)?|(?:从)?候选(?:提交|版本)? ?[a-f0-9]{7,64}|[\w. -]{0,64}第 ?\d+ ?项|(?:we|i|this task)\b) ?/i
const prLabel = /(?:PR|pull request)(?: PR)? ?[:：=]?$/i
const currentPr = /^本(?:次|轮|项)的? ?(?:交付|提交|新开|创建|增量)? ?(?:PR|pull request) ?[:：=]?$/i
const completed = /^(?:已(?:经)? ?(?:新开|开|创建|提交|发起|交付|推送)了?|已为.{1,160}开|并?推送提交 [a-f0-9]{7,64} (?:开|创建)|向 ?[\w./-]+ (?:开|创建|提交)) ?(?:正式|叠加|增量|新的?|的)?$/i
const submittedFile = /^已(?:经)? ?提交了? ?.{1,160}的$/
const completedEnglish = /^(?:(?:have|has|also|just) )?(?:opened|created|submitted|raised|delivered)(?: (?:a|the|new|stacked)){0,2}$/i
const toBase = /^([^\uFFFC]*?)向 ?(?:PR ?)?(?:\uFFFC ?的? ?)?(?:冻结|目标)?基线 ?(?:[a-f0-9]{7,64} ?)?(?:已)?提交/i
const basedOn = /^(?:基于|based on) ?(?:PR ?)?\uFFFC ?/i
const listJoin = /^(?:[、/:：／&]|及|和|或|与|and|or)? ?(?:(?:PR|pull request) ?[:：]?)?$/i
const afterObject = /^(?:并|且|又|已|待|仍|正在|均|都|等待|供|后|无关$|(?:and|both|for|to|targeting|awaiting|pending)\b)/i

function declared(lead: string, qualified: boolean, tails: readonly string[], start: number) {
  if (background.test(lead) || pending.test(lead)) return false
  let end = start
  while (end + 1 < tails.length && listJoin.test(tails[end]!)) end++
  const suffix = tails[end]!
  if (/^(?:的|['’]s\b)/i.test(suffix)) return false
  const introducesReference = end + 1 < tails.length && background.test(suffix)
  if (suffix && /提交|submitted/i.test(lead) && !afterObject.test(suffix) && !introducesReference) return false
  if (currentPr.test(lead)) return !(pending.test(suffix) && /开|提交|创建|发起|open|submit|create/i.test(suffix))
  if (!qualified && !prLabel.test(lead)) return false
  const action = lead.replace(subject, '').replace(prLabel, '').trim()
  return completed.test(action) || submittedFile.test(action) || completedEnglish.test(action)
}

function continuesList(prefix: string, qualified: boolean, tails: readonly string[], index: number) {
  const suffix = tails[index]!
  if (listJoin.test(prefix)) return listJoin.test(suffix) || /^(均|都|并关联工作树|both\b)/i.test(suffix)
  return /^(?:并|and )/i.test(prefix) &&
    declared(prefix.replace(/^并(?:已)?/, '已').replace(/^and /i, ''), qualified, tails, index)
}

function* statements(body: string, repository: string) {
  let section: 'heading' | 'paragraph' | null = null
  for (const line of body.split(/\r\n|[\r\n\u2028\u2029]/)) {
    const { text, refs } = references(line, repository)
    if (!text && section === 'paragraph') section = null
    let index = 0
    const parts = text.split(/([。；;！？!?，,]|、(?! ?(?:PR ?)?\uFFFC)|\.(?= |$))/i)
    for (let i = 0; i < parts.length; i += 2) {
      const raw = parts[i]!.trim()
      if (!raw) continue
      const clause = raw.replace(/^(?:#{1,6}|[-+]) /, '')
      const separator = parts[i + 1] ?? ''
      const next = parts[i + 2]?.trim() ?? ''
      index += clause.split(placeholder).length - 1
      const action = clause.replace(toBase, '$1已提交').replace(basedOn, '')
      const [lead = '', ...tails] = action.split(placeholder).map((part) => part.trim())
      const objects = refs.slice(index - tails.length, index)
      const heading = /^#{1,6} /.test(raw)
      if (heading) section = null
      const title = heading || /[:：]$/.test(clause) || /^(?:参考链接|references?)$/i.test(clause)
      if (title && (background.test(clause) || pending.test(clause))) section = heading ? 'heading' : 'paragraph'
      const excluded = !!section || raw.startsWith('>') || text.startsWith('>') || /[?？]/.test(separator)
      if (section === 'paragraph' && next && /[。.!！]/.test(separator)) section = null
      const joinsNext = !!next && /^[，,]$/.test(separator)
      const qualifier = joinsNext && !next.includes(placeholder) && !/[:：]$/.test(next) && referenceSuffix.test(next)
      yield { lead, tails, objects, excluded: excluded || qualifier, joinsNext }
    }
  }
}

type PrReport =
  | { kind: 'delivered'; number: number }
  | { kind: 'conflict'; number: null; disputed: number[] }
  | { kind: 'local' | 'unknown'; number: null }

export function reportedPr(body: string, repository: string, hasVersion: boolean): PrReport {
  if (body.length > REPORT_LIMIT) return { kind: 'unknown', number: null }
  const declarations: Reference[] = []
  const legacy: Reference[] = []
  let local = false
  let listed = false
  let afterVersion = false
  for (const { lead, tails, objects, excluded, joinsNext } of statements(body, repository)) {
    if (excluded) {
      afterVersion = listed = false
      continue
    }
    const version = hasVersion && !background.test(lead) && !pending.test(lead) && reportedVersion(lead)
    const candidate = !!version && lead.toLowerCase().endsWith(version)
    const standalone: boolean = objects.length === 1 && objects[0]!.qualified && !tails[0] &&
      (candidate || afterVersion && /^(?:PR|pull request)?$/i.test(lead))
    const base = /^(?:冻结|目标)?基线 ?[a-f0-9]{7,64}$/i.test(lead)
    afterVersion = standalone || !objects.length && (candidate || afterVersion && base)
    if (standalone) {
      legacy.push(objects[0]!)
      listed = false
      continue
    }
    if (localOnly.test(lead.replace(subject, ''))) local = true
    for (const [i, ref] of objects.entries()) {
      const prefix = i ? tails[i - 1]! : lead
      const claim = i === 0 && declared(lead, ref.qualified, tails, i)
      const referenced = i === objects.length - 1 && referenceSuffix.test(tails[i]!)
      listed = !referenced && ref.numbers.length > 0 && (claim || listed && continuesList(prefix, ref.qualified, tails, i))
      if (listed) declarations.push(ref)
    }
    listed = listed && joinsNext && tails.at(-1) === ''
  }
  const claims = declarations.length || local ? declarations : legacy
  const numbers = new Set(claims.flatMap((ref) => ref.numbers))
  if (claims.some((ref) => ref.mismatch) || numbers.size > 1 || local && numbers.size) {
    return { kind: 'conflict', number: null, disputed: [...numbers] }
  }
  if (numbers.size) return { kind: 'delivered', number: [...numbers][0]! }
  return { kind: local ? 'local' : 'unknown', number: null }
}
