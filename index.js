/**
 * Model-facing `config_autostart` tool: boot-time tray autostart for the DSH
 * desktop app on Windows.
 *
 * The desktop shell always shows its main window at launch and has no
 * hidden-start switch, so "start in the tray" is implemented the way the tray
 * icon itself works: start the app, wait for its main window, then close that
 * window - the app's own close handler hides it to the tray and the process
 * keeps running.
 *
 * Everything outside the process - the logon entry, the launcher script, the
 * one-time background notice marker - is owned here and reachable through the
 * tool, so the plugin performs no registry write until the tool enables it.
 *
 * The same state is exposed over three same-origin routes so the settings row
 * shipped in `client/client.js` can render one "开机自动启动" switch:
 *   GET  /dsh-config-autostart/status           read the current state
 *   POST /dsh-config-autostart/enable           write the logon entry
 *   POST /dsh-config-autostart/disable          remove the logon entry
 *
 * @module dsh-config-autostart
 */

import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Plugin name registered with the Loader. */
export const name = 'config-autostart'
/** Host services this plugin consumes; the plugin stays inert without them. */
export const inject = ['tools', 'webServer']

/** Run-key location: per-user logon, no administrator rights needed. */
const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
/** Run-key value name owned by this plugin. */
const RUN_VALUE = 'DSHConfigAutostart'
/** Launcher files live outside the profile so a profile reset cannot orphan the entry. */
const HELPER_DIR = join(homedir(), '.dsh-config-autostart')
const HELPER_PS1 = join(HELPER_DIR, 'boot-hide.ps1')
const HELPER_VBS = join(HELPER_DIR, 'boot-hide.vbs')
/** Shared DSH log directory, matching the other plugins in this profile. */
const LOG_FILE = join(homedir(), '.dsh', 'log', 'dsh-config-autostart.log')
/** Where the logon shim sends the boot run's stdout/stderr (a path that always exists). */
const BOOT_OUTPUT = join(process.env.TEMP ?? join(homedir(), 'AppData', 'Local', 'Temp'), 'dsh-config-autostart.boot.log')

/**
 * Names this plugin owned before it was renamed from `dsh-tray-autostart`.
 * They are swept on enable so one machine never ends up with two logon entries.
 */
const LEGACY_RUN_VALUE = 'DSHTrayAutostart'
const LEGACY_HELPER_DIR = join(homedir(), '.dsh-tray-autostart')
const LEGACY_LOG_FILE = join(homedir(), '.dsh', 'log', 'dsh-tray-autostart.log')
const LEGACY_BOOT_OUTPUT = join(process.env.TEMP ?? join(homedir(), 'AppData', 'Local', 'Temp'), 'dsh-tray-autostart.boot.log')
/** Electron userData of the desktop shell, where its one-time notice marker lives. */
const DESKTOP_DATA_DIR = join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), '@deepseek-ai', 'dsh-desktop')
const BACKGROUND_MARKER = join(DESKTOP_DATA_DIR, 'background-close-confirmed')

const SYSTEM_ROOT = process.env.SystemRoot ?? 'C:\\Windows'
const REG_EXE = join(SYSTEM_ROOT, 'System32', 'reg.exe')
const WSCRIPT_EXE = join(SYSTEM_ROOT, 'System32', 'wscript.exe')
const POWERSHELL_EXE = join(SYSTEM_ROOT, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')

const moduleDir = dirname(fileURLToPath(import.meta.url))
const bundledHelper = join(moduleDir, 'assets', 'boot-hide.ps1')

const DESCRIPTION = [
	'开机自启（只留托盘）：让 DeepSeek Harness 在 Windows 登录后自动启动，并把主窗口收进系统托盘，只保留托盘图标。',
	'action=status 查看当前状态（登录项、启动脚本、一次性提示标记）；',
	'action=enable 写入登录项与启动脚本，之后每次登录都会静默启动到托盘；',
	'action=disable 只删登录项，保存的启动脚本保留，便于随时恢复；',
	'action=probe 只探测不动作：报告当前有没有 DSH 在跑、哪个窗口会被关闭；',
	'action=hide_now 立即把当前正在显示的主窗口收进托盘（等同点窗口右上角的关闭按钮）。',
	'原理：桌面端没有“隐藏启动”开关，唯一路径是先启动再关闭主窗口——应用自己的关闭处理会把窗口隐藏并保留托盘图标。欢迎/登录窗口采用“关闭即退出”，所以绝不会被当成主窗口关闭。'
].join('')

const PARAMETERS_SCHEMA = {
	type: 'object',
	properties: {
		action: {
			type: 'string',
			enum: ['status', 'enable', 'disable', 'probe', 'hide_now'],
			description: 'status=查看状态；enable=开启开机自启到托盘；disable=关闭开机自启；probe=只探测当前窗口与进程；hide_now=立即把当前主窗口收进托盘'
		}
	},
	required: ['action'],
	additionalProperties: false
}

const STATUS_SCHEMA = {
	type: 'object',
	properties: {
		exePath: { type: 'string' },
		launcherInstalled: { type: 'boolean' },
		logonEntry: { type: 'string' },
		logonEntryPointsAtLauncher: { type: 'boolean' },
		backgroundMarkerPresent: { type: 'boolean' },
		helperDir: { type: 'string' }
	},
	required: ['exePath', 'launcherInstalled', 'logonEntryPointsAtLauncher'],
	additionalProperties: true
}

const OUTPUT_SCHEMA = {
	type: 'object',
	properties: {
		ok: { type: 'boolean' },
		action: { type: 'string' },
		message: { type: 'string' },
		state: STATUS_SCHEMA,
		probe: { type: 'object', additionalProperties: true },
		hide: { type: 'object', additionalProperties: true },
		code: { type: 'string' }
	},
	required: ['ok', 'action', 'message'],
	additionalProperties: true
}

/* ------------------------------------------------------------------ */
/* Host helpers                                                       */
/* ------------------------------------------------------------------ */

/** Append one diagnostic line; logging never fails the tool call. */
function log(entry) {
	try {
		mkdirSync(dirname(LOG_FILE), { recursive: true })
		appendFileSync(LOG_FILE, `${new Date().toISOString()} ${JSON.stringify(entry)}\n`)
	} catch {
		// A log write must never take the operation down.
	}
}

/** Run one child process and collect its output with a hard timeout. */
function run(file, args, timeoutMs) {
	return new Promise((resolve) => {
		let child
		try {
			child = spawn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
		} catch (error) {
			resolve({ ok: false, code: -1, stdout: '', stderr: String(error?.message ?? error) })
			return
		}
		let stdout = ''
		let stderr = ''
		let settled = false
		const finish = (value) => {
			if (settled) return
			settled = true
			resolve(value)
		}
		const timer = setTimeout(() => {
			try { child.kill() } catch { /* already gone */ }
			finish({ ok: false, code: -1, stdout, stderr: `${stderr}\ntimeout after ${timeoutMs}ms` })
		}, timeoutMs)
		child.stdout.setEncoding('utf8')
		child.stdout.on('data', (chunk) => { stdout += chunk })
		child.stderr.setEncoding('utf8')
		child.stderr.on('data', (chunk) => { stderr += chunk })
		child.on('error', (error) => {
			clearTimeout(timer)
			finish({ ok: false, code: -1, stdout, stderr: String(error?.message ?? error) })
		})
		child.on('close', (code) => {
			clearTimeout(timer)
			finish({ ok: code === 0, code, stdout, stderr })
		})
	})
}

/** The desktop executable this host runs inside, or the default install path. */
function resolveExePath() {
	const candidates = [
		process.execPath,
		join(process.env.LOCALAPPDATA ?? '', 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe')
	]
	for (const candidate of candidates) {
		if (typeof candidate !== 'string' || candidate === '') continue
		if (/DeepSeek Harness\.exe$/iu.test(candidate) && existsSync(candidate)) return candidate
	}
	return candidates[1]
}

/** Read one logon entry value, or '' when absent. */
async function readLogonEntry(valueName = RUN_VALUE) {
	const result = await run(REG_EXE, ['query', RUN_KEY, '/v', valueName], 10000)
	if (!result.ok) return ''
	for (const line of result.stdout.split(/\r?\n/u)) {
		const trimmed = line.trim()
		if (!trimmed.startsWith(valueName)) continue
		const match = /REG_SZ\s+(.+)$/u.exec(trimmed)
		if (match !== null) return match[1].trim()
	}
	return ''
}

/** Compose the exact command the logon entry runs. */
function launcherCommand() {
	return `${basename(WSCRIPT_EXE)} //nologo "${HELPER_VBS}"`
}

/** The VBS shim starts PowerShell with window style 0 so nothing flashes at logon. */
function vbsSource() {
	// cmd /c redirects the child's output to a file that always exists, so the boot
	// run leaves a diagnostic trail even though nobody can see its console.
	// -LogPath is passed explicitly so the diagnostics file never depends on the
	// script's default falling behind a rename.
	const inner = `cmd.exe /c powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${HELPER_PS1}" -TimeoutSeconds 240 -LogPath "${LOG_FILE}" > "${BOOT_OUTPUT}" 2>&1`
	return [
		'Option Explicit',
		'Dim shell, command',
		// Object assignment in VBScript needs Set; without it the whole script dies
		// on this line and nothing starts, silently.
		'Set shell = CreateObject("WScript.Shell")',
		`command = "${inner.replaceAll('"', '""')}"`,
		'shell.Run command, 0, False',
		''
	].join('\r\n')
}

/** Copy the bundled helper out and (re)write the shim. */
function installHelperFiles() {
	mkdirSync(HELPER_DIR, { recursive: true })
	const source = readFileSync(bundledHelper, 'utf8')
	writeFileSync(HELPER_PS1, source, 'utf8')
	writeFileSync(HELPER_VBS, vbsSource(), 'utf8')
}

/**
 * Create the desktop shell's one-time "window is closed to the tray" marker, so
 * the first logon hide does not wait for someone to confirm a dialog. The
 * enabling user is the one consenting here; the wording is disclosed on enable.
 */
function ensureBackgroundMarker() {
	mkdirSync(DESKTOP_DATA_DIR, { recursive: true })
	if (!existsSync(BACKGROUND_MARKER)) writeFileSync(BACKGROUND_MARKER, '')
}

/** Current on-disk and registry state, without changing anything. */
async function readState() {
	const exePath = resolveExePath()
	const logonEntry = await readLogonEntry()
	const legacyEntry = await readLogonEntry(LEGACY_RUN_VALUE)
	return {
		exePath,
		enabled: logonEntry !== '' && logonEntry.toLowerCase().includes('boot-hide.vbs'),
		launcherInstalled: existsSync(HELPER_PS1) && existsSync(HELPER_VBS),
		logonEntry,
		logonEntryPointsAtLauncher: logonEntry !== '' && logonEntry.toLowerCase().includes('boot-hide.vbs'),
		backgroundMarkerPresent: existsSync(BACKGROUND_MARKER),
		legacyLogonEntry: legacyEntry,
		legacyHelperDir: LEGACY_HELPER_DIR,
		legacyHelperDirPresent: existsSync(LEGACY_HELPER_DIR),
		helperDir: HELPER_DIR,
		helperScript: HELPER_PS1,
		helperShim: HELPER_VBS,
		logFile: LOG_FILE,
		bootOutputFile: BOOT_OUTPUT
	}
}

/** Best-effort removal of everything the pre-rename plugin left behind. */
async function sweepLegacy() {
	const removals = []
	if (await readLogonEntry(LEGACY_RUN_VALUE) !== '') {
		const result = await run(REG_EXE, ['delete', RUN_KEY, '/v', LEGACY_RUN_VALUE, '/f'], 15000)
		removals.push({ what: 'legacy-logon-entry', ok: result.ok })
	}
	for (const path of [LEGACY_HELPER_DIR]) {
		if (!existsSync(path)) continue
		try {
			rmSync(path, { recursive: true, force: true })
			removals.push({ what: `dir:${basename(path)}`, ok: true })
		} catch (error) {
			removals.push({ what: `dir:${basename(path)}`, ok: false, error: String(error?.message ?? error) })
		}
	}
	for (const path of [LEGACY_LOG_FILE, LEGACY_BOOT_OUTPUT]) {
		if (!existsSync(path)) continue
		try {
			rmSync(path, { force: true })
			removals.push({ what: `file:${basename(path)}`, ok: true })
		} catch (error) {
			removals.push({ what: `file:${basename(path)}`, ok: false, error: String(error?.message ?? error) })
		}
	}
	if (removals.length > 0) log({ kind: 'sweep-legacy', removals })
	return removals
}

/**
 * User-facing wording for the helper's machine codes. The helper itself stays
 * pure ASCII so Windows PowerShell 5.1 can always parse it.
 */
const CODE_TEXT = {
	'exe-missing': '找不到 DSH 可执行文件。',
	'not-running': 'DSH 当前未运行；登录时会先启动、再关闭主窗口。',
	'no-main-window': 'DSH 在运行，但没有可见主窗口（应该已经在托盘里）。',
	'would-close': '会在启动后关闭主窗口，只留托盘图标。',
	'already-hidden': '主窗口本来就没有显示，托盘图标仍在。',
	'hidden': '已把主窗口收进托盘，进程与托盘图标都还在。',
	'close-failed': '关闭主窗口失败，请在托盘图标上手动关一次。',
	'already-running': 'DSH 已在运行，本次不重复启动、也不隐藏已打开的窗口。',
	'process-exited': 'DSH 启动后立刻退出了（可能还没登录，或已有实例在跑）。',
	'window-timeout': '等待主窗口超时；应用仍在运行，窗口没有被隐藏。',
	'start-failed': '启动 DSH 失败。',
	'launcher-missing': '启动脚本还没生成，先执行 enable。',
	'helper-no-output': '启动脚本没有返回结果。'
}

/** Translate one helper code into the sentence shown to the user. */
function describe(code, fallback) {
	const known = CODE_TEXT[code]
	if (known !== undefined) return known
	return fallback !== undefined && fallback !== '' ? fallback : code
}

/** Parse the single JSON line the helper prints. */
function parseHelperResult(result) {
	const lines = result.stdout.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line !== '')
	for (let index = lines.length - 1; index >= 0; index--) {
		if (!lines[index].startsWith('{')) continue
		try { return JSON.parse(lines[index]) } catch { /* keep looking upward */ }
	}
	return undefined
}

/* ------------------------------------------------------------------ */
/* Operations                                                         */
/* ------------------------------------------------------------------ */

async function enable() {
	const state = await readState()
	if (!existsSync(state.exePath)) {
		return { ok: false, action: 'enable', code: 'exe-missing', message: `找不到 DSH 可执行文件：${state.exePath}`, state }
	}
	installHelperFiles()
	ensureBackgroundMarker()
	const command = launcherCommand()
	const written = await run(REG_EXE, ['add', RUN_KEY, '/v', RUN_VALUE, '/t', 'REG_SZ', '/d', command, '/f'], 15000)
	if (!written.ok) {
		return {
			ok: false,
			action: 'enable',
			code: 'registry-write-failed',
			message: `写入登录项失败：${written.stderr.trim() || `reg.exe 退出码 ${written.code}`}`,
			state: await readState()
		}
	}
	const after = await readState()
	if (!after.logonEntryPointsAtLauncher) {
		return { ok: false, action: 'enable', code: 'registry-verify-failed', message: '登录项写入后回读不一致。', state: after }
	}
	const swept = await sweepLegacy()
	log({ kind: 'enable', command, exe: state.exePath, swept })
	return {
		ok: true,
		action: 'enable',
		message: `已开启开机自启：登录后会自动启动并只留托盘图标。登录项命令 = ${command}`,
		swept,
		state: await readState()
	}
}

async function disable() {
	const before = await readState()
	const removed = await run(REG_EXE, ['delete', RUN_KEY, '/v', RUN_VALUE, '/f'], 15000)
	// A renamed machine may still carry the old value; dropping both makes the
	// switch's "unchecked" state true for the registry as well.
	if (await readLogonEntry(LEGACY_RUN_VALUE) !== '') {
		await run(REG_EXE, ['delete', RUN_KEY, '/v', LEGACY_RUN_VALUE, '/f'], 15000)
	}
	const after = await readState()
	if (after.logonEntry !== '') {
		return {
			ok: false,
			action: 'disable',
			code: 'registry-delete-failed',
			message: `删除登录项失败：${removed.stderr.trim() || '回读仍有该项'}`,
			state: after
		}
	}
	log({ kind: 'disable', hadEntry: before.logonEntry !== '', removed: removed.ok })
	return {
		ok: true,
		action: 'disable',
		message: '已关闭开机自启。启动脚本仍保存在本机，重新开启不需要重新生成。',
		state: after
	}
}

async function probe() {
	const state = await readState()
	if (!existsSync(HELPER_PS1)) {
		return { ok: false, action: 'probe', code: 'launcher-missing', message: '启动脚本还没生成，先执行 enable 或由插件写入。', state }
	}
	const result = await run(POWERSHELL_EXE, [
		'-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden',
		'-File', HELPER_PS1, '-ExePath', state.exePath, '-Probe', '-LogPath', LOG_FILE
	], 60000)
	const parsed = parseHelperResult(result)
	if (parsed === undefined) {
		return {
			ok: false,
			action: 'probe',
			code: 'helper-no-output',
			message: `探测脚本没有返回结果：${result.stderr.trim().slice(0, 400) || `退出码 ${result.code}`}`,
			state
		}
	}
	log({ kind: 'probe', result: parsed })
	const code = String(parsed.code ?? '')
	const candidates = Array.isArray(parsed.candidates) ? parsed.candidates.length : 0
	const message = code === 'would-close'
		? `会在启动后关闭 ${candidates} 个主窗口，只留托盘图标。`
		: describe(code, String(parsed.message ?? ''))
	return {
		ok: parsed.ok === true,
		action: 'probe',
		code,
		message,
		probe: parsed,
		state
	}
}

async function hideNow() {
	const state = await readState()
	if (!existsSync(HELPER_PS1)) {
		return { ok: false, action: 'hide_now', code: 'launcher-missing', message: '启动脚本还没生成，先执行 enable。', state }
	}
	const result = await run(POWERSHELL_EXE, [
		'-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden',
		'-File', HELPER_PS1, '-ExePath', state.exePath, '-HideExisting', '-LogPath', LOG_FILE
	], 60000)
	const parsed = parseHelperResult(result)
	if (parsed === undefined) {
		return {
			ok: false,
			action: 'hide_now',
			code: 'helper-no-output',
			message: `隐藏脚本没有返回结果：${result.stderr.trim().slice(0, 400) || `退出码 ${result.code}`}`,
			state
		}
	}
	log({ kind: 'hide-now', result: parsed })
	const code = String(parsed.code ?? '')
	return {
		ok: parsed.ok === true,
		action: 'hide_now',
		code,
		message: describe(code, String(parsed.message ?? '')),
		hide: parsed,
		state
	}
}

async function status() {
	const state = await readState()
	const parts = [
		state.logonEntryPointsAtLauncher ? '开机自启已开启' : '开机自启未开启',
		state.launcherInstalled ? '启动脚本已就绪' : '启动脚本未生成',
		state.backgroundMarkerPresent ? '一次性提示已免打扰' : '首次隐藏会弹一次确认框'
	]
	return {
		ok: true,
		action: 'status',
		message: `${parts.join('；')}。`,
		state
	}
}

/* ------------------------------------------------------------------ */
/* Settings-row routes                                                */
/* ------------------------------------------------------------------ */

/** Send one JSON response with no caching. */
function sendJson(response, statusCode, payload) {
	const body = JSON.stringify(payload)
	response.writeHead(statusCode, {
		'content-type': 'application/json; charset=utf-8',
		'cache-control': 'no-store'
	})
	response.end(body)
}

/**
 * Only a same-origin POST may change the logon entry. Requests without an
 * Origin/Referer (curl, our own tool) are allowed; a browser page on another
 * host is not, which is what keeps a random website from ticking the box.
 */
function isTrustedPost(request) {
	if (request.method !== 'POST') return false
	const raw = request.headers.origin ?? request.headers.referer ?? ''
	if (raw === '') return true
	try {
		const { hostname } = new URL(raw)
		return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1'
	} catch {
		return false
	}
}

/** Drain the request body so the connection can be reused. */
function drain(request) {
	return new Promise((resolve) => {
		request.on('data', () => { /* the routes take no payload */ })
		request.on('end', () => resolve())
		request.on('error', () => resolve())
	})
}

/** Register the three routes the settings row talks to. */
function registerRoutes(ctx) {
	ctx.effect(() => ctx.webServer.register({
		kind: 'exact',
		path: '/dsh-config-autostart/status',
		handler: async (_request, response) => {
			try {
				const state = await readState()
				sendJson(response, 200, { ok: true, enabled: state.enabled, state })
			} catch (error) {
				sendJson(response, 500, { ok: false, error: String(error?.message ?? error) })
			}
		}
	}), 'config-autostart: status route')

	ctx.effect(() => ctx.webServer.register({
		kind: 'exact',
		path: '/dsh-config-autostart/enable',
		handler: async (request, response) => {
			if (!isTrustedPost(request)) {
				sendJson(response, 403, { ok: false, error: 'enable requires a same-origin POST' })
				return
			}
			await drain(request)
			try {
				const result = await enable()
				sendJson(response, result.ok ? 200 : 500, result)
			} catch (error) {
				sendJson(response, 500, { ok: false, error: String(error?.message ?? error) })
			}
		}
	}), 'config-autostart: enable route')

	ctx.effect(() => ctx.webServer.register({
		kind: 'exact',
		path: '/dsh-config-autostart/disable',
		handler: async (request, response) => {
			if (!isTrustedPost(request)) {
				sendJson(response, 403, { ok: false, error: 'disable requires a same-origin POST' })
				return
			}
			await drain(request)
			try {
				const result = await disable()
				sendJson(response, result.ok ? 200 : 500, result)
			} catch (error) {
				sendJson(response, 500, { ok: false, error: String(error?.message ?? error) })
			}
		}
	}), 'config-autostart: disable route')
}

/* ------------------------------------------------------------------ */
/* Tool registration                                                  */
/* ------------------------------------------------------------------ */

/** Deterministic model content: canonical JSON of the returned value. */
function renderValue(_args, value) {
	return [{ type: 'text', text: JSON.stringify(value) }]
}

/** Pure generic pending card. */
function presentCall(callArgs) {
	const action = callArgs?.action
	const title = action === 'enable' ? '开启开机自启到托盘'
		: action === 'disable' ? '关闭开机自启'
			: action === 'probe' ? '探测托盘启动条件'
				: action === 'hide_now' ? '把主窗口收进托盘'
					: '查看开机自启状态'
	return {
		card: 'generic',
		title,
		kind: action === 'status' || action === 'probe' ? 'read' : 'other'
	}
}

/** Register the config_autostart tool. */
function registerTool(ctx) {
	ctx.tools.register({
		name: 'config_autostart',
		description: DESCRIPTION,
		parameters: PARAMETERS_SCHEMA,
		output: {
			schema: OUTPUT_SCHEMA,
			render: renderValue
		},
		async execute(args) {
			const action = args?.action
			try {
				if (action === 'status') return await status()
				if (action === 'enable') return await enable()
				if (action === 'disable') return await disable()
				if (action === 'probe') return await probe()
				if (action === 'hide_now') return await hideNow()
				return { ok: false, action: String(action ?? ''), code: 'invalid_input', message: 'action 必须是 status/enable/disable/probe/hide_now 之一。' }
			} catch (error) {
				log({ kind: 'error', action: String(action ?? ''), error: String(error?.message ?? error) })
				return { ok: false, action: String(action ?? ''), code: 'internal_error', message: `操作失败：${String(error?.message ?? error)}` }
			}
		},
		presentCall
	})
}

/** Plugin entry: register the tool and the settings-row routes. */
export function apply(ctx) {
	registerTool(ctx)
	registerRoutes(ctx)
}
