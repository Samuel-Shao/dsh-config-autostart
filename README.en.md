# dsh-config-autostart

Start DeepSeek Harness when you sign in to Windows and leave only the system tray icon — the main window never stays on screen.

[中文](README.md) | English

## What it does

1. Writes one per-user logon entry under `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` (no administrator rights needed).
2. The entry runs `%USERPROFILE%\.dsh-config-autostart\boot-hide.vbs`, which starts PowerShell with window style 0, so no console ever flashes.
3. `boot-hide.ps1` starts the desktop executable and polls for its main window; as soon as the main window appears it sends `WM_CLOSE`.
4. The app's own close handling hides the window to the tray and keeps the process running — exactly what clicking the window's close button does.

The `config_autostart` tool exposes `status` / `enable` / `disable` / `probe` / `hide_now`.

## The Settings switch

**Settings → General** has a **Start on sign-in** row (client bundle registered in the `settings.general.item` slot, order 90):

- ticked → `POST /dsh-config-autostart/enable` writes the logon entry and the launcher files;
- cleared → `POST /dsh-config-autostart/disable` removes the logon entry;
- `GET /dsh-config-autostart/status` returns `{ ok, enabled, state }` and the row shows "On" / "Off", reporting a failure inline with a retry.

The three routes only accept same-origin requests: a POST carrying an `Origin`/`Referer` whose host is not `127.0.0.1` / `localhost` / `::1` is answered with 403, so a web page cannot tick the box for you.

## Name map

| Location | Name |
| --- | --- |
| Plugin id / client id | `config-autostart` / `dsh-config-autostart` |
| Chat tool | `config_autostart` |
| Logon entry value | `DSHConfigAutostart` |
| Runtime directory | `%USERPROFILE%\.dsh-config-autostart\` |
| Run log | `%USERPROFILE%\.dsh\log\dsh-config-autostart.log` |
| Logon-time launcher output | `%TEMP%\dsh-config-autostart.boot.log` |

`enable` also sweeps the names this plugin used before its rename (`DSHTrayAutostart`, `~\.dsh-tray-autostart`, the old log and launcher output), so a machine never ends up with two logon entries.

## Why not "hidden start"

The desktop shell always creates and shows its main window at launch — there is no login-item API and no `--hidden` switch. "Start in the tray" therefore has to be done by closing the main window right after it appears; the window is visible for roughly 0.1–2 s.

## Trade-offs

- **The welcome window is never closed.** A not-signed-in welcome window quits the app when closed, so the launcher matches the main window structurally (resizable + maximizable) and never the welcome window.
- **Already running means hands off.** If DSH is already running at logon the launcher exits immediately: it does not start a second copy and does not hide a window you opened yourself.
- **One-time notice.** The first close-to-tray shows a one-time explanation and writes a marker file. `enable` writes that marker (`%APPDATA%\@deepseek-ai\dsh-desktop\background-close-confirmed`) so the logon run does not wait for someone to click it.
- **Reversible.** `disable` only deletes the logon entry and keeps the scripts under `%USERPROFILE%\.dsh-config-autostart\`. Uninstalling the plugin does not remove the entry: call `disable` first.

## Files

| Path | Purpose |
| --- | --- |
| `index.js` | Host plugin: the `config_autostart` tool, logon-entry I/O, launcher deployment, HTTP routes |
| `client/client.js` | Settings switch in the `settings.general.item` slot |
| `assets/boot-hide.ps1` | Launcher script (start, `-Probe`, `-HideExisting` modes) |
| `%USERPROFILE%\.dsh-config-autostart\boot-hide.ps1` | Runtime copy |
| `%USERPROFILE%\.dsh-config-autostart\boot-hide.vbs` | Windowless `wscript` shell |
| `%USERPROFILE%\.dsh\log\dsh-config-autostart.log` | Run log (JSON lines) |

## Limits

- Windows only (`os: win32`), and it starts at sign-in rather than at boot — a tray app needs a user session.
- The main window is briefly visible. If the desktop shell ever grows a hidden-start switch, that switch should replace this approach.
- It needs write access to `HKCU` (the normal case) and no administrator rights.
