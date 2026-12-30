'use strict'
const { spawn } = require('node:child_process')
const { performance } = require('node:perf_hooks')
const { scrub } = require('./util')
function checkCommands(commands) {
  if (
    !Array.isArray(commands) ||
    commands.length > 20 ||
    commands.some(
      (a) =>
        !Array.isArray(a) ||
        !a.length ||
        !a[0] ||
        a.length > 128 ||
        a.some((s) => typeof s !== 'string' || s.includes('\0') || s.length > 8192),
    )
  )
    throw new Error('Use up to 20 nonempty JSON argument arrays, for example ["node","--test"].')
}
function commandLabel(args) {
  const shown = [scrub(args[0])]
  for (let i = 1; i < args.length; i++) {
    const a = args[i],
      before = args[i - 1]
    if (
      /^(?:-e|--eval|-c|--command|--password|--secret|--key|--token|--auth|-p|--api-key)$/i.test(before)
    )
      shown.push('[hidden]')
    else if (/^(?:--?[\w.-]+|[\w.\/:@-]+)$/.test(a) && a.length <= 150) shown.push(scrub(a))
    else if (a.includes('=')) shown.push(scrub(a.split('=')[0]) + '=[hidden]')
    else shown.push('[argument]')
  }
  return shown.join(' ').slice(0, 512)
}
// Keep a short tail in memory only. Unsupported or ambiguous summaries
// remain unverified even when a process exits successfully.
function counts(output) {
  const text = output.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').replace(/\r/g, '')
  const lines = text.split('\n')
  const values = (label) =>
    [...text.matchAll(new RegExp('^(?:#|ℹ|i)\\s+' + label + '\\s+(\\d+)\\s*$', 'gm'))].map((m) => +m[1])
  const sum = (a) => a.reduce((x, y) => x + y, 0)
  const totals = values('tests')
  if (
    totals.length &&
    values('pass').length === totals.length &&
    values('fail').length === totals.length
  ) {
    const passed = sum(values('pass')),
      failed = sum(values('fail')),
      total = sum(totals)
    if (passed + failed <= total)
      return { format: 'TAP / Node', passed, failed, skipped: total - passed - failed }
  }
  const summaries = lines.filter((l) => /^\s*test result: (?:ok|FAILED)\. \d+ passed;/.test(l))
  if (summaries.length) {
    const metric = (k) => sum(summaries.map((l) => +(l.match(new RegExp('(\\d+) ' + k))?.[1] || 0)))
    return {
      format: 'Rust',
      passed: metric('passed'),
      failed: metric('failed'),
      skipped: metric('ignored'),
    }
  }
  const suites = lines.filter((l) =>
    /^\s*Tests(?:\s*:|\s{2,})\s*\d+ (?:passed|failed|skipped|todo)/.test(l),
  )
  const pytest = lines.filter((l) =>
    /^(?:=+\s*)?\d+ (?:passed|failed|skipped|errors?|xfailed|deselected|rerun|warnings?).*\bin [\d.]+s\b/.test(l),
  )
  const rows = suites.length ? suites : pytest
  if (rows.length) {
    const n = (k) => sum(rows.map((l) => +(l.match(new RegExp('(\\d+) ' + k + '\\b'))?.[1] || 0)))
    return {
      format: suites.length ? 'Jest / Vitest' : 'pytest',
      passed: n('passed'),
      failed: n('failed') + n('errors?'),
      skipped: n('skipped') + n('todo') + n('xfailed') + n('xpassed'),
    }
  }
  // For example "Ran 3 tests in 0.001s", then "OK" or "FAILED (failures=1, skipped=1)".
  const ran = text.match(/^Ran (\d+) tests? in [\d.]+s$/m)
  const end = text.match(/^FAILED \((.*)\)$/m) || text.match(/^OK(?: \((.*)\))?$/m)
  if (ran && end) {
    // Split into names first, because "expected failures=1" also contains "failures=1".
    const result = Object.fromEntries((end[1] || '').split(', ').map((part) => part.split('=')))
    const n = (k) => +(result[k] || 0)
    const failed = n('failures') + n('errors') + n('unexpected successes'),
      skipped = n('skipped') + n('expected failures')
    // One test can fail in several subtests, so there can be more failures than tests.
    return { format: 'unittest', passed: Math.max(0, +ran[1] - failed - skipped), failed, skipped }
  }
  return null
}
function runCommand(root, argv, timeout, signal) {
  checkCommands([argv])
  const startedAt = new Date().toISOString(),
    start = performance.now()
  let exe = argv[0],
    args = argv.slice(1)
  if (process.platform === 'win32' && /^(?:npm|npx)(?:\.cmd)?$/i.test(exe)) {
    const path = require('node:path')
    // The editor host executable is Code.exe. Resolve a real Node install
    // instead of giving cmd.exe an interpolated argument string.
    const exists = require('node:fs').existsSync
    const script = exe.toLowerCase().startsWith('npx') ? 'npx-cli.js' : 'npm-cli.js'
    for (const dir of [
      path.dirname(process.execPath),
      ...(process.env.PATH || '').split(path.delimiter),
    ]) {
      if (!path.isAbsolute(dir)) continue
      const npm = path.join(dir, 'node_modules', 'npm', 'bin', script)
      const node = path.join(dir, 'node.exe')
      if (exists(npm) && exists(node)) {
        exe = node
        args = [npm, ...args]
        break
      }
    }
  }
  return new Promise((resolve) => {
    let stdout = '',
      stderr = '',
      stopped = '',
      done = false,
      child,
      timer,
      killTimer
    function finish(exitCode, exitSignal, error) {
      if (done) return
      done = true
      clearTimeout(timer)
      clearTimeout(killTimer)
      signal?.removeEventListener('abort', abort)
      const tests = counts(stdout + '\n' + stderr)
      const state =
        stopped ||
        (error
          ? 'error'
          : exitCode !== 0 || tests?.failed
            ? 'failed'
            : tests?.passed > 0
              ? 'passed'
              : 'unverified')
      resolve({
        command: commandLabel(argv),
        startedAt,
        durationMs: Math.round(performance.now() - start),
        exitCode,
        signal: exitSignal,
        state,
        tests,
        ...(error ? { error: error.code || 'SPAWN_ERROR' } : {}),
      })
    }
    function stop(reason) {
      if (done || stopped) return
      stopped = reason
      if (child?.pid) {
        try {
          if (process.platform === 'win32') {
            spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
              windowsHide: true,
              stdio: 'ignore',
            }).on('error', () => child.kill())
          } else process.kill(-child.pid, 'SIGKILL')
        } catch {
          child.kill('SIGKILL')
        }
      }
      killTimer = setTimeout(() => {
        child.stdout?.destroy()
        child.stderr?.destroy()
        child.unref()
        finish(null, null)
      }, 1500)
    }
    const abort = () => stop('cancelled')
    if (signal?.aborted) {
      stopped = 'cancelled'
      return finish(null, null)
    }
    try {
      const env = { ...process.env, NO_COLOR: '1' }
      for (const key of [
        'GITHUB_OUTPUT',
        'GITHUB_ENV',
        'GITHUB_PATH',
        'GITHUB_STEP_SUMMARY',
        'GITHUB_STATE',
        'GITHUB_TOKEN',
        'GH_TOKEN',
        'NODE_AUTH_TOKEN',
        'OVSX_PAT',
        'VSCE_PAT',
        'NPM_TOKEN',
        'ELECTRON_RUN_AS_NODE',
        'NODE_TEST_CONTEXT',
      ])
        delete env[key]
      child = spawn(exe, args, {
        cwd: root,
        env,
        windowsHide: true,
        shell: false,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      timer = setTimeout(() => stop('timeout'), timeout)
      signal?.addEventListener('abort', abort, { once: true })
      child.stdout.setEncoding('utf8').on('data', (s) => {
        stdout = (stdout + s).slice(-131072)
      })
      child.stderr.setEncoding('utf8').on('data', (s) => {
        stderr = (stderr + s).slice(-131072)
      })
      child.once('error', (e) => finish(null, null, e))
      child.once('close', (code, sig) => finish(code, sig))
    } catch (e) {
      finish(null, null, e)
    }
  })
}
module.exports = { runCommand, counts, checkCommands }
