import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { EventWatch, VERIFIED_DSH, newerThanVerified, setupHealth } from '../lib/host/health.js'

const session = { id: 'S', header: {} }
const agent = { id: 'S', session, status: 'running' }
const completed = { reason: { kind: 'completed' } }

/** Drives runs through a watch and records every verdict. */
function watching() {
  const verdicts = []
  const watch = new EventWatch(ok => verdicts.push(ok))
  const run = (...events) => {
    watch.status(agent, 'running')
    for (const [type, data] of events) watch.event(session, { type, data })
    watch.status(agent, 'idle')
  }
  return { verdicts, watch, run }
}

test('ordinary turns, aborted ones and runs without a turn never raise a fault', () => {
  const { verdicts, watch, run } = watching()
  watch.seed([agent])
  watch.event(session, { type: 'turn/end', data: completed })
  watch.status(agent, 'idle')
  run(['turn/start', {}], ['tool/call', { name: 'bash', callId: 'c' }], ['turn/end', completed])
  run(['turn/start', {}], ['turn/end', { reason: { kind: 'aborted' } }])
  run(['turn/start', {}], ['turn/end', { reason: { kind: 'some-future-kind' } }])
  run(['session/compacted', {}])
  run(['session/compacted', {}])
  watch.event(session, { type: 'turn/end', data: { reason: { kind: 'interrupted' } } })
  watch.event(session, { type: 'turn/end', data: { reason: { kind: 'forked' } } })
  const child = { id: 'C', header: { origin: 'subagent' } }
  watch.status({ id: 'C', session: child }, 'running')
  watch.status({ id: 'C', session: child }, 'idle')
  assert.ok(verdicts.length > 0 && verdicts.every(Boolean))
})

test('missing, renamed or reshaped events count as broken runs', () => {
  for (const broken of [
    [],
    [['turn/start', {}], ['turn/finished', completed]],
    [['turn/start', {}], ['turn/end', { result: 'completed' }]],
    [['turn/start', {}], ['tool/call', { tool: 'bash' }], ['turn/end', completed]],
  ]) {
    const { verdicts, run } = watching()
    run(...broken)
    assert.deepEqual(verdicts, [false])
    run(['turn/start', {}], ['turn/end', completed])
    assert.deepEqual(verdicts, [false, true])
  }
  const { verdicts, watch } = watching()
  for (let i = 0; i < 2; i += 1) watch.event(session, { type: 'turn/end', data: completed })
  assert.deepEqual(verdicts, [false, false], 'turns end but the running state never arrives')
})

/** A health check with manual time; `modules.notify` follows `notify`. */
function checking(t, { desktop = true, notify = true, task = true, version = '9.9.9', dir } = {}) {
  // Not t.mock.timers: on Node 20 it keeps firing an interval that cleared itself.
  const timers = new Set()
  t.mock.method(globalThis, 'setInterval', tick => {
    const timer = { tick, unref() {} }
    timers.add(timer)
    return timer
  })
  t.mock.method(globalThis, 'clearInterval', timer => timers.delete(timer))
  const sent = []
  const disposers = []
  const host = { dir, cfg: { sound: false }, debug() {}, logger: { warn() {} }, modules: () => ({ notify }), webOrigin: () => undefined }
  setupHealth({ effect: fn => disposers.push(fn()) }, host, { desktop, version, send: async n => { sent.push(n) } })
  if (task) host.events.status(agent, 'running')
  return { host, sent, disposers, timers, wait: seconds => { for (let i = 0; i < seconds / 10; i += 1) for (const timer of [...timers]) timer.tick() } }
}

test('a missing desktop window warns once, then stays recorded without restarting the timer', t => {
  const dir = mkdtempSync(join(tmpdir(), 'whale-window-'))
  const { host, sent, wait, timers } = checking(t, { dir })
  wait(50)
  assert.equal(sent.length, 0)
  wait(600)
  assert.equal(sent.length, 1)
  assert.deepEqual(host.faults(), ['window'])
  assert.ok(host.faultText())
  assert.equal(timers.size, 0)
  assert.equal(host.windowSeen, undefined)
  t.mock.restoreAll()
  const again = checking(t, { dir })
  again.wait(600)
  assert.equal(again.host.events.stopped, true)
  assert.deepEqual(again.host.faults(), ['window'])
  assert.equal(again.timers.size, 0)
  assert.equal(again.sent.length, 0)
})

test('a host waiting behind the sign-in screen is not a missing window', t => {
  const { host, sent, wait } = checking(t, { task: false })
  wait(3600)
  assert.equal(sent.length, 0)
  host.events.status(agent, 'running')
  wait(50)
  assert.equal(sent.length, 0)
  wait(10)
  assert.equal(sent.length, 1)
})

test('no window alert once connected, under dsh web, after unload, or with notifications off', t => {
  const connected = checking(t)
  connected.host.windowSeen()
  connected.wait(600)
  assert.equal(connected.sent.length, 0)
  t.mock.restoreAll()
  const web = checking(t, { desktop: false })
  web.wait(600)
  assert.deepEqual(web.host.faults(), [])
  t.mock.restoreAll()
  const unloaded = checking(t)
  for (const dispose of unloaded.disposers) dispose()
  unloaded.wait(600)
  assert.equal(unloaded.sent.length, 0)
  t.mock.restoreAll()
  const muted = checking(t, { notify: false })
  muted.wait(600)
  assert.equal(muted.sent.length, 0)
  assert.deepEqual(muted.host.faults(), ['window'], 'the tray menu still says so')
})

/** One whole run of the session; `sound: false` leaves out its ending. */
function runOnce(host, sound = true) {
  host.events.status(agent, 'running')
  host.events.event(session, { type: 'turn/start', data: {} })
  if (sound) host.events.event(session, { type: 'turn/end', data: completed })
  host.events.status(agent, 'idle')
}

test('the verified DSH version is not checked at all; an unreadable one is', t => {
  const { host, sent, wait } = checking(t, { version: VERIFIED_DSH })
  for (let i = 0; i < 5; i += 1) runOnce(host, false)
  wait(600)
  assert.deepEqual(host.faults(), [])
  assert.equal(sent.length, 0)
  t.mock.restoreAll()
  const unknown = checking(t, { version: 'unknown', desktop: false, task: false })
  for (let i = 0; i < 2; i += 1) runOnce(unknown.host, false)
  assert.deepEqual(unknown.host.faults(), ['events'])
})

test('two broken runs end the check, even after relaunch, until DSH changes version', t => {
  const dir = mkdtempSync(join(tmpdir(), 'whale-fault-'))
  const { host, timers } = checking(t, { dir })
  runOnce(host, false)
  assert.deepEqual(host.faults(), [], 'one odd run proves nothing')
  runOnce(host, false)
  assert.deepEqual(host.faults(), ['events'])
  for (let i = 0; i < 3; i += 1) runOnce(host)
  assert.deepEqual(host.faults(), ['events'])
  assert.equal(timers.size, 0)
  t.mock.restoreAll()
  const again = checking(t, { dir })
  assert.equal(again.host.events.stopped, true)
  assert.deepEqual(again.host.faults(), ['events'])
  assert.equal(again.disposers.length, 0)
  t.mock.restoreAll()
  const changed = checking(t, { dir, version: '9.9.8' })
  assert.deepEqual(changed.host.faults(), [])
  assert.equal(changed.host.events.stopped, false, 'a different version, even a downgrade, starts fresh')
})

test('desktop checks resume across restarts and never repeat a completed part', t => {
  const dir = mkdtempSync(join(tmpdir(), 'whale-healthy-'))
  const first = checking(t, { dir, task: false })
  assert.equal(first.timers.size, 0)
  first.host.windowSeen()
  runOnce(first.host)
  runOnce(first.host)
  assert.equal(first.host.events.stopped, false)
  t.mock.restoreAll()
  const second = checking(t, { dir })
  assert.equal(second.host.windowSeen, undefined)
  assert.equal(second.timers.size, 0)
  runOnce(second.host)
  assert.equal(second.host.events.stopped, true)
  t.mock.restoreAll()
  const third = checking(t, { dir })
  assert.equal(third.host.events.stopped, true)
  assert.equal(third.disposers.length, 0)
  for (let i = 0; i < 5; i += 1) runOnce(third.host, false)
  assert.deepEqual(third.host.faults(), [])
  t.mock.restoreAll()
  const web = checking(t, { dir, desktop: false })
  assert.equal(web.host.events.stopped, false, 'web is independent of desktop')
  t.mock.restoreAll()
  const changed = checking(t, { dir, version: '9.9.10' })
  assert.equal(changed.host.events.stopped, false)
  assert.equal(changed.timers.size, 1)
})

test('one check samples at most three runs even when results alternate', t => {
  for (const first of [false, true]) {
    const { host } = checking(t, { desktop: false })
    for (const ok of [first, !first, first]) runOnce(host, ok)
    assert.equal(host.events.stopped, true)
    assert.deepEqual(host.faults(), first ? [] : ['events'])
    t.mock.restoreAll()
  }
})

test('a corrupt or unwritable cache cannot disable the check or break task processing', t => {
  const dir = mkdtempSync(join(tmpdir(), 'whale-unreadable-'))
  const file = join(dir, 'health-web.json')
  writeFileSync(file, '{')
  for (const path of [dir, file]) {
    const { host } = checking(t, { dir: path, desktop: false })
    assert.equal(host.events.stopped, false)
    for (let i = 0; i < 3; i += 1) runOnce(host)
    assert.equal(host.events.stopped, true)
    t.mock.restoreAll()
  }
})

test('only versions after the verified one count as newer, in both halves', () => {
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const [copy] = /var VERIFIED_DSH = [\s\S]*?\n {4}\}\r?\n/u.exec(source)
  const browser = new Function(`${copy}; return { VERIFIED_DSH, newerThanVerified }`)()
  assert.equal(browser.VERIFIED_DSH, VERIFIED_DSH)
  assert.equal(VERIFIED_DSH, '0.4.0-rc.2', 'the versions below are chosen around this one')
  for (const newer of [newerThanVerified, browser.newerThanVerified]) {
    for (const version of ['0.1.9', '0.2.1-rc.2', '0.2.2-rc.5', '0.2.10', '0.3.0-rc.5', '0.3.0', '0.4.0-alpha.9', '0.4.0-rc', '0.4.0-rc.0', '0.4.0-rc.1', '0.4.0-rc.2', '0.4.0-rc.2+build']) assert.equal(newer(version), false, version)
    for (const version of ['0.4.0-rc.3', '0.4.0-rc.10', '0.4.0-rc.2.1', '0.4.0', '0.4.1-alpha.1', '0.10.0', '1.0.0-rc.1', undefined, 'next']) assert.equal(newer(version), true, String(version))
  }
})
