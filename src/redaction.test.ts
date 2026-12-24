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

test('spawn assignments and standalone access tokens are scrubbed before display limits', () => {
  const key = 'ORCA_AGENT_SESSION_SPAWN_TOKEN'
  const secrets = [
    `${key}=fixture-spawn`, `"${key}" : "fixture spawn with spaces"`,
    `'${key}'\t=\t'fixture spawn with spaces'`, `${key}\tfixture-spawn`,
    `"${key}" "fixture spawn with spaces"`, 'ya29.fixture-access_A9-with-a-long-suffix'
  ]
  for (const secret of secrets) {
    assert.equal(redact(`前文 (${secret}) 后文`, 144), '前文 ([已脱敏]) 后文')
    for (const budget of [144, 384, 8192, 320, 400, 480]) {
      const end = '[已脱敏] 后文'
      const start = '前'.repeat(Math.floor((budget - Buffer.byteLength(end) - 1) / 3)) + ' '
      assert.ok(Buffer.byteLength(start + secret) > budget)
      assert.deepEqual(redactText(start + secret + ' 后文', budget), { text: start + end, truncated: false })
      const clipped = redactText(start + secret + ' 后文保留到边界', budget)
      assert.equal(clipped.truncated, true)
      assert.ok(Buffer.byteLength(clipped.text) <= budget)
      assert.ok(clipped.text.startsWith(start + '[已脱敏]'))
      assert.ok((start + '[已脱敏] 后文保留到边界').startsWith(clipped.text.slice(0, -1)))
      assert.match(clipped.text, /…$/)
    }
  }
  assert.equal(redact('Token ya29.fixture.segment_2. Next sentence.', 144), 'Token [已脱敏]. Next sentence.')
  assert.equal(redact('Reference ya29. and fixtureya29.notes', 144), 'Reference ya29. and fixtureya29.notes')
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

test('each absolute path stays bounded when shell assignments, prose and code share a line', () => {
  const roots = ['private', 'tmp', 'var', 'Volumes', 'opt', 'Users']
  for (const root of roots) {
    const path = '/' + root + '/fixture/private-file'
    for (const raw of [
      'HOME=/Users/alice NEXT=' + path, 'Read /home/alice then ' + path,
      'Copied /Users/alice to ' + path, '"HOME=/Users/alice NEXT=' + path + '"',
      'Open `/Users/alice` and `' + path + '`', '核对（' + path + '）与（读/写）'
    ]) {
      for (const budget of [120, 8192]) {
        const text = redact(raw, budget)
        assert.doesNotMatch(text, /\/(?:Users|home|private|tmp|var|Volumes|opt)\/|alice|fixture/)
        assert.match(text, /\[本机路径\]|~\/private-file/)
      }
    }
  }
  assert.equal(redact('/Users/Example Person/repo /tmp/fixture', 120), '~/repo [本机路径]')
  assert.equal(redact('核对（/tmp/fixture）与【/opt/fixture】：读/写', 120), '核对（[本机路径]）与【[本机路径]】：读/写')
})

test('a bare home leaves the following prose and separately written relative paths intact', () => {
  for (const [lead, home, suffix] of [
    ['Blocked in', '/Users/alice', 'because src/evidence.ts failed'],
    ['Check', '/Users/alice', 'with ./src/evidence.ts'],
    ['See', '/Users/alice', 'then check src/evidence.ts'],
    ['See', '/Users/alice', 'and check docs/guide.md.'],
    ['See', '/Users/alice', 'and check ~/notes/summary.md'],
    ['Compare', '/Users/alice', 'with ./'],
    ['目录', '/Users/alice', '见 ../src/file.ts'],
    ['路径', '/Users/alice', '下的 src/evidence.ts 有变更'],
    ['Blocked in', '/home/sample', 'when scripts/unit/run.sh exited'],
    ['Check', String.raw`C:\Users\sample`, String.raw`with ..\src\format.ts`],
    ['目录', '/Users/alice', '下存在 读/写 冲突'],
    ['目录', '/Users/alice', '下 读/写 冲突'],
    ['目录', '/home/sample', '中出现 输入/输出 不一致'],
    ['目录', '/home/sample', '中出现 输入/输出，请核对']
  ]) {
    assert.equal(redact(`${lead} ${home} ${suffix}`, 384), `${lead} [本机路径] ${suffix}`)
  }
})

test('tab-separated columns end a bare home path', () => {
  for (const suffix of ['读/写', 'src/evidence.ts\tfailed', 'branch\tfix/redaction']) {
    assert.equal(redact(`cwd\t/Users/alice\t${suffix}`, 384), `cwd\t[本机路径]\t${suffix}`)
  }
})

test('source references retain their line numbers, separators and notes', () => {
  for (const reference of [
    'src/evidence.ts:42', 'src/evidence.ts:42:5', 'src/evidence.ts, src/swarm.ts',
    'src/evidence.ts:42、src/swarm.ts:7', 'src/evidence.ts (line 42)',
    'src/evidence.ts（第 42 行）', 'src/evidence.ts,'
  ]) {
    for (const [lead, tail] of [['Blocked in', 'because'], ['路径', '下的']]) {
      const suffix = `${tail} ${reference} ${lead === '路径' ? '有变更' : 'failed'}`
      assert.equal(redact(`${lead} /Users/alice ${suffix}`, 384), `${lead} [本机路径] ${suffix}`)
    }
  }
})

test('Chinese punctuation separates a source reference from prose without a space', () => {
  for (const reference of [
    'src/evidence.ts（第 42 行）有变更', 'src/evidence.ts，请核对', 'src/evidence.ts：有变更',
    'src/evidence.ts；请检查', 'src/evidence.ts:42，有变更', 'src/evidence.ts、src/swarm.ts（共 2 处）有变更',
    'lib/view.ts (line 3)有变更', 'tests/unit.ts:8:2-9:4。请核对', 'docs/guide.md。'
  ]) {
    assert.equal(redact(`路径 /Users/alice 下的 ${reference}`, 384), `路径 [本机路径] 下的 ${reference}`)
  }
})

test('source ranges, lists and notes do not change the home boundary', () => {
  for (const suffix of [
    'then check src/evidence.ts:42-50', 'when src/redaction.ts:10,16 failed',
    'when src/file.ts:42:5-48:7, 2 checks failed', 'when src/file.ts:42 - failed',
    'when src/file.ts (line 3), src/other.ts (line 7) failed', 'when docs/guide.md#L1-L3 changed',
    'when src/file.ts:3-5,src/other.ts:7-9 failed'
  ]) {
    assert.equal(redact(`See /home/sample ${suffix}`, 384), `See [本机路径] ${suffix}`)
  }
})

test('an ambiguous home path keeps space-separated name components private', () => {
  for (const path of [
    '/Users/first lastname/repo', '/home/测试 账号/repo', '/Users/测试\u3000账号/repo',
    '/Users/тест учётная запись/repo', '/Users/first  lastname/repo',
    String.raw`C:\Users\first lastname\repo`,
    'D:/Users/测试 账号/repo', '/Users/first because/repo',
    '/Users/first because lastname/repo.ts', '/Users/测试 下存在 账号/资料'
  ]) {
    assert.equal(redact(`Open ${path}`, 384), `Open ~/${path.split(/[/\\]/).at(-1)}`)
    assert.equal(redact(`Open "${path}" after checks`, 384), 'Open "[本机路径]" after checks')
  }
  assert.equal(redact('/Users/first because lastname/repo.ts failed', 384), '~/repo.ts failed')
  assert.equal(redact('/Users/测试 账号/仓库 失败', 384), '~/仓库 失败')
  for (const file of ['file.ts', 'file.ts:42', 'file.ts:42-50']) {
    assert.equal(redact(`/Users/first lastname src/${file}`, 384), `~/${file}`)
  }
  assert.equal(redact('/Users/测试 账号/文件.ts:42，请核对', 384), '~/文件.ts:42，请核对')
  assert.equal(redact('/Users/测试 账号/资料，请核对', 384), '~/资料，请核对')
  assert.equal(redact('/Users/测试 下 账号/资料。', 384), '~/资料。')
  assert.equal(redact(String.raw`C:\Users\first lastname\repo.ts（第 42 行）有变更`, 384), '~/repo.ts（第 42 行）有变更')
})

test('Chinese slash compounds and slash commands remain readable alongside absolute paths', () => {
  for (const value of [
    '优先指标行/回执字段', '检查名/退出码/耗时', '已用/剩余额度', '拆分侧栏/画布导航意图',
    '核对（输入/输出）与（读/写）权限', '【新建/删除】与「读取/写入」',
    '执行 /pstack-blast-radius 与 /pstack-statechart', '执行 `/pstack-architect` 或 "/pstack-correct"'
  ]) {
    assert.equal(redact(value + ' /tmp/fixture', 180), value + ' [本机路径]')
  }
  assert.equal(redact('/pstack-fixture/report.md', 120), '[本机路径]')
})
