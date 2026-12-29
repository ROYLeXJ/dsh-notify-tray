/**
 * Host-side OS integration: native system notifications and bringing the DSH window forward.
 */
import { registerWindowsSender, WINDOWS_SENDER, issueWindowsClick } from './windows-toast.js'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'

function run(file, args, options = {}) {
  return new Promise(resolve => {
    try {
      const child = spawn(file, args, { stdio: 'ignore', windowsHide: true, ...options })
      child.on('error', () => resolve(false))
      child.on('exit', code => resolve(code === 0))
      if (options.detached) {
        child.unref()
        resolve(true)
      }
    } catch {
      resolve(false)
    }
  })
}

/** PowerShell single-quoted literal. */
const ps = text => `'${String(text).replace(/'/gu, "''")}'`
const xmlEscape = text => String(text).replace(/[&<>"']/gu, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c])

function powershell() {
  const root = process.env.SystemRoot ?? 'C:\\Windows'
  return `${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`
}

/**
 * Linux Desktop's CLI also runs in Electron's Node mode. Prefer the launcher's
 * profile name, falling back to the process for hosts without profile metadata.
 */
export function desktopHosted(profileName) {
  if (profileName) return profileName === 'desktop'
  return Boolean(process.versions.electron && process.env.ELECTRON_RUN_AS_NODE)
}

/** Windows delivers activation via the plugin protocol even after the sender exits. */
export function toastXml({ title, body, launch, sound = true }) {
  const activation = launch ? ` activationType="protocol" launch="${xmlEscape(launch)}"` : ''
  const audio = sound ? '<audio src="ms-winsoundevent:Notification.Default"/>' : '<audio silent="true"/>'
  return `<toast${activation}><visual><binding template="ToastGeneric">`
    + `<text>${xmlEscape(title)}</text><text>${xmlEscape(body)}</text></binding></visual>${audio}</toast>`
}

/** Toast group every notification of this plugin is filed under. */
const TOAST_GROUP = 'dsh-notify-tray'

/**
 * A toast Tag for a key (session id). Windows caps tags at 16 characters on
 * older Windows 10 builds, so the key is hashed down to that.
 */
export function toastTag(key) {
  return createHash('sha1').update(String(key)).digest('base64url').slice(0, 16)
}

function runPowerShell(lines) {
  const script = [
    "$ErrorActionPreference='Stop'",
    `$null = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]`,
    ...lines,
  ].join('; ')
  // -EncodedCommand sidesteps every command-line quoting rule (emoji, quotes, newlines).
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  return run(powershell(), ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded])
}

/**
 * Show one toast through WinRT from a short-lived PowerShell; no tray icon
 * involved. A toast with the same Tag + Group replaces the earlier one.
 */
function windowsToast(xml, key) {
  return runPowerShell([
    `$null = [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]`,
    `$doc = New-Object Windows.Data.Xml.Dom.XmlDocument`,
    `$doc.LoadXml(${ps(xml)})`,
    `$toast = New-Object Windows.UI.Notifications.ToastNotification $doc`,
    '$toast.ExpirationTime = [DateTimeOffset]::Now.AddDays(7)',
    ...(key !== undefined ? [`$toast.Tag = ${ps(toastTag(key))}`, `$toast.Group = ${ps(TOAST_GROUP)}`] : []),
    `[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier(${ps(WINDOWS_SENDER)}).Show($toast)`,
  ])
}

/**
 * Send a host notification on Windows or Linux/BSD.
 * @param {{title: string, body: string, sound?: boolean, onClick?: () => void, webOrigin?: () => string | undefined, state?: string, iconDir?: string, sessionId?: string, storageDir?: string, key?: string}} n
 */
export async function systemNotify(n) {
  if (process.platform === 'darwin') return false
  if (process.platform === 'win32') {
    await registerWindowsSender(run, powershell())
    const target = desktopHosted() ? 'dsh://open' : safeOrigin(n.webOrigin)
    const click = n.storageDir && issueWindowsClick(n.storageDir, n.sessionId, target)
    return windowsToast(toastXml({ title: n.title, body: n.body, launch: click ? 'dsh-notify-tray://click/' + click : target, sound: n.sound !== false }), n.key)
  }
  // Linux / BSD: D-Bus first (clickable), notify-send as a fallback.
  try {
    const { linuxNotify } = await import('./tray/linux.js')
    await linuxNotify({ title: n.title, body: n.body, sound: n.sound !== false, onClick: n.onClick, state: n.state, iconDir: n.iconDir, key: n.key })
    return true
  } catch {
    let icon = ''
    try {
      const { notifyIcon } = await import('./tray/linux.js')
      icon = notifyIcon(n.state, n.iconDir).path
    } catch {}
    return run('notify-send', ['-a', 'DeepSeek Harness', ...(icon ? ['-i', icon] : []), n.title, n.body])
  }
}

/**
 * Tell the user this plugin itself is broken. macOS task notifications come
 * from the DSH window; this is for when that window cannot show any.
 */
export function systemAlert({ title, body, sound, webOrigin }) {
  if (process.platform !== 'darwin') return systemNotify({ title, body, sound, webOrigin, state: 'error', key: 'notify-tray:health' })
  return run('/usr/bin/osascript', ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', title, body])
}

/** Withdraw a host notification by session key on Windows or Linux/BSD. */
export async function systemWithdraw(key) {
  if (process.platform === 'darwin') return false
  if (process.platform === 'win32') {
    return runPowerShell([
      `[Windows.UI.Notifications.ToastNotificationManager]::History.Remove(${ps(toastTag(key))}, ${ps(TOAST_GROUP)}, ${ps(WINDOWS_SENDER)})`,
    ])
  }
  try {
    const { linuxWithdraw } = await import('./tray/linux.js')
    return await linuxWithdraw(key)
  } catch {
    return false
  }
}

/**
 * The DSH desktop executable when this host runs inside it. Desktop spawns
 * the host as Electron in Node mode (ELECTRON_RUN_AS_NODE), so the binary is
 * our own `process.execPath`; `DSH_DESKTOP_NODE_EXECUTABLE` is honoured when
 * a launcher sets it explicitly.
 */
function desktopExecutable() {
  const explicit = process.env.DSH_DESKTOP_NODE_EXECUTABLE
  if (explicit) return explicit
  if (desktopHosted()) return process.execPath
  return undefined
}

/**
 * Bring the DSH window to the front.
 *
 * The Linux AppImage registers dsh://open. If no handler is installed,
 * relaunching the desktop executable also activates its single-instance owner.
 * Keep the protocol fixed here; openUrl continues to accept only HTTP(S).
 */
export async function showApp({ webOrigin, platform = process.platform, desktop = desktopHosted() } = {}, launch = run) {
  if (platform === 'darwin') {
    if (await launch('/usr/bin/open', ['-b', 'com.deepseek.dsh'])) return true
  } else if (platform === 'win32' || (platform === 'linux' && desktop)) {
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    if (platform === 'linux' && await launch('xdg-open', ['dsh://open'], { env })) return true
    const exe = desktopExecutable()
    if (exe) return launch(exe, [], { detached: true, env })
    if (platform === 'linux') return false
  }
  const origin = safeOrigin(webOrigin)
  if (origin) return openUrl(origin)
  return false
}

function safeOrigin(webOrigin) {
  try {
    return webOrigin?.()
  } catch {
    return undefined
  }
}

export function openUrl(url) {
  if (!/^https?:\/\//u.test(url)) return Promise.resolve(false)
  if (process.platform === 'darwin') return run('/usr/bin/open', [url])
  if (process.platform === 'win32') return run('rundll32', ['url.dll,FileProtocolHandler', url], { detached: true })
  return run('xdg-open', [url], { detached: true })
}
