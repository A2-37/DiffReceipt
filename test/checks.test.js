'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { fixture } = require('./support')
const { review, gate } = require('../lib')
const { checkCommands, counts, runCommand } = require('../lib/checks')
const pass = [process.execPath, '--test', '--test-reporter=tap', 'main.test.js']
const js = (source) => [process.execPath, '-e', source]
const sample = (t) => {
  const r = fixture(t)
  r.change()
  return r
}
test('a real pass is associated with the exact diff and test counts', async (t) => {
  const p = await review({ repos: sample(t).repos, commands: [pass] })
  const r = p.repositories[0]
  assert.equal(p.status, 'passed')
  assert.equal(p.unverified, false)
  assert.equal(r.checks[0].digest, r.digest)
  assert.equal(p.stats.passed, 1)
  assert.equal(r.checks[0].exitCode, 0)
  assert.ok(r.checks[0].durationMs > 0)
  assert.equal(gate(p, 'unverified'), false)
})
test('a real test failure produces evidence and blocks default policy', async (t) => {
  const r = sample(t)
  r.put('main.test.js', "require('node:test')('broken',()=>{throw new Error('secret-message')})")
  const p = await review({ repos: r.repos, commands: [pass] })
  assert.equal(p.stats.failed, 1)
  assert.equal(p.status, 'failed')
  assert.equal(p.unverified, true)
  assert.equal(gate(p), true)
  assert.equal(gate(p, 'none'), false)
  assert.ok(!JSON.stringify(p).includes('secret-message'))
})
test('skipped, empty and unsupported suites never claim a pass', async (t) => {
  const r = sample(t)
  r.put('main.test.js', "require('node:test').skip('later',()=>{})")
  const p = await review({
    repos: r.repos,
    commands: [pass, js('process.exit(0)'), js("console.log('# tests 0\\n# pass 0\\n# fail 0')")],
  })
  assert.equal(p.status, 'unverified')
  assert.equal(p.stats.skipped, 1)
  assert.equal(p.stats.commands, 3)
  assert.ok(p.repositories[0].checks.every((c) => c.state === 'unverified'))
})
test('mixed pass and skip leave evidence incomplete', async (t) => {
  const r = sample(t)
  r.put('main.test.js', "const t=require('node:test'); t('ok',()=>{}); t.skip('later',()=>{})")
  const p = await review({ repos: r.repos, commands: [pass] })
  assert.equal(p.status, 'unverified')
  assert.equal(p.stats.passed, 1)
  assert.equal(p.stats.skipped, 1)
})
test('the working tree changes during a check, stopping remaining commands', async (t) => {
  const r = sample(t)
  r.put(
    'main.test.js',
    "require('node:test')('rewrite',()=>require('fs').writeFileSync('main.js','new'))",
  )
  const p = await review({ repos: r.repos, commands: [pass, pass] })
  assert.equal(p.repositories[0].stale, true)
  assert.ok(p.unverified)
  assert.equal(p.stats.commands, 1)
})
test('staged-only comparison with unstaged edits withholds execution', async (t) => {
  const r = sample(t)
  r.git('add', 'main.js')
  r.put('main.js', 'different')
  const p = await review({ repos: r.repos, commands: [pass], mode: 'staged' })
  assert.equal(p.stats.commands, 0)
  assert.equal(p.repositories[0].aligned, false)
})
test('a clean index with staged edits can be tested', async (t) => {
  const r = sample(t)
  r.git('add', 'main.js')
  assert.equal((await review({ repos: r.repos, commands: [pass], mode: 'staged' })).status, 'passed')
})
test('dirty range checkout and historical head withhold execution', async (t) => {
  const r = sample(t)
  const head = r.commit('change')
  r.put('dirty.txt', 'new')
  const p = await review({ repos: r.repos, commands: [pass], mode: 'range', base: r.base, head })
  assert.equal(p.stats.commands, 0)
  assert.equal(p.repositories[0].aligned, false)
  r.commit('next')
  const q = await review({ repos: r.repos, commands: [pass], mode: 'range', base: r.base, head })
  assert.equal(q.stats.commands, 0)
  assert.equal(q.repositories[0].aligned, false)
})
test('empty change does not execute tests', async (t) => {
  const p = await review({ repos: fixture(t).repos, commands: [pass] })
  assert.equal(p.status, 'unverified')
  assert.equal(p.stats.commands, 0)
})
test('a missing executable is a failed check with a machine-readable reason', async (t) => {
  const p = await review({ repos: sample(t).repos, commands: [['not-a-diffreceipt-program-83463']] })
  assert.equal(p.status, 'failed')
  assert.equal(p.repositories[0].checks[0].error, 'ENOENT')
})
test('a timeout and user cancellation terminate the command', async (t) => {
  const r = sample(t),
    wait = js('setTimeout(()=>{},20000)')
  assert.equal((await runCommand(r.root, wait, 120)).state, 'timeout')
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 150)
  assert.equal((await runCommand(r.root, wait, 5000, controller.signal)).state, 'cancelled')
})
test('arguments are literal and logs and private arguments stay out of reports', async (t) => {
  const r = sample(t)
  const result = await runCommand(
    r.root,
    [
      ...js('console.log("my hidden output");process.exit(process.argv[1]==="a && b"?0:1)'),
      'a && b',
      '--token',
      'fake_private_key',
    ],
    5000,
  )
  assert.equal(result.exitCode, 0)
  assert.ok(!JSON.stringify(result).includes('my hidden output'))
  assert.ok(!result.command.includes('fake_private_key'))
})
test('summary parsers support common test formats and reject ambiguous noise', () => {
  for (const text of [
    '# tests 2\n# pass 2\n# fail 0',
    'ℹ tests 2\nℹ pass 2\nℹ fail 0',
    '=== 2 passed in 0.04s ===',
    'Tests: 2 passed, 2 total',
    ' Tests  2 passed (2)',
    'test result: ok. 2 passed; 0 failed; 0 ignored;',
    'Ran 2 tests in 0.010s\n\nOK',
  ])
    assert.equal(counts(text)?.passed, 2, text)
  assert.equal(counts('the build was successful'), null)
  assert.equal(counts('# tests 0\n# pass 5\n# fail 0'), null)
  assert.equal(counts('1 failed, 7 passed in 1.10s').failed, 1)
  assert.equal(counts('1 passed, 3 skipped in 5.2s').skipped, 3)
})
test('invalid command arrays and timeouts rejected before execution', async () => {
  for (const input of ['node --test', [[]], [['']], [[null]], [['a\0']], [['test', 123]]])
    assert.throws(() => checkCommands(input))
  await assert.rejects(review({ timeout: -5 }))
})

test('pytest summaries can start with deselected tests or reruns', () => {
  assert.deepEqual(counts('=== 3 deselected, 2 passed in 0.1s ==='), {
    format: 'pytest', passed: 2, failed: 0, skipped: 0,
  })
  assert.deepEqual(counts('1 rerun, 1 failed in 1.2s'), {
    format: 'pytest', passed: 0, failed: 1, skipped: 0,
  })
})

test('unittest summaries report counts when tests fail', () => {
  const run = (total, end) => {
    const c = counts(`.F\nRan ${total} tests in 0.001s\n\n${end}\n`)
    return [c.format, c.passed, c.failed, c.skipped]
  }
  assert.deepEqual(run(3, 'FAILED (failures=1)'), ['unittest', 2, 1, 0])
  assert.deepEqual(run(5, 'FAILED (failures=1, errors=2, skipped=1)'), ['unittest', 1, 3, 1])
  assert.deepEqual(run(4, 'FAILED (errors=1, expected failures=1)'), ['unittest', 2, 1, 1])
  assert.deepEqual(run(2, 'FAILED (unexpected successes=1)'), ['unittest', 1, 1, 0])
  // Three subtests of one test failed, and a class that could not be set up ran no tests.
  assert.deepEqual(run(1, 'FAILED (failures=3)'), ['unittest', 0, 3, 0])
  assert.deepEqual(run(0, 'FAILED (errors=1)'), ['unittest', 0, 1, 0])
  assert.deepEqual(run(4, 'OK (skipped=1, expected failures=1)'), ['unittest', 2, 0, 2])
})
