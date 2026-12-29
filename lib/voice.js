/**
 * The whale's voice: notification wording in the mascot's own tone — a
 * plump blue whale girl who is cheerful, a little proud, and very fond of
 * you. One line per event type, several variants each; the variant is picked
 * from the event's seq so the same event reads the same on every screen.
 *
 * Returns { title, body }. `title` is the short headline shown in bold by the
 * OS; `body` carries the session name (in 『』) and the question / reason.
 */

const LINES = {
  completed: [
    { title: '🐳 搞定啦', body: '『{s}』做完了' },
    { title: '🐳 任务完成', body: '『{s}』已经办妥' },
    { title: '🐳 浮出水面', body: '『{s}』收工啦' },
    { title: '🐳 顺利完成', body: '『{s}』跑完了' },
  ],
  choice: [
    { title: '🐳 该你拍板', body: '『{s}』 {q}' },
    { title: '🐳 请做选择', body: '『{s}』 {q}' },
    { title: '🐳 等你挑方案', body: '『{s}』 {q}' },
  ],
  input: [
    { title: '🐳 等你回复', body: '『{s}』 {q}' },
    { title: '🐳 需要你补充', body: '『{s}』 {q}' },
    { title: '🐳 有问题问你', body: '『{s}』 {q}' },
  ],
  approval: [
    { title: '🐳 等待确认', body: '『{s}』 {q}' },
    { title: '🐳 需要审批', body: '『{s}』 {q}' },
  ],
  // Several tasks finished within a few seconds of the first one: one notice for all of them.
  completedMany: [
    { title: '🐳 搞定 {n} 个', body: '{list}' },
    { title: '🐳 完成 {n} 个', body: '{list}' },
  ],
  failed: [
    { title: '🐳 任务失败', body: '『{s}』 {q}' },
    { title: '🐳 遇到状况', body: '『{s}』 {q}' },
  ],
}

const FALLBACK = { title: '🐳 DeepSeek Harness', body: '『{s}』{q}' }
/** Session names a merged notice spells out before saying "等 n 个". */
const LIST_MAX = 3

function listOf(sessions, count) {
  const names = sessions.slice(0, LIST_MAX).map(s => `『${s.title || '会话'}』`).join('')
  return sessions.length > LIST_MAX ? `${names}等 ${count} 个任务` : names
}

/**
 * @param {{type: string, seq?: number, title: string, body?: string, count?: number, sessions?: {title: string}[]}} event
 *   `count` + `sessions`: a merged notice for several completions (lib/notices.js).
 * @returns {{title: string, body: string}}
 */
export function speak(event) {
  if (event.type === 'completed' && event.count > 1 && Array.isArray(event.sessions)) {
    const variants = LINES.completedMany
    const line = variants[Math.abs(event.seq ?? 0) % variants.length]
    return { title: line.title.replace('{n}', event.count), body: line.body.replace('{list}', listOf(event.sessions, event.count)) }
  }
  const variants = LINES[event.type] ?? [FALLBACK]
  const line = variants[Math.abs(event.seq ?? 0) % variants.length]
  const session = event.title || '这个会话'
  const detail = (event.body ?? '').trim()
  const body = line.body.replace('{s}', session).replace('{q}', detail)
  // No detail to show: drop a dangling "：" or "　" left behind by the template.
  return { title: line.title, body: body.replace(/[：:]\s*$/u, '').replace(/[：:]\s*　/u, '　').replace(/\s+$/u, '') }
}
