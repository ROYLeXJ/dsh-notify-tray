import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const proxies = new Map()

// libuv before 1.48 pads abstract names to sizeof(sockaddr_un). D-Bus uses
// their exact length, so those runtimes need a filesystem socket to the same bus.
export function proxyAbstractBus(address) {
  if (proxies.has(address)) return proxies.get(address)

  const dir = mkdtempSync('/tmp/dsh-dbus-')
  const socket = join(dir, 'bus')
  const child = spawn('xdg-dbus-proxy', ['--fd=3', address, socket], {
    stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
  })
  const control = child.stdio[3]
  const clean = () => rmSync(dir, { recursive: true, force: true })
  process.once('exit', clean)
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('xdg-dbus-proxy startup timed out'))
      child.kill()
    }, 10_000)
    // The proxy writes one byte when listening and exits when this fd closes.
    control.once('data', () => {
      clearTimeout(timer)
      child.unref()
      control.unref()
      resolve(`unix:path=${socket}`)
    })
    child.once('error', reject)
    control.once('error', reject)
    child.once('close', () => {
      clearTimeout(timer)
      proxies.delete(address)
      process.removeListener('exit', clean)
      clean()
      reject(new Error('xdg-dbus-proxy exited before it was ready'))
    })
  })
  proxies.set(address, ready)
  return ready
}
