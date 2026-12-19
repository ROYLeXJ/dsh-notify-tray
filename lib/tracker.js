/**
 * Session state tracker: folds `agent/status` and `session/event` into the
 * per-session facts the tray shows (running / waiting for you / last result)
 * and emits one notification event per user-relevant transition.
 *
 * Pure logic, no DSH imports, so it is unit-testable with plain objects.
 */

/** Question tool name used by dsh-tool-ask-user. */
const ASK_TOOL = 'ask_user_question'
/** Body excerpt cap so system notifications stay compact. */
const BODY_MAX = 90

export function clip(text, max = BODY_MAX) {
  const flat = String(text ?? '').replace(/\s+/gu, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

export function localDate(time = Date.now()) {
  const d = new Date(time)
  const pad = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** True for top-level sessions; subagent children never notify on their own. */
export function isTopLevel(session) {
  const header = session?.header
  if (header === undefined) return true
  return !(header.delegationDepth > 0) && header.origin !== 'subagent'
}

/**
 * Classify an ask_user_question call: any question offering options (or a
 * plan review) needs a choice; free-text questions need input.
 */
export function classifyQuestion(argumentsJson) {
  let questions = []
  try {
    questions = JSON.parse(argumentsJson)?.questions ?? []
  } catch {
    return { kind: 'input', text: '' }
  }
  const first = questions[0] ?? {}
  const text = first.header ? `${first.header}：${first.question ?? ''}` : (first.question ?? '')
  if (questions.some(q => q?.intent?.kind === 'plan-review')) return { kind: 'choice', text: text || '计划待确认' }
  if (questions.some(q => Array.isArray(q?.options) && q.options.length > 0)) return { kind: 'choice', text }
  return { kind: 'input', text }
}

/** Map a TurnEndReason onto the outcome the user cares about, or undefined to stay silent. */
export function outcomeOf(reason) {
  switch (reason?.kind) {
    case 'completed': return { kind: 'completed' }
    case 'error': return { kind: 'failed', detail: reason.error?.message ?? '' }
    case 'max-tokens': return { kind: 'failed', detail: '输出达到长度上限' }
    case 'blocked': return { kind: 'failed', detail: '被拦截' }
    case 'aborted': return { kind: 'aborted' }
    default: return undefined // forked / interrupted (crash marker) / unknown
  }
}

export class Tracker {
  constructor({ now = () => Date.now() } = {}) {
    this.now = now
    /** @type {Map<string, any>} */
    this.sessions = new Map()
    this.day = { date: localDate(now()), completed: 0, failed: 0, aborted: 0 }
    this.seq = 0
    this.listeners = new Set()
    this.changeListeners = new Set()
  }

  onEvent(listener) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  onChange(listener) {
    this.changeListeners.add(listener)
    return () => this.changeListeners.delete(listener)
  }

  entry(id, session) {
    let entry = this.sessions.get(id)
    if (entry === undefined) {
      const cwd = session?.header?.cwd
      entry = {
        id,
        title: undefined,
        cwd,
        running: false,
        /** When the current run started (for "已运行 n 分钟"). */
        since: undefined,
        /** Last tool the running agent called (what it is doing right now). */
        tool: undefined,
        pending: new Map(),
        last: undefined,
        updatedAt: this.now(),
      }
      this.sessions.set(id, entry)
    }
    return entry
  }

  labelOf(entry) {
    if (entry.title) return entry.title
    if (entry.cwd) return entry.cwd.split(/[\\/]/u).filter(Boolean).pop() ?? entry.cwd
    return '会话'
  }

  rollDay() {
    const today = localDate(this.now())
    if (this.day.date !== today) this.day = { date: today, completed: 0, failed: 0, aborted: 0 }
  }

  emit(type, entry, body) {
    const event = { seq: ++this.seq, type, sessionId: entry.id, title: this.labelOf(entry), body: clip(body), at: this.now() }
    for (const listener of this.listeners) listener(event)
  }

  changed() {
    for (const listener of this.changeListeners) listener()
  }

  /** Seed from agents already alive when the plugin starts. */
  seed(agents) {
    for (const agent of agents) {
      if (!isTopLevel(agent.session)) continue
      const entry = this.entry(agent.id, agent.session)
      entry.running = agent.status === 'running'
      if (entry.running) entry.since = this.now()
    }
    this.changed()
  }

  agentStatus(agent, status) {
    if (!isTopLevel(agent.session)) return
    const entry = this.entry(agent.id, agent.session)
    const running = status === 'running'
    if (running && !entry.running) entry.since = this.now()
    entry.running = running
    entry.updatedAt = this.now()
    // An idle agent is waiting on nothing the tray should still count.
    if (!entry.running) {
      entry.pending.clear()
      entry.tool = undefined
    }
    this.changed()
  }

  agentDisposed(agent) {
    if (this.sessions.delete(agent.id)) this.changed()
  }

  /** Computer Use asks directly, without an approval/asked event or a tool call id. */
  beginComputerApproval(request) {
    const session = request?.agent?.session
    const question = request?.questions?.[0]
    if (!session?.id || !isTopLevel(session) || request.signal?.aborted || request.wait
      || question?.intent?.kind !== 'approval') return
    let text
    if (question.id === 'cua-app-access') {
      const name = question.intent.subject?.name
      text = name ? `请求访问和操作「${name}」` : '请求访问和操作应用'
    } else if (question.id === 'cua-system-input') {
      text = '请求直接控制键盘和鼠标'
    } else return

    // The question ids identify the action, so two applications can share one id.
    const key = Symbol(question.id)
    const entry = this.entry(session.id, session)
    entry.pending.set(key, { kind: 'approval', text, since: this.now() })
    this.emit('approval', entry, text)
    this.changed()
    return () => {
      if (entry.pending.delete(key)) this.changed()
    }
  }

  sessionEvent(session, event) {
    if (!isTopLevel(session)) return
    const entry = this.entry(session.id, session)
    const data = event.data ?? {}
    switch (event.type) {
      case 'session/title':
        entry.title = data.title
        return
      case 'approval/asked': {
        const body = data.reason || `工具 ${data.toolName} 需要你批准`
        entry.pending.set(`approval:${data.id}`, { kind: 'approval', text: body, since: this.now(), callId: data.callId })
        this.emit('approval', entry, body)
        break
      }
      case 'approval/decided':
        entry.pending.delete(`approval:${data.id}`)
        break
      case 'tool/call': {
        entry.tool = data.name
        if (data.name !== ASK_TOOL) break
        const { kind, text } = classifyQuestion(data.arguments)
        entry.pending.set(`question:${data.callId}`, { kind, text, since: this.now() })
        this.emit(kind, entry, text)
        break
      }
      case 'tool/result': {
        // ToolResultMessage names the call it answers `toolCallId` (mirrored in `source.callId`).
        const callId = data.message?.toolCallId ?? data.message?.source?.callId
        if (callId === undefined) return
        let cleared = entry.pending.delete(`question:${callId}`)
        // An approval for this call is settled once the call has a result, even if `approval/decided` was missed.
        for (const [key, wait] of entry.pending) {
          if (wait.callId === callId) cleared = entry.pending.delete(key) || cleared
        }
        if (!cleared) return
        break
      }
      case 'turn/end': {
        const outcome = outcomeOf(data.reason)
        entry.pending.clear()
        entry.tool = undefined
        if (outcome === undefined) break
        this.rollDay()
        this.day[outcome.kind] += 1
        entry.last = { kind: outcome.kind, at: this.now(), detail: outcome.detail }
        if (outcome.kind === 'completed') this.emit('completed', entry, '任务已完成')
        else if (outcome.kind === 'failed') this.emit('failed', entry, outcome.detail || '任务失败')
        break
      }
      default:
        return
    }
    entry.updatedAt = this.now()
    this.changed()
  }

  /** Aggregate view used by the tray and the client. */
  summary() {
    this.rollDay()
    let running = 0
    const waiting = []
    for (const entry of this.sessions.values()) {
      if (entry.running) running += 1
      for (const wait of entry.pending.values()) {
        waiting.push({ sessionId: entry.id, title: this.labelOf(entry), kind: wait.kind, text: clip(wait.text, 60), since: wait.since })
      }
    }
    waiting.sort((a, b) => a.since - b.since)
    const recent = [...this.sessions.values()]
      .filter(entry => entry.last !== undefined)
      .sort((a, b) => b.last.at - a.last.at)
      .slice(0, 5)
      .map(entry => ({ sessionId: entry.id, title: this.labelOf(entry), kind: entry.last.kind, at: entry.last.at }))
    const runningList = [...this.sessions.values()]
      .filter(entry => entry.running)
      .sort((a, b) => (a.since ?? 0) - (b.since ?? 0))
      .map(entry => ({ sessionId: entry.id, title: this.labelOf(entry), since: entry.since, tool: entry.tool }))
    return { running, runningList, waiting, recent, today: { ...this.day } }
  }

  /** Ids of the sessions that wait on the user right now. */
  waitingSessions() {
    const ids = new Set()
    for (const entry of this.sessions.values()) if (entry.pending.size > 0) ids.add(entry.id)
    return ids
  }
}
