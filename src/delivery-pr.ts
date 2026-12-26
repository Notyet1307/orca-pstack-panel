import { parsePrRef } from './orchestration.ts'

const REPORT_LIMIT = 16 * 1024
const reference = /(?<![\w./#@-])(?:https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*\/?|[\w.-]+\/[\w.-]+#[1-9]\d*|#[1-9]\d*)(?![\w/#-])/gi
const markdownLink = /\[(?<label>[^\][\r\n]{1,120})\]\((?<destination>[^\s()]{1,2048})(?:[ \t]+(?:"[^"\r\n]{0,120}"|'[^'\r\n]{0,120}'))?[ \t]*\)/
const separator = /[。；;！？!?，,、\r\n\u2028\u2029]|\.(?=\s|$)/
const reportToken = new RegExp(markdownLink.source + '|(?<ref>' + reference.source + ')|(?<separator>' + separator.source + ')', 'gi')
const localOnly = /(?:仅|只)\s*(?:(?:交付?|提交)(?:在)?\s*本地|保留\s*在\s*本地$|在\s*本地\s*(?:交付|提交))|(?:未|没(?:有)?|无需|不(?:会|再|需要)?)\s*(?:开(?:了)?|创建|提交|发起)(?:\s*(?:正式|增量|新(?:的)?|任何|一[个条]))*\s*(?:PR\b|pull request\b)|\b(?:local[- ]only (?:delivery|submission)|(?:delivery|submission) (?:was )?local only|no (?:PR|pull request)|(?:did not|didn't) (?:open|create|submit) (?:a )?(?:PR|pull request))\b/i
const background = /(?:基线|基于|目标分支|对照|参考|参照|引用|相关(?:任务|工作|交付|链接|PR)|另一个|另一项|其他(?:任务|交付|PR)|旧(?:版|的)?|历史|先前|之前|此前|上(?:一)?(?:轮|次)|示例|样例|议题|待(?:开|提交)|计划|建议|尚未|\b(?:baseline|based on|targeting|target branch|related|references?|prior|previous|old|earlier|example|issue|compare|planned)\b)/gi
const delivery = /(?:本(?:次|轮|项)(?:的)?\s*(?:交付|提交|新开|创建|增量)?\s*(?:PR\b|pull request\b)|已(?:经)?\s*(?:新开|开|创建|提交|发起|交付|推送)|交付提交|(?:开|创建|发起|提交|推送|交付)(?=\s*(?:(?:了|正式|增量|本次|新|的|一个)\s*)*(?:PR\b|pull request\b|$))|\b(?:opened|created|submitted|raised|delivered)\b|\b(?:PR|pull request)\s+(?:opened|created|submitted)\b)/gi
const historicalAction = /(?:先前|之前|此前|上(?:一)?(?:轮|次)|原先|曾(?:经)?|(?:(?:\bpreviously|\bearlier|\bformerly)\s+))\s*$/i
const referenceHeading = /^(?:[-\s>]*)(?:(?:(?:以下|下面)\s*(?:仅是|是|为)?\s*)?(?:示例|样例|历史(?:记录)?|旧任务|相关(?:任务|链接)|参考(?:资料|链接)?|(?:example|history|references?|related(?: tasks?)?)\b)\s*[:：]|(?:旧任务|历史任务|相关任务|(?:previous|prior|old|related)\s+(?:task|delivery)\b))/i
const prLabel = /(?:\bPR|\bpull request)(?=$|[\s:：=#])/i
const relatedSuffix = /^(?:\s*[)\]）"”」])*\s*(?:(?:仅|只)?\s*(?:供|作|作为|用作)\s*(?:参考|基线|对照|示例)|(?:is|was|as)\s+(?:the\s+)?(?:baseline|reference)|for reference\b)/i
const conjunction = /^(?:[/:：／]|及|和|或|与|\band\b|\bor\b|&)/
const join = /^(?:(?:[/:：／]|及|和|或|与|\band\b|\bor\b|&)\s*)?(?:(?:PR|pull request)\s*[:：]?\s*)?$/i

const plain = (value: string) => value.replace(/[\x60*_~[\]()（）<>]/g, '').trim()
const lastIndex = (text: string, pattern: RegExp) => {
  let index = -1
  for (const match of text.matchAll(pattern)) index = match.index
  return index
}

function* clauses(text: string) {
  let start = 0
  let refs: RegExpMatchArray[] = []
  for (const match of text.matchAll(reportToken)) {
    const separator = match.groups?.separator
    if (!separator) {
      refs.push(match)
      continue
    }
    yield { start, end: match.index, refs, joinsNext: /^[，,、]$/.test(separator) }
    start = match.index + separator.length
    refs = []
  }
  yield { start, end: text.length, refs, joinsNext: false }
}

function prNumber(value: string) {
  return /^#[1-9]\d*$/.test(value) ? Number(value.slice(1)) : NaN
}

export function reportedPr(body: string, repository: string, hasVersion: boolean) {
  const text = body.slice(0, REPORT_LIMIT)
  const numbers = new Set<number>()
  let foreign = false
  let local = false
  let listed = false
  let afterReferenceHeading = false
  for (const { start, end, refs, joinsNext } of clauses(text)) {
    const clause = plain(text.slice(start, end))
    const heading = referenceHeading.test(clause)
    const contextOnly = heading || afterReferenceHeading
    const localMatch = localOnly.exec(clause)
    if (localMatch && !contextOnly && lastIndex(clause.slice(0, localMatch.index), background) < 0) local = true
    let offset = start
    for (const [index, match] of refs.entries()) {
      const { ref: value, destination, label } = match.groups!
      const prefix = plain(text.slice(offset, match.index))
      offset = match.index + match[0].length
      const suffix = plain(text.slice(offset, refs[index + 1]?.index ?? end))
      const labelText = plain(label ?? '')
      const contextText = labelText ? [prefix, labelText].join(' ') : prefix
      const intent = lastIndex(contextText, delivery)
      const context = lastIndex(contextText, background)
      const explicit = intent > context && !historicalAction.test(contextText.slice(0, intent))
      const ref = parsePrRef(destination ? destination.replace(/^<([^<>]+)>$/, '$1') : value)
      const standalone = hasVersion && refs.length === 1 && !prefix && !suffix &&
        (!labelText || /^(?:(?:PR|pull request)\s*[:：]?\s*)?(?:[\w.-]+\/[\w.-]+)?#[1-9]\d*$/i.test(labelText))
      const linked = listed && join.test(prefix) &&
        (conjunction.test(prefix) || join.test(suffix) || /^(?:均|都|并(?:关联|绑定)工作树|\bboth\b)/i.test(suffix))
      const qualified = ref !== null && (explicit || linked || standalone)
      const short = value?.startsWith('#') && (linked || (explicit && prLabel.test(contextText.slice(intent))))
      const number = ref?.number ?? prNumber(value ?? '')
      listed = !!(qualified || short) && Number.isSafeInteger(number) && !contextOnly &&
        !localOnly.test(contextText) && context <= intent && !relatedSuffix.test(suffix)
      if (!listed) continue
      if (ref && ref.repo !== repository) foreign = true
      else numbers.add(number)
      for (const alias of labelText.matchAll(reference)) {
        const labelRef = parsePrRef(alias[0])
        const labelNumber = labelRef?.number ?? prNumber(alias[0])
        if (labelRef && labelRef.repo !== repository) foreign = true
        else if (Number.isSafeInteger(labelNumber)) numbers.add(labelNumber)
      }
    }
    listed = joinsNext && listed && (refs.length > 0 ? !plain(text.slice(offset, end)) : !clause)
    if (clause) afterReferenceHeading = heading && refs.length === 0 && /[:：]$/.test(clause)
  }
  const unresolved = foreign || numbers.size > 1 || body.length > REPORT_LIMIT || (local && numbers.size > 0)
  return { number: !unresolved && !local && numbers.size === 1 ? numbers.values().next().value! : null,
    disputed: unresolved ? [...numbers] : [], local: local && !unresolved }
}
