# Whale Notify Station

[简体中文](README.md) | **English**

Send system notifications when tasks end or need attention, and show task progress, daily spend, and plan quota in the macOS / Linux status bar.

## Get started

1. In DSH, open **Plugins → Add plugin**, enter `dsh-notify-tray` to install and enable it, then restart DSH.
2. Open **Plugins → Whale Notify Station → Settings**, **Settings → Whale Notify Station**, or the whale in the left sidebar. Turning off **Show in left sidebar** hides only the shortcut. You can restore it from either settings page.
3. Click the **Notifications**, **Status-bar whale**, and **Spend & plan** cards at the top of the page to switch panels, and use the switch in each card's top-right corner to turn modules on or off (**Status-bar whale** is not shown on Windows). The three modules are independent; changes save automatically and apply immediately without a restart.
4. Use the layout buttons in the page's top-right corner to switch between **Show all** (all three modules on one page, each with its switch beside its heading) and **By module** (the default card layout above). The choice is remembered in the current browser.

## Notifications

On macOS, the DSH window shows the notifications with the DSH icon; allow notifications the first time. Closing the desktop window only hides it, so notifications still arrive and clicking one reopens the window. They stop only when DSH quits (⌘Q). With `dsh web`, keep the DSH browser tab open.

Five **Notify on** events are enabled by default: **Done, Failed, Approval, Choice, Input**. Turn on **Sound** if needed.

- Notifications for the session you are currently viewing are muted by default; turn off **Mute focused session** in the **Notifications** panel to always notify.
- **Approval** also covers Computer Use requests to access apps or control your keyboard and mouse. Approve or deny them in DSH. The notification is withdrawn when you respond, cancel, or the request times out (where supported).
- Each session keeps one notification, and attention notices withdraw once resolved (subject to platform support). Tasks completing within a few seconds are grouped.
- Manually stopped tasks do not notify. Subagents do not notify separately.

## Status-bar whale

![Whale states](assets/preview.svg)

| State | Meaning |
|---|---|
| Resting | Idle |
| Bubbles | Tasks running |
| `!` | Waiting for approval, choice, or input |
| `×` | Recent failure, held for 10 minutes by default |

Click the status-bar whale to view running tasks, pending actions, recent results, daily spend, and plan quota; click a task to open its session. If hidden from its menu, click **Show again** in the **Status-bar whale** panel to restore it.

| Platform | Supported features |
|---|---|
| macOS | DSH window notifications, menu-bar whale, plus **Beside icon** (Text / Count / None) and **Show daily spend beside icon** (shown when **Spend & plan** is on) in the **Status-bar whale** panel |
| Linux (UOS / Deepin / Kylin / KDE, etc.) | System notifications and a system-tray whale |
| Windows | System notifications only; no status-bar icon or tray settings |

- GNOME generally requires an AppIndicator extension to display the tray icon.
- On Linux desktops using an abstract D-Bus session socket with Node 20 (libuv below 1.48), the system package `xdg-dbus-proxy` is required.

## Spend & plan

In the **Spend & plan** panel, view **Today's spend**, the active model and API unit prices, and **Remaining quota** for your selected plan.

- **Spend:** DeepSeek prefers account balance changes by default and estimates while billing catches up; other providers estimate from token usage and unit prices. Figures are for reference only; the provider's bill is authoritative.
- **Prices:** Resolved in order from custom prices, DSH's model catalog, built-in prices, and the bundled models.dev snapshot. Custom prices, **Currency**, and **USD rate** are under **Advanced**.
- **Plan & quota:** Selecting a provider and plan under **Current plan** fills preset values; expand **Plan details** to edit individual fields. For automatic quota queries, enter the key name saved in DSH's Models page or an environment variable name in **API key name** (the reference name, not the secret itself), then click **Refresh**.

## Troubleshooting

**No notifications?**
Confirm **Notifications** and the relevant **Notify on** events are enabled, and check OS notification permissions and Do Not Disturb. In a browser, allow site notifications. The focused session is muted by default.

**Told that "Whale Notify Station is not working properly"?**
The plugin checks DSH versions newer than the one it was verified with. The host and window save their results separately. When the DSH version is known and local storage is available, each check runs once per version, whether it passes or fails. Unfinished checks resume on restart. A warning appears once and stays in Settings after dismissal. Click **Check for updates** in the warning to open the plugin details page. If no compatible update is available, check back later.

**Clicking a notification does not open its session?**
Clicking a macOS notification opens its session in the DSH window that showed it. Windows supports click-to-open, subject to OS foreground-window restrictions.

On Linux, clicking a notification in the desktop app uses `dsh://open` to bring the client forward and open the session. With `dsh web`, the plugin reuses a tab that polled within the last six seconds. Otherwise it opens the web page.

**Spend or quota looks wrong?**
Check **Price source**, **Currency**, and **USD rate** under **Advanced** in the **Spend & plan** panel, and whether a manual **Remaining** value under **Plan details** is overriding automatic queries.

**Where are records stored?**
The spend ledger defaults to `~/.dsh/storages/dsh-notify-tray/ledger.json` and retains 31 days (`DSH_HOME` overrides the base directory). Settings are managed by the active DSH profile.

## Install and update

- **Install:** Open **Plugins → Add plugin** in DSH and enter `dsh-notify-tray`. For a specific release, enter `dsh-notify-tray@version`; see [npm](https://www.npmjs.com/package/dsh-notify-tray) for published versions.
- **Online updates:** The **Version** row at the bottom of settings checks automatically on open, or click **Check for updates**. When a compatible stable release is available, click **Update** to save settings and open the plugin detail page in DSH; expand **Versions** there, select the target release, and restart DSH when prompted. Non-npm installs (local directory, Git) do not support online updates.
- **Local development:**

```sh
dsh plugin --profile desktop add /absolute/path/to/dsh-notify-tray
```

Web users should replace `desktop` with `web` and restart the corresponding DSH instance. Report issues on [GitHub Issues](https://github.com/ROYLeXJ/dsh-notify-tray/issues) with DSH and plugin versions, OS, and reproduction steps.
