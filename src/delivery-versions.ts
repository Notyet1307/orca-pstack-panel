const revision = /(?:\x60[a-f0-9]{7,64}\x60|[a-f0-9]{7,64})(?![\w/\x60-])/
const list = String.raw`(${revision.source}(?:\s*(?:[、，,]|或(?:者)?|与|和|\bor\b|\band\b)\s*${revision.source})*)`
const declaration = new RegExp(String.raw`(?:子树提交|交付提交|候选(?:提交|版本)?|\b(?:Candidate|Delivered)\s+(?:HEAD|commit))[\x60*]{0,2}\s*[:：]?\s*${list}`, 'gi')
const legacyPush = new RegExp(String.raw`(?:已推送(?:提交)?|推送提交|\bpushed(?:\s+commit)?)\s*[:：]?\s*${list}`, 'gi')
const referencePrefix = /(?:基于|基线(?:为|是)?|参照|参考|对比|比较|引用|旧(?:版)?|原(?:先|来)?|历史|先前|(?:上|前)(?:一)?(?:次|轮)|未|尚未|\b(?:base(?:d on)?|prior|previous|old|earlier|reference|not))(?:的)?[\s:：("'（「“\x60*]*$/i
const referenceSuffix = /^\s*(?:(?:作为|用作|为|是)(?:冻结|原)?基线|(?:is|was|as)\s+(?:(?:the|a)\s+)?(?:baseline|base)\b)/i
const listedRevisions = new RegExp(revision.source, 'gi')

function uniqueVersion(versions: readonly string[]) {
  const longest = versions.reduce((best, value) => value.length > best.length ? value : best, '')
  return longest && versions.every((value) => longest.startsWith(value)) ? longest : null
}

export function reportedVersion(body: unknown) {
  if (typeof body !== 'string') return null
  const text = body.slice(0, 16 * 1024)
  const versions = (pattern: RegExp) => [...text.matchAll(pattern)].flatMap((match) => {
    const start = match.index
    const end = start + match[0].length
    if (referencePrefix.test(text.slice(Math.max(0, start - 48), start)) ||
        referenceSuffix.test(text.slice(end, end + 48))) return []
    return (match[1]?.match(listedRevisions) ?? []).map((head) => head.replaceAll('\x60', '').toLowerCase())
  })
  const declared = versions(declaration)
  return uniqueVersion(declared.length ? declared : versions(legacyPush))
}

export function corroboratedVersion(head: string | null, observed: readonly string[]) {
  if (!head) return null
  const prefix = head.toLowerCase()
  return uniqueVersion([prefix, ...observed.map((value) => value.toLowerCase()).filter((value) => value.startsWith(prefix))])
}
