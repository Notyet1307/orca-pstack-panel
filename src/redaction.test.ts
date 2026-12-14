import assert from 'node:assert/strict'
import { test } from 'node:test'
import { publicLabel, redact, redactText } from './redaction.ts'

test('sensitive inbox and evidence text is removed before byte truncation', () => {
  const samples = [
    'ghp_example123', 'gho_example456', 'sk-another-key', 'ap1-example123',
    'Bearer opaque-session', 'ORCA_AGENT_SESSION_TOOL_TOKEN="opaque tool token"',
    '"ORCA_STRUCTURED_SESSION":"opaque session credentials"',
    '-----BEGIN OPENSSH PRIVATE KEY-----\nproof-key-body\n-----END OPENSSH PRIVATE KEY-----',
    'orca://pair?host=local&secret=pairing-proof',
    '/Users/Example Person/repo', '/home/example-user/repo', String.raw`C:\Users\Example Person\repo`,
    'structworker_tester', 'wt2:local:repo/path', 'orca_session_id:synthetic',
    'msg_a1b2c3d4e5f6', 'run_123456789abc', 'task_123456789abc', 'ctx_123456789abc'
  ]
  const text = redact(samples.join('\n'), 1024, () => '@reviewer')
  assert.ok(samples.every((sample) => !text.includes(sample)))
  assert.doesNotMatch(text, /opaque|Example Person|example-user|proof-key-body|pairing-proof/)
  assert.equal(text.match(/~\/repo/g)?.length, 3)
  assert.equal(text.match(/@reviewer/g)?.length, 3)
  assert.equal(redact('Read task_result and run_state', 80), 'Read task_result and run_state')
  assert.equal(redact('msg_a1b2\u202ec3d4e5f6', 80), '[已脱敏]')
  assert.equal(redact('before -----BEGIN PRIVATE KEY-----\nno footer and secret', 80), 'before [已脱敏]')
  assert.equal(redact('阶段'.repeat(24), 11), '阶段…')
  assert.ok(Buffer.byteLength(redact('阶段'.repeat(24), 11)) <= 11)
  assert.equal(publicLabel('gpt-6.2-sol', ''), 'gpt-6.2-sol')
  assert.equal(publicLabel('ap1-fixture', 'member'), 'member')
})

test('absolute local paths are scrubbed at both excerpt and inbox-detail budgets', () => {
  const paths = [
    '/Users/sample/project', '/home/sample/project', '/private/sample/file', '/tmp/sample/file',
    '/var/sample/file', '/Volumes/sample/file', '/opt/sample/file', '/srv/sample/file',
    'file:///var/sample/file', '"/tmp/Sample Folder/sub/file"'
  ]
  const raw = paths.map((path) => '- ' + path).join('\r\n') + '\r\nBearer fixture-value\r\norca_session_id:fixture'
  for (const max of [384, 8192]) {
    const { text, truncated } = redactText(raw, max, () => '@reviewer')
    assert.equal(truncated, false)
    assert.ok(paths.every((path) => !text.includes(path)))
    assert.doesNotMatch(text, /sample|fixture|\/(?:Users|home|private|tmp|var|Volumes|opt|srv)\//i)
    assert.match(text, /\n- /)
    assert.match(text, /@reviewer$/)
  }
  assert.equal(redact('src/views/format.ts ../tests ~/ops', 80), 'src/views/format.ts ../tests ~/ops')
  assert.equal(redact('核对/tmp/sample/file。', 80), '核对[本机路径]。')
  assert.equal(redact('</tmp/sample/file> <script>样例</script>', 80), '<[本机路径]> <script>样例</script>')
})
