const revision = /(?:\x60[a-f0-9]{7,64}\x60|[a-f0-9]{7,64})(?![\w\x60-])/
const joinedRevision = String.raw`(?:[、/／]|或(?:者)?|与|和|\bor\b|\band\b)\s*${revision.source}`
const separateRevision = String.raw`[,，;；]\s*${revision.source}(?=\s*(?:$|[,，;；、.。!！?？)）/／]|\r?\n))`
const list = String.raw`(${revision.source}(?:\s*(?:${joinedRevision}|${separateRevision}))*)(?![/／])`
const label = /(?:子树提交|交付提交|候选(?:提交|版本)?|已推送(?:提交)?|推送提交|\b(?:Candidate|Delivered)\s+(?:HEAD|commit)|\bpushed(?:\s+commit)?)/
const connector = /(?:[ \t\u3000]*[\x60*_]{1,2})?(?:[ \t\u3000]*(?:[为是]|\bis\b))?(?:[ \t\u3000]*[:：=])?(?:[ \t\u3000]*[\x60*_]{1,2})?(?:[ \t\u3000]*[(（])?[ \t\u3000]*/
const declaration = new RegExp(label.source + connector.source + list, 'gi')
const referencePrefix = /(?:基于|基线(?:为|是)?|参照|参考|对比|比较|引用|旧(?:版)?|原(?:先|来)?|历史(?:版本)?|先前|此前|曾(?:经)?|(?:上|前)(?:一)?(?:次|轮|版)|(?:非|不是|未)(?:提交|推送)?(?:当前|本次|最终)?|\b(?:base(?:d on)?|prior|previous(?:ly)?|old|earlier|reference|not(?:\s+the)?))(?:的)?[\s:：("'（「“\x60*_]*$/i
const referenceSuffix = /^(?:\s*[)）"'”」*_]+)?\s*(?:(?:仅|只)?(?:作为|用作|作|为|是)\s*(?:冻结|目标(?:分支的)?|参考|原|旧)?基线|(?:is|was|as)\s+(?:(?:the|a)\s+)?(?:baseline|base)\b)/i
const listedRevisions = new RegExp(revision.source, 'gi')

function uniqueVersion(versions: readonly string[]) {
  const longest = versions.reduce((best, value) => value.length > best.length ? value : best, '')
  return longest && versions.every((value) => longest.startsWith(value)) ? longest : null
}

function versionsOnLine(line: string) {
  return [...line.matchAll(declaration)].flatMap((match) => {
    const start = match.index
    const end = start + match[0].length
    if (referencePrefix.test(line.slice(Math.max(0, start - 48), start)) ||
        referenceSuffix.test(line.slice(end, end + 48))) return []
    return (match[1]?.match(listedRevisions) ?? []).map((head) => head.replaceAll('\x60', '').toLowerCase())
  })
}

export function reportedVersion(body: unknown) {
  if (typeof body !== 'string') return null
  const lines = body.slice(0, 16 * 1024).split(/[\r\n\u2028\u2029]+/)
  return uniqueVersion(lines.flatMap(versionsOnLine))
}

export function corroboratedVersion(head: string | null, observed: readonly string[]) {
  if (!head) return null
  const prefix = head.toLowerCase()
  return uniqueVersion([prefix, ...observed.map((value) => value.toLowerCase()).filter((value) => value.startsWith(prefix))])
}
