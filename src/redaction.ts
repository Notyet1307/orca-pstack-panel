const HOST_HANDLE = /\b(?:structworker_[\w-]+|(?:wt2:|orca_session_id:|structured:|dispatch:|run:)[\w:%+./@-]+)\b/gi
const ORCHESTRATION_ID = /\b(?:ctx|item|msg|run|task|thread)_[a-f\d]{12,}\b/gi
const CREDENTIALS = /(?:\b(?:gh[pousr]_|github_pat_|sk[-_]|ap1-|xox[baprs]-|glpat[-_]|eyJ)[\w.+/=-]+|\bBearer[ \t]+[^\s"'<>;,)]+|orca:\/\/pair\?[^\s"'<>]+)/gi
const SESSION_SECRET = /(["']?\b(?:ORCA_AGENT_SESSION_TOOL_TOKEN|ORCA_STRUCTURED_SESSION)\b["']?)[ \t]*(?:[:=][ \t]*|[ \t]+)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;})\]]+)/gi
const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi
const HOME_PATH = /(?<![A-Z\d_./~\\-])(?:\/(?:Users|home)\/[^/\r\n"'<>]+\/|[A-Z]:\\Users\\[^\\\r\n"'<>]+\\)/gi
const QUOTED_PATH = /(["'`])(?:\/(?!\/)|[A-Z]:[\\/])[^\r\n"'\x60<>]*\1/gi
const ABSOLUTE_PATH = /(?<![A-Z\d_./~\\-])(?!(?<=<)\/[A-Z][A-Z\d-]*>)(?:file:\/\/\/|\/(?!\/)|[A-Z]:[\\/])[^\s"'\x60<>()[\]{},;|，。；、]+/gi

export function redactText(value: unknown, maxBytes: number, roleFor = (_handle: string) => '@member') {
  if (typeof value !== 'string') return { text: '', truncated: false }
  const clean = value.replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(PRIVATE_KEY, '[已脱敏]')
    .replace(SESSION_SECRET, '[已脱敏]')
    .replace(CREDENTIALS, '[已脱敏]')
    .replace(HOST_HANDLE, roleFor)
    .replace(ORCHESTRATION_ID, '[已脱敏]')
    .replace(HOME_PATH, '~/')
    .replace(QUOTED_PATH, '$1[本机路径]$1')
    .replace(ABSOLUTE_PATH, '[本机路径]')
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
