import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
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

test('missing, renamed or reshaped events are a fault after two runs, and one sound run clears it', () => {
  for (const broken of [
    [],
    [['turn/start', {}], ['turn/finished', completed]],
    [['turn/start', {}], ['turn/end', { result: 'completed' }]],
    [['turn/start', {}], ['tool/call', { tool: 'bash' }], ['turn/end', completed]],
  ]) {
    const { verdicts, run } = watching()
    run(...broken)
    assert.deepEqual(verdicts, [], 'one odd run proves nothing')
    run(...broken)
    assert.deepEqual(verdicts, [false])
    run(['turn/start', {}], ['turn/end', completed])
    assert.deepEqual(verdicts, [false, true])
  }
  const { verdicts, watch } = watching()
  for (let i = 0; i < 2; i += 1) watch.event(session, { type: 'turn/end', data: completed })
  assert.deepEqual(verdicts, [false], 'turns end but the running state never arrives')
})

/** A health check with manual time; `modules.notify` follows `notify`. */
function checking(t, { desktop = true, notify = true, task = true, version = '9.9.9' } = {}) {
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
  const host = { cfg: { sound: false }, debug() {}, logger: { warn() {} }, modules: () => ({ notify }), webOrigin: () => undefined }
  setupHealth({ effect: fn => disposers.push(fn()) }, host, { desktop, version, send: async n => { sent.push(n) } })
  if (task) host.events.status(agent, 'running')
  return { host, sent, disposers, wait: seconds => { for (let i = 0; i < seconds / 10; i += 1) for (const timer of [...timers]) timer.tick() } }
}

test('a desktop window that never connects is announced once and withdrawn when it does', t => {
  const { host, sent, wait } = checking(t)
  wait(50)
  assert.equal(sent.length, 0)
  wait(600)
  assert.equal(sent.length, 1)
  assert.deepEqual(host.faults(), ['window'])
  assert.ok(host.faultText())
  host.windowSeen()
  assert.deepEqual(host.faults(), [])
  assert.equal(host.faultText(), undefined)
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
  const unknown = checking(t, { version: undefined, desktop: false, task: false })
  for (let i = 0; i < 2; i += 1) runOnce(unknown.host, false)
  assert.deepEqual(unknown.host.faults(), ['events'])
})

test('the check ends once enough runs were sound, and goes on while they are not', t => {
  const { host } = checking(t, { desktop: false, task: false })
  for (let i = 0; i < 2; i += 1) runOnce(host, false)
  assert.deepEqual(host.faults(), ['events'])
  for (let i = 0; i < 3; i += 1) runOnce(host)
  assert.deepEqual(host.faults(), [])
  for (let i = 0; i < 5; i += 1) runOnce(host, false)
  assert.deepEqual(host.faults(), [], 'nothing is watched after that')
})

test('only versions after the verified one count as newer, in both halves', () => {
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const [copy] = /var VERIFIED_DSH = [\s\S]*?\n {4}\}\r?\n/u.exec(source)
  const browser = new Function(`${copy}; return { VERIFIED_DSH, newerThanVerified }`)()
  assert.equal(browser.VERIFIED_DSH, VERIFIED_DSH)
  assert.equal(VERIFIED_DSH, '0.3.0-rc.1', 'the versions below are chosen around this one')
  for (const newer of [newerThanVerified, browser.newerThanVerified]) {
    for (const version of ['0.1.9', '0.2.1-rc.2', '0.2.2-rc.5', '0.2.10', '0.3.0-alpha.9', '0.3.0-rc', '0.3.0-rc.0', '0.3.0-rc.1', '0.3.0-rc.1+build']) assert.equal(newer(version), false, version)
    for (const version of ['0.3.0-rc.2', '0.3.0-rc.10', '0.3.0-rc.1.1', '0.3.0', '0.3.1-alpha.1', '0.10.0', '1.0.0-rc.1', undefined, 'next']) assert.equal(newer(version), true, String(version))
  }
})
