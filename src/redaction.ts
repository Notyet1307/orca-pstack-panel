const HOST_HANDLE = /\b(?:structworker_[\w-]+|(?:wt2:|orca_session_id:|structured:|dispatch:|run:)[\w:%+./@-]+)\b/gi
const ORCHESTRATION_ID = /\b(?:ctx|item|msg|run|task|thread)_[a-f\d]{12,}\b/gi
const CREDENTIALS = /(?:\b(?:gh[pousr]_|github_pat_|sk[-_]|ap1-|xox[baprs]-|glpat[-_]|eyJ)[\w.+/=-]+|\bya29\.[\w.+/=-]*[\w+/=-]|\bBearer[ \t]+[^\s"'<>;,)]+|orca:\/\/pair\?[^\s"'<>]+)/gi
const SESSION_SECRET = /["']?\b(?:ORCA_AGENT_SESSION_(?:TOOL|SPAWN)_TOKEN|ORCA_STRUCTURED_SESSION)\b["']?[ \t]*(?:[:=][ \t]*|[ \t]+)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;})\]]+)/gi
const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi
const CJK_DELIMITERS = '，。；、（）【】「」『』《》：！？'
const PATH_DELIMITERS = String.raw`\s"'\x60<>()\[\]{},;|${CJK_DELIMITERS}`
const HOME_WORD = String.raw`[^/\\=:${PATH_DELIMITERS}]+`
const HOME_SPACE = String.raw`\p{Zs}+`
const NEXT_WORD = HOME_SPACE + HOME_WORD
const CJK_BOUNDARY = String.raw`\p{Zs}*[${CJK_DELIMITERS}]`
const SOURCE_LOCATION = String.raw`(?:[:#]L?\d+(?:[:,–-]L?\d+)*)?`
const PROJECT_FILE = String.raw`(?:src|lib|scripts?|tests?|docs?)[/\\](?:${HOME_WORD}[/\\])*${HOME_WORD}\.[\p{L}\d]+${SOURCE_LOCATION}\.?(?=$|[:${PATH_DELIMITERS}])`
// Only the first citation needs a boundary. Don't parse the rest of the list
// or require whitespace after a Chinese delimiter.
const FILE_CONTEXT = [
  CJK_BOUNDARY,
  String.raw`\p{Zs}*\([^()\t\r\n]*\)`,
  String.raw`\p{Zs}*[,;]\p{Zs}*${PROJECT_FILE}`,
  String.raw`[,;:]?[\t\p{Zs}]+[\p{L}\p{N}\p{Pd}]`
].join('|')
const HAN_SLASH_WORD = String.raw`\p{Script=Han}+(?:/\p{Script=Han}+)+`
const HAN_CONTINUATION = String.raw`(?:${HOME_SPACE}|${CJK_BOUNDARY}\p{Zs}*)\p{Script=Han}`
// A relative path marker is an explicit boundary. An unmarked project file or
// Han slash compound also needs surrounding prose to distinguish it from a name.
const HOME_PROSE = [
  String.raw`(?:${NEXT_WORD})*${HOME_SPACE}(?:\.{1,2}|~)[/\\]`,
  String.raw`(?:${NEXT_WORD}){2,}${HOME_SPACE}${PROJECT_FILE}`,
  String.raw`${NEXT_WORD}${HOME_SPACE}${PROJECT_FILE}(?:${FILE_CONTEXT})`,
  String.raw`${HOME_SPACE}[下中内里]\p{Script=Han}*${HOME_SPACE}${HAN_SLASH_WORD}${HAN_CONTINUATION}`
].join('|')
const HOME_PATH = new RegExp(
  String.raw`(?<![A-Z\d_./~\\-])(?:/(?:Users|home)/|[A-Z]:[\\/]Users[\\/])${HOME_WORD}(?:(?=${HOME_PROSE})|(?:${NEXT_WORD})*[/\\])`,
  'giu'
)
const QUOTED_PATH = /(["'`])((?:file:\/\/\/|\/(?!\/)|[A-Z]:[\\/])(?:(?!\1)[^\r\n<>])+)\1/gi
const ABSOLUTE_PATH = new RegExp(
  String.raw`(?<![_./~\\-])(?!(?<=<)/[A-Z][A-Z\d-]*>)(?:(?<![\p{L}\p{N}])(?:file:///|/(?!/)|[A-Z]:[\\/])|(?<![A-Z\d])/(?=(?:Users|home|private|tmp|var|Volumes|opt)/))[^${PATH_DELIMITERS}]+`,
  'giu'
)
const PSTACK_COMMAND = /^\/pstack-[a-z\d-]+[.!?]*$/i

export function redactText(value: unknown, maxBytes: number, roleFor = (_handle: string) => '@member') {
  if (typeof value !== 'string') return { text: '', truncated: false }
  const clean = value.replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(PRIVATE_KEY, '[已脱敏]')
    .replace(SESSION_SECRET, '[已脱敏]')
    .replace(CREDENTIALS, '[已脱敏]')
    .replace(HOST_HANDLE, roleFor)
    .replace(ORCHESTRATION_ID, '[已脱敏]')
    .replace(QUOTED_PATH, (match, quote, path) => PSTACK_COMMAND.test(path) ? match : quote + '[本机路径]' + quote)
    .replace(HOME_PATH, (path) => /[/\\]$/.test(path) ? '~/' : '[本机路径]')
    .replace(ABSOLUTE_PATH, (path) => PSTACK_COMMAND.test(path) ? path : '[本机路径]')
    .trim()
  if (Buffer.byteLength(clean) <= maxBytes) return { text: clean, truncated: false }
  return { text: Buffer.from(clean).subarray(0, maxBytes - 3).toString().replace(/\uFFFD$/, '') + '…', truncated: true }
}

export function redact(value: unknown, maxBytes: number, roleFor?: (handle: string) => string): string {
  return redactText(value, maxBytes, roleFor).text
}

export function publicLabel(value: unknown, fallback: string): string {
  if (typeof value !== 'string' || redact(value, 160) !== value ||
      !/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,47}$/u.test(value) ||
      /(?:^|\W)(?:gh[pousr]_|sk[-_]|xox[baprs]-|eyJ|glpat[-_]|ya29\.)|[a-f\d]{24,}|[A-Za-z0-9_-]{32,}/i.test(value)) return fallback
  return value
}
