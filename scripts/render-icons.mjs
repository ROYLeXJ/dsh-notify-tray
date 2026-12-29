// Regenerate the README status-bar preview. The notification bell lives in lib/assets/.
import { writeFileSync } from 'node:fs'
import { BOUNDS, WHALE_RGB, whaleAnimation } from '../lib/whale.js'

const num = v => Number(v.toFixed(2))

function toSvgPath(paths) {
  return paths.map(sub => sub.map(cmd => `${cmd[0]}${cmd.slice(1).map(num).join(' ')}`).join(' ')).join(' ')
}

const states = [['idle', '空闲'], ['running', '运行中'], ['attention', '等你处理'], ['error', '刚失败'], ['done', '刚完成']]
const cell = 120
let x = 0
let body = ''
for (const [state, label] of states) {
  // Mid-animation frame, so the sheet shows each state's pose.
  const { frames } = whaleAnimation(state)
  body += `<g transform="translate(${x + 10} ${10 + (100 - BOUNDS.h) / 2 - BOUNDS.y})"><path d="${toSvgPath(frames[Math.floor(frames.length * 0.4)])}" fill="rgb(${WHALE_RGB.join(',')})"/></g>`
  body += `<text x="${x + 60}" y="112" text-anchor="middle" font-family="-apple-system, PingFang SC, Microsoft YaHei, sans-serif" font-size="12" fill="#555">${label}</text>`
  x += cell
}
const preview = `<svg xmlns="http://www.w3.org/2000/svg" width="${cell * states.length}" height="124" viewBox="0 0 ${cell * states.length} 124"><rect width="100%" height="100%" rx="12" fill="#f5f6fa"/>${body}</svg>`
writeFileSync(new URL('../assets/preview.svg', import.meta.url), preview)
console.log(`assets/preview.svg written (bounds ${BOUNDS.w}×${BOUNDS.h})`)
