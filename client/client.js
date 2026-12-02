window.__ModuleLoader__.load({
	id: 'dsh-config-autostart',
	factory: (require) => {
		var module = { exports: {} }
		var exports = module.exports
		Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

		const react = require('react')
		const NS = 'dsh-config-autostart'
		const ROUTE = '/dsh-config-autostart'

		/** Optional primitives: they are build-time shared, never a dependency. */
		let primitives = {}
		try {
			primitives = require('@deepseek-ai/dsh-client-ui-primitives') ?? {}
		} catch {
			primitives = {}
		}
		const Tooltip = primitives.Tooltip

		const inject = ['slots', 'locale']

		const DICT = {
			zh: {
				title: '开机自动启动',
				hint: '登录 Windows 后自动启动 DSH，只显示系统托盘图标，不弹出主窗口。关闭窗口仍然是收进托盘，任务不会中断。',
				hintOn: '已开启：当前用户登录项写入 HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run，无需管理员权限。',
				hintOff: '未开启：登录项不存在，登录 Windows 后需要手动打开 DSH。',
				loading: '读取中…',
				on: '已开启',
				off: '未开启',
				failed: '操作失败',
				retry: '重试'
			},
			en: {
				title: 'Start on sign-in',
				hint: 'Starts DSH when you sign in to Windows and leaves only the tray icon, without opening the main window. Closing the window still hides it to the tray and keeps tasks running.',
				hintOn: 'On: the per-user Run entry (HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run) is written. No administrator rights needed.',
				hintOff: 'Off: no Run entry; DSH has to be started by hand after signing in.',
				loading: 'Loading…',
				on: 'On',
				off: 'Off',
				failed: 'Failed',
				retry: 'Retry'
			}
		}

		const CSS = [
			'.dca-row{display:flex;flex-direction:column;gap:6px;padding:2px 0}',
			'.dca-head{display:flex;align-items:center;gap:10px}',
			'.dca-label{display:flex;align-items:center;gap:8px;font-size:14px;font-weight:500;cursor:pointer;user-select:none}',
			'.dca-label input{width:15px;height:15px;margin:0;accent-color:var(--dsw-alias-brand-primary,#4d6bfe);cursor:pointer}',
			'.dca-label input:disabled{cursor:progress}',
			'.dca-switch{display:inline-flex;align-items:center}',
			'.dca-state{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#8a8f98)}',
			'.dca-hint{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,#9aa0a6);max-width:560px}',
			'.dca-error{font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary,#d92d20)}',
			'.dca-retry{margin-left:8px;background:none;border:0;padding:0;font-size:12px;color:var(--dsw-alias-brand-primary,#4d6bfe);cursor:pointer;text-decoration:underline}'
		].join('\n')

		let stylesInstalled = false
		function installStyles() {
			if (stylesInstalled) return
			stylesInstalled = true
			const style = document.createElement('style')
			style.dataset.plugin = NS
			style.textContent = CSS
			document.head.append(style)
		}

		/** Same-origin JSON call; the host serves these routes itself. */
		async function call(path, method) {
			const response = await fetch(ROUTE + path, {
				method: method ?? 'GET',
				cache: 'no-store',
				headers: method === 'POST' ? { 'content-type': 'application/json' } : undefined,
				body: method === 'POST' ? '{}' : undefined
			})
			let payload
			try {
				payload = await response.json()
			} catch {
				throw new Error(`HTTP ${response.status}`)
			}
			if (!response.ok || payload?.ok === false) {
				throw new Error(payload?.message ?? payload?.error ?? `HTTP ${response.status}`)
			}
			return payload
		}

		function AutostartRow(props) {
			const t = props?.t ?? ((key) => DICT.zh[key] ?? key)
			const [checked, setChecked] = react.useState(false)
			const [phase, setPhase] = react.useState('loading')
			const [error, setError] = react.useState('')

			const load = react.useCallback(async () => {
				setPhase('loading')
				setError('')
				try {
					const payload = await call('/status')
					setChecked(Boolean(payload.enabled ?? payload.state?.enabled))
					setPhase('idle')
				} catch (failure) {
					setError(String(failure?.message ?? failure))
					setPhase('error')
				}
			}, [])

			react.useEffect(() => {
				void load()
			}, [load])

			const toggle = react.useCallback(async (event) => {
				const next = event.target.checked
				setChecked(next)
				setPhase('busy')
				setError('')
				try {
					const payload = await call(next ? '/enable' : '/disable', 'POST')
					setChecked(Boolean(payload.enabled ?? payload.state?.enabled ?? next))
					setPhase('idle')
				} catch (failure) {
					setChecked(!next)
					setError(String(failure?.message ?? failure))
					setPhase('error')
				}
			}, [])

			const statusText = phase === 'loading' ? t('loading') : checked ? t('on') : t('off')
			const stateLine = react.createElement('span', { className: 'dca-state' }, statusText)
			const checkbox = react.createElement('input', {
				type: 'checkbox',
				checked,
				disabled: phase === 'loading' || phase === 'busy' || phase === 'error',
				onChange: toggle,
				'aria-label': t('title')
			})
			const switchCell = react.createElement('span', { className: 'dca-switch' }, checkbox)
			// The switch carries the platform tooltip: the section only stacks rows,
			// so the row draws its own title and the details live on hover.
			const switchNode = Tooltip === undefined
				? switchCell
				: react.createElement(Tooltip, { label: `${t('hint')}\n${checked ? t('hintOn') : t('hintOff')}`, side: 'bottom' }, switchCell)
			const label = react.createElement('label', { className: 'dca-label' }, switchNode, react.createElement('span', null, t('title')))
			const head = react.createElement('div', { className: 'dca-head' }, label, stateLine)
			const hint = react.createElement('div', { className: 'dca-hint' }, checked ? t('hintOn') : t('hintOff'))
			const errorNode = error === ''
				? null
				: react.createElement('div', { className: 'dca-error' }, `${t('failed')}：${error}`,
					react.createElement('button', { type: 'button', className: 'dca-retry', onClick: () => void load() }, t('retry')))
			return react.createElement('div', { className: 'dca-row' }, head, hint, errorNode)
		}

		function apply(ctx) {
			installStyles()
			ctx.effect(() => ctx.locale.register(NS, DICT), `${NS}: dictionaries`)
			ctx.slots.inject('settings.general.item', () => ctx.slots.register({
				name: 'settings.general.item',
				id: `${NS}/autostart`,
				order: 90,
				locale: NS,
				inject: () => ({ t: ctx.locale.bind(NS) })
			}, AutostartRow))
		}

		module.exports = { apply, inject, name: NS }
		return module.exports
	}
})
