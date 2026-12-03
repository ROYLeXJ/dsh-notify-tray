import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const WINDOWS_SENDER = 'DSH.NotifyTray.Whale'
const WEEK = 7 * 24 * 3600_000
const quote = text => "'" + text.replace(/'/g, "''") + "'"
export const activationRoot = () => join(process.env.LOCALAPPDATA, 'dsh-notify-tray', 'notifications')
const scope = dir => createHash('sha256').update(resolve(dir).toLowerCase()).digest('hex').slice(0, 32)
let registration

// The registry references stable per-user assets, independent of the package version.
// Hash the executable name so an update can install while a previous activation is running.
export async function registerWindowsSender(run, powershell) {
  if (!registration) registration = install(run, powershell).catch(error => { registration = undefined; throw error })
  return registration
}

async function install(run, powershell) {
  const root = activationRoot()
  mkdirSync(root, { recursive: true })
  const source = fileURLToPath(new URL('./ToastActivator.cs', import.meta.url))
  const icon = readFileSync(new URL('../assets/notify-icon.png', import.meta.url))
  const digest = data => createHash('sha256').update(data).digest('hex').slice(0, 16)
  const exe = join(root, 'activate-' + digest(readFileSync(source)) + '.exe')
  const iconPath = join(root, 'whale-' + digest(icon) + '.png')
  try { writeFileSync(iconPath, icon, { flag: 'wx' }) } catch (e) { if (e.code !== 'EEXIST') throw e }
  const compiler = join(process.env.SystemRoot, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe')
  try { statSync(exe) } catch (e) {
    if (e.code !== 'ENOENT') throw e
    const temp = join(root, randomUUID() + '.exe')
    if (!await run(compiler, ['/nologo', '/target:winexe', '/optimize+', '/out:' + temp, source])) throw Error('Cannot build notification activator')
    try { renameSync(temp, exe) } catch (error) {
      try { statSync(exe) } catch { throw error }
      unlinkSync(temp)
    }
  }
  const script = [
    "$ErrorActionPreference='Stop'",
    "$classes=[Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Software\\Classes')",
    "$sender=$classes.CreateSubKey('AppUserModelId\\" + WINDOWS_SENDER + "')",
    "$sender.SetValue('DisplayName'," + quote('小鲸鱼通知站') + ")",
    "$sender.SetValue('IconUri'," + quote(iconPath) + ",[Microsoft.Win32.RegistryValueKind]::ExpandString)",

    "$scheme=$classes.CreateSubKey('dsh-notify-tray')",
    "$scheme.SetValue('','URL:Whale Notify Station')",
    "$scheme.SetValue('URL Protocol','')",
    "$command=$scheme.CreateSubKey('shell\\open\\command')",
    "$command.SetValue(''," + quote('"' + exe + '" "%1"') + ")",
    '$command.Close();$scheme.Close();$sender.Close();$classes.Close()',
  ].join(';')
  const ok = await run(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')])
  if (!ok) throw Error('Cannot register Whale Notify Station with Windows')
}

export function issueWindowsClick(dir, id, target, root = activationRoot()) {
  if (!target || !id) return undefined
  const profile = scope(dir)
  const folder = join(root, profile)
  mkdirSync(folder, { recursive: true })
  const nonce = randomUUID().replaceAll('-', '')
  const path = join(folder, nonce + '.pending')
  const launchTarget = target === 'dsh://open' ? target : new URL(target).href
  if (launchTarget !== 'dsh://open' && !/^https?:\/\//.test(launchTarget)) return undefined
  writeFileSync(path, launchTarget + '\n' + JSON.stringify(id), { flag: 'wx' })
  return profile + '/' + nonce
}

// Only .clicked files were activated by the Windows shell. Pending notices
// must never be opened on focus, ordinary polling, or application startup.
export function readWindowsClicks(dir, { root = activationRoot(), prune = false } = {}) {
  const folder = join(root, scope(dir))
  let files
  try { files = readdirSync(folder) } catch (e) { if (e.code === 'ENOENT') return []; throw e }
  const clicks = []
  for (const name of files) {
    if (!/^[0-9a-f]{32}\.(pending|clicked)$/.test(name)) continue
    const path = join(folder, name)
    try {
      if (prune) {
        if (Date.now() - statSync(path).mtimeMs > WEEK) unlinkSync(path)
      } else if (name.endsWith('.clicked')) {
        const contents = readFileSync(path, 'utf8')
        const id = JSON.parse(contents.slice(contents.indexOf('\n') + 1))
        unlinkSync(path)
        if (typeof id === 'string') clicks.push(id)
      }
    } catch (e) { if (e.code !== 'ENOENT') throw e }
  }
  return clicks
}
