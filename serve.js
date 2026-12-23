import { serve as bunServe } from 'bun'
import { watch, existsSync, statSync, realpathSync } from 'fs'
import path from 'path'
import { imbaPlugin } from './plugin.js'
import { IMBA_RUNTIME_DEFINES, theme } from './utils.js'
import { compileHotModule, classifyHotUpdate, registerHotModule } from './hot-module.js'
export { prepareHotModule } from './hot-module.js'

// ─── HMR Client (injected into browser) ──────────────────────────────────────

function fileUrl(filepath) {
	return '/' + filepath.replaceAll('\\', '/').replace(/^(?:\.\/|\/)+/, '').split('/').map(encodeURIComponent).join('/')
}

function within(directory, target) {
	const local = path.relative(directory, target)
	return local !== '..' && !local.startsWith('..' + path.sep) && !path.isAbsolute(local)
}

const sourceExtensions = new Set(['.imba', '.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx'])
function resourceType(filepath) {
	const extension = path.extname(filepath).toLowerCase()
	return !extension || sourceExtensions.has(extension) ? null
		: extension === '.json' ? 'json' : extension === '.css' ? 'css' : 'file'
}

// Stylesheets keep their native URL so the browser resolves @import and url()
// relative to the actual CSS file. Both vendor and local imports use this owner.
class Resources {
	roots = new Map()
	mount(filepath, directory) {
		directory = realpathSync(directory)
		const absolute = realpathSync(filepath)
		if (!statSync(absolute).isFile()) throw new Error('Module must be a file')
		const local = path.relative(directory, absolute)
		if (!within(directory, absolute)) throw new Error('Module must belong to its source root')
		const key = Buffer.from(directory).toString('base64url')
		this.roots.set(key, directory)
		// Host sources already have canonical URLs used by the entrypoint graph.
		return directory === realpathSync(process.cwd()) ? fileUrl(local) : '/__bimba_files__/' + key + fileUrl(local)
	}
	url(filepath) {
		const absolute = path.resolve(filepath)
		const local = path.relative(process.cwd(), absolute)
		if (within(process.cwd(), absolute)) return fileUrl(local)
		// Bun can resolve a symlinked dependency outside the checkout. Mount its
		// package root so native CSS keeps working relative URLs within that package.
		const folder = path.dirname(absolute)
		let directory = folder
		while (!existsSync(path.join(directory, 'package.json')) && path.dirname(directory) !== directory) directory = path.dirname(directory)
		if (!existsSync(path.join(directory, 'package.json'))) directory = folder
		return this.mount(absolute, directory)
	}
	resolve(pathname) {
		const [, , key, ...parts] = pathname.split('/')
		const directory = pathname.startsWith('/__bimba_files__/') && this.roots.get(key)
		if (!directory) return null
		const target = resolveFileCandidate(path.resolve(directory, ...parts))
		if (!target) return null
		const real = realpathSync(target)
		return within(directory, real) ? real : null
	}
	module(filepath, address = this.url(filepath)) {
		const url = JSON.stringify(address)
		if (resourceType(filepath) !== 'css') return `export default ${url};`
		return [
			`const href = ${url};`,
			`let link = document.querySelector('link[data-bimba-css=' + JSON.stringify(href) + ']');`,
			`if (!link) {`,
			`  link = document.createElement('link'); link.rel = 'stylesheet'; link.href = href;`,
			`  link.setAttribute('data-bimba-css', href);`,
			`  link.bimbaReady = new Promise((resolve, reject) => { link.onload = resolve; link.onerror = () => reject(new Error('Could not load stylesheet: ' + href)); });`,
			`  document.head.append(link);`,
			`}`,
			`await link.bimbaReady;`,
			`export default {};`,
		].join('\n')
	}
	plugin = {
		name: 'bimba-resources',
		setup: build => {
			build.onLoad({filter: /./}, ({path: filepath}) => {
				if (['css', 'file'].includes(resourceType(filepath))) return {contents: this.module(filepath), loader: 'js'}
			})
		},
	}
}
const resources = new Resources()

const hmrClient = `
<script>
(function() {
${fileUrl.toString()}
	// ── Custom element registry with prototype patching ────────────────────────
	//
	// On initial page load: tags are not registered yet → call original define,
	// store the class in _classes map.
	//
	// On hot reload: the re-imported module calls customElements.define() again.
	// The tag is already registered (a duplicate native define would throw).
	// Instead of registering the new class, we patch the prototype of the original
	// class with all new methods. This means:
	//   - Existing element instances immediately get new render/methods
	//   - Instance properties (el.active, el.count, etc.) are preserved
	//   - CSS is auto-updated by imba_styles.register() during module execution
	//
	const _origDefine = customElements.define.bind(customElements);
	const _classes = new Map(); // tagName → first-registered constructor
	const _newClasses = new Map(); // tagName → latest class from HMR import
	const _oldCss = new Map(); // CSS metadata before _patchClass overwrites it
	const _templates = new WeakMap();
	const _classKeys = new WeakMap();
	let _contextChanged = true;
	let _collector = null;      // when set, captures tag names defined during one HMR import

	// A destructive render recreates <self> handlers on the retained element.
	// Track listeners installed on that element during render, so we can remove
	// them before HMR without touching listeners installed by mount/user code.
	const _renderListeners = new WeakMap();
	const _renderSymbols = new WeakMap();
	const _classVersions = new WeakMap();
	const _renderState = new WeakMap();
	let _version = 0;
	let _rendering = null;
	const _addListener = EventTarget.prototype.addEventListener;
	EventTarget.prototype.addEventListener = function(type, listener, options) {
		if (this === _rendering && listener) {
			let listeners = _renderListeners.get(this);
			if (!listeners) _renderListeners.set(this, listeners = []);
			listeners.push({ type, listener, capture: typeof options === 'boolean' ? options : !!options?.capture });
		}
		return _addListener.call(this, type, listener, options);
	};

	function _trackRender(cls) {
		const descriptor = Object.getOwnPropertyDescriptor(cls.prototype, 'render');
		if (typeof descriptor?.value !== 'function') return;
		const render = descriptor.value;
		Object.defineProperty(cls.prototype, 'render', { ...descriptor, value: function(...args) {
			const previous = _rendering;
			const version = _versionOf(this);
			if (previous !== this && _renderState.has(this) && _renderState.get(this).version !== version) {
				_resetRender(this);
			}
			_renderState.set(this, { version, flags: this.flags$ns || '' });
			const before = new Set(Object.getOwnPropertySymbols(this));
			_rendering = this;
			try { return render.apply(this, args); }
			finally {
				// Only this renderer's caches belong to it. The same element can
				// also hold parent-owned loop caches and application Symbols.
				let symbols = _renderSymbols.get(this);
				if (!symbols) _renderSymbols.set(this, symbols = new Set());
				for (const key of Object.getOwnPropertySymbols(this)) {
					if (!before.has(key) && key.description === undefined && Symbol.keyFor(key) === undefined) symbols.add(key);
				}
				_rendering = previous;
			}
		} });
	}

	// Compare the actual template functions before wrapping render(). Ordinary
	// methods can be patched without discarding DOM. Named getters and helpers
	// that construct tags are templates too, even when render() itself is equal.
	function _templateSignature(cls) {
		const templates = [];
		for (const key of Reflect.ownKeys(cls.prototype)) {
			if (key === 'constructor') continue;
			const descriptor = Object.getOwnPropertyDescriptor(cls.prototype, key);
			for (const kind of ['value', 'get', 'set']) {
				const fn = descriptor[kind];
				if (typeof fn !== 'function') continue;
				const code = Function.prototype.toString.call(fn);
				if (key === 'render' || String(key).startsWith('$') || /imba_(?:create|[gG]etRenderContext)/.test(code)) {
					templates.push([String(key), kind, code]);
				}
			}
		}
		return JSON.stringify(templates);
	}

	customElements.define = function(name, cls, opts) {
		const template = _templateSignature(cls);
		_trackRender(cls);
		const keys = { prototype: Reflect.ownKeys(cls.prototype), statics: Reflect.ownKeys(cls) };
		if (_collector) _collector.push(name);
		const existing = customElements.get(name);
		if (!existing) {
			_origDefine(name, cls, opts);
			_classes.set(name, cls);
			_templates.set(cls, template);
			_classKeys.set(cls, keys);
		} else {
			_newClasses.set(name, cls);
			const target = _classes.get(name);
			if (target) {
				// Save CSS metadata before _patchClass overwrites prototype descriptors.
				_oldCss.set(name, { ns: target.prototype._ns_ || '', flags: target.prototype.flags$ns || '' });
				_patchClass(target, cls, _contextChanged || _templates.get(target) !== template, keys);
				_templates.set(target, template);
			}
		}
	};

	const _skipStatics = new Set(['length', 'name', 'prototype', 'caller', 'arguments']);

	// Copy all own property descriptors from source to target, skipping keys
	// that match the shouldSkip predicate. Handles both string and symbol keys.
	function _copyDescriptors(target, source, shouldSkip) {
		for (const key of Object.getOwnPropertyNames(source)) {
			if (shouldSkip(key)) continue;
			const d = Object.getOwnPropertyDescriptor(source, key);
			if (d) try { Object.defineProperty(target, key, d); } catch(_) {}
		}
		for (const key of Object.getOwnPropertySymbols(source)) {
			const d = Object.getOwnPropertyDescriptor(source, key);
			if (d) try { Object.defineProperty(target, key, d); } catch(_) {}
		}
	}

	function _patchClass(target, source, reset, keys) {
		// Remove deleted overrides so inheritance can take effect. Only keys
		// observed on the previously supplied class belong to this module;
		// runtime/application descriptors added later are left alone.
		const previous = _classKeys.get(target);
		for (const key of previous?.prototype || []) {
			if (key !== 'constructor' && !keys.prototype.includes(key)) Reflect.deleteProperty(target.prototype, key);
		}
		for (const key of previous?.statics || []) {
			if (!_skipStatics.has(key) && !keys.statics.includes(key)) Reflect.deleteProperty(target, key);
		}
		_copyDescriptors(target.prototype, source.prototype, k => k === 'constructor');
		_copyDescriptors(target, source, k => _skipStatics.has(k));
		_classKeys.set(target, keys);
		if (reset) _classVersions.set(target.prototype, ++_version);
	}

	// A detached conditional branch can outlive several updates. Its next
	// render must invalidate the old cache too; a document-only sweep misses it.
	function _versionOf(el) {
		let version = 0;
		for (let proto = Object.getPrototypeOf(el); proto; proto = Object.getPrototypeOf(proto)) {
			version = Math.max(version, _classVersions.get(proto) || 0);
		}
		return version;
	}

	function _resetRender(el) {
		for (const { type, listener, capture } of _renderListeners.get(el) || []) {
			el.removeEventListener(type, listener, capture);
		}
		_renderListeners.delete(el);
		for (const sym of _renderSymbols.get(el) || []) {
			delete el[sym];
		}
		_renderSymbols.delete(el);
		// Named tags ($menu, $panel, etc.) are a second compiler cache.
		// Reusing them after a destructive render appends new children to
		// their old DOM/slots. Dev compilation makes these caches removable.
		for (const key of Object.getOwnPropertyNames(el)) {
			if (!key.startsWith('$')) continue;
			const descriptor = Object.getOwnPropertyDescriptor(el, key);
			if (descriptor.enumerable || descriptor.writable) continue;
			if (descriptor.value instanceof Node && !Reflect.deleteProperty(el, key)) {
				throw new Error('Cannot reset named Imba reference: ' + key);
			}
		}
		// Incoming slots belong to the caller. Detach through Imba so its
		// fragment clears parentNode, then let the new template reinsert it.
		// innerHTML alone leaves a stale slot parent when <slot> is on <self>.
		for (const slot of Object.values(el.__slots || {})) {
			if (slot?.parentNode) slot[Symbol.for('#removeFrom')](slot.parentNode);
		}
		// Native DOM removal runs descendant teardown. The retained element
		// stays mounted; manually calling its lifecycle hooks duplicates work.
		el.innerHTML = '';
		// Detached instances also missed the document-wide CSS class update.
		const flags = el.flags$ns || '';
		el.className = _replaceTokens(el.className, _renderState.get(el)?.flags || '', flags);
		_renderState.set(el, { version: _versionOf(el), flags });
	}

	function _replaceTokens(value, before, after) {
		const tokens = new Set(String(value || '').trim().split(/\\s+/).filter(Boolean));
		for (const token of before.trim().split(/\\s+/).filter(Boolean)) tokens.delete(token);
		for (const token of after.trim().split(/\\s+/).filter(Boolean)) tokens.add(token);
		return Array.from(tokens).join(' ');
	}

	// ── HMR update handler ─────────────────────────────────────────────────────

	// Updates are serialized via a promise queue. Without this, two file edits
	// arriving back-to-back would race on the shared collector and on imba's
	// reconcile loop, with the second update potentially missing tags from
	// the first.
	let _queue = Promise.resolve();

	// Each tab owns its module set, including lazy imports and failed requests.
	// Keep request history outside the browser's bounded resource timing buffer.
	const _requestedPaths = new Set();
	function _rememberRequest(name) {
		try {
			const url = new URL(name, location.href);
			if (url.origin === location.origin) {
				_requestedPaths.add(url.pathname);
				return url.pathname;
			}
		} catch (_) {}
	}
	function _readRequests() {
		for (const entry of performance.getEntriesByType('resource')) _rememberResource(entry);
		for (const el of document.querySelectorAll('script[src],link[rel="stylesheet"][href]')) _rememberRequest(el.src || el.href);
	}
	_readRequests();
	const _requestObserver = new PerformanceObserver(list => {
		const paths = new Set(list.getEntries().map(_rememberResource).filter(Boolean));
		if (paths.size && Array.from(_compileErrors.values()).some(item => item.paths.some(url => paths.has(url)))) {
			publishDiagnostics();
			renderErrors();
		}
	});
	_requestObserver.observe({ type: 'resource', buffered: true });
	function _rememberResource(entry) {
		if (['script', 'link', 'css', 'other', ''].includes(entry.initiatorType)) return _rememberRequest(entry.name);
	}

	function _completedModule(file) {
		for (const loaded of globalThis.__bimba_modules || []) if (sameFile(loaded, file)) return true;
		return false;
	}
	function _usesModule(msg) {
		if (!msg.file || _completedModule(msg.file)) return true;
		_readRequests();
		return (msg.paths || [fileUrl(normalizeFile(msg.file))]).some(url => _requestedPaths.has(url));
	}

	function _applyUpdate(msg) {
		_queue = _queue.then(() => {
			if (!_usesModule(msg)) return;
			if (msg.type === 'reload' || ((msg.type === 'update' || msg.styleId) && !_completedModule(msg.file))) return location.reload();
			return msg.type === 'css' ? _doStyleUpdate(msg) : _doUpdate(msg);
		}).catch(err => {
			// Safety net: any uncaught failure during HMR → full reload.
			// Better to lose state than to leave a broken page.
			console.error('[bimba HMR] reload due to error:', err);
			location.reload();
		});
	}

	async function _doUpdate({ file, contextChanged = true }) {
		clearError(file);

		const bodyBefore = new Set(document.body.children);
		const tagsBefore = new Set();
		for (const el of bodyBefore) tagsBefore.add(el.tagName.toLowerCase());
		const elementsBefore = Array.from(document.querySelectorAll('*'));

		const collected = [];
		const prev = _collector;
		_collector = collected;
		_contextChanged = contextChanged;
		try {
			await import(fileUrl(file) + '?t=' + Date.now());
		} finally {
			_collector = prev;
			_contextChanged = true;
		}

		// Remove roots duplicated by module execution before rendering retained
		// components. A later pass would also delete fresh <global> portal content.
		for (const el of [...document.body.children]) {
			if (bodyBefore.has(el)) continue;
			if (tagsBefore.has(el.tagName.toLowerCase())) el.remove();
		}

		// Modules without custom elements cannot be patched in place. They are
		// usually shared data, configuration, or global styles imported by other
		// modules, so reload the dependency graph from a clean browser state.
		if (!collected.length) {
			location.reload();
			return;
		}

		// Sync completed CSS metadata, including versions of Imba that set it
		// after custom-element registration. Save old→new class mappings.
		const _nsPatches = []; // [{ oldParts, newParts }]
		const _flagPatches = [];
		for (const tag of collected) {
			const newCls = _newClasses.get(tag);
			const oldCls = _classes.get(tag);
			const newNs = newCls?.prototype._ns_;
			const previousCss = _oldCss.get(tag);
			const oldNs = previousCss?.ns;
			if (oldNs && newNs && oldNs !== newNs) {
				oldCls.prototype._ns_ = newNs;
				// _ns_ uses '_' separator (z12kthg6_bc), className uses '-' (z12kthg6-bc)
				_nsPatches.push({
					oldParts: oldNs.trim().split(/\\s+/).map(s => s.replace(/_/g, '-')),
					newParts: newNs.trim().split(/\\s+/).map(s => s.replace(/_/g, '-')),
				});
			} else if (newNs && oldCls && oldCls.prototype._ns_ !== newNs) {
				oldCls.prototype._ns_ = newNs;
			}
			if (newCls && oldCls && previousCss) {
				const flags = newCls.prototype.flags$ns || '';
				oldCls.prototype.flags$ns = flags;
				oldCls.prototype._ns_ = newNs || '';
				_flagPatches.push({ cls: oldCls, before: previousCss.flags, after: flags });
				// Imba copies inherited CSS metadata when defining a subclass.
				// Keep those copies current for both existing and future instances.
				for (const [name, cls] of _classes) {
					if (collected.includes(name) || !oldCls.prototype.isPrototypeOf(cls.prototype)) continue;
					for (const [key, before, after] of [['_ns_', oldNs || '', newNs || ''], ['flags$ns', previousCss.flags, flags]]) {
						if (!Object.hasOwn(cls.prototype, key)) continue;
						const value = _replaceTokens(cls.prototype[key], before, after);
						cls.prototype[key] = value ? value + ' ' : '';
					}
				}
			}
			_oldCss.delete(tag);
		}

		// Rebuild only changed templates (or closures over changed module code).
		// Unchanged templates keep their caches, named children and open popups.
		const changedClasses = collected.map(tag => _classes.get(tag)).filter(Boolean);
		for (const el of elementsBefore) {
			// Include subclasses, and skip children already replaced by a parent.
			if (!el.isConnected || !changedClasses.some(cls => el instanceof cls)) continue;
			if (_renderState.get(el)?.version !== _versionOf(el)) _resetRender(el);
			if (el.render) el.render();
		}

		for (const el of document.querySelectorAll('*')) {
			for (const { cls, before, after } of _flagPatches) {
				if (!(el instanceof cls)) continue;
				el.className = _replaceTokens(el.className, before, after);
			}
		}

		if (typeof imba !== 'undefined') imba.commit();

		// Patch className on ALL custom elements: replace old CSS namespace
		// hashes with new ones. Must be global because subclass elements
		// (e.g. panel-agent < basic-panel) inherit the parent's _ns_ hash
		// but querySelectorAll('basic-panel') won't find them.
		if (_nsPatches.length) {
			document.querySelectorAll('*').forEach(el => {
				if (!el.tagName.includes('-')) return;
				let cn = el.className;
				if (!cn) return;
				let changed = false;
				for (const { oldParts, newParts } of _nsPatches) {
					for (let i = 0; i < Math.min(oldParts.length, newParts.length); i++) {
						if (cn.includes(oldParts[i])) {
							cn = cn.split(oldParts[i]).join(newParts[i]);
							changed = true;
						}
					}
				}
				if (changed) el.className = cn;
			});
		}

	}

	function _usesStylesheet(sheet, paths) {
		if (!sheet) return false;
		if (sheet.href) {
			const url = new URL(sheet.href);
			if (url.origin !== location.origin) return false;
			if (paths.includes(url.pathname)) return true;
		}
		return Array.from(sheet.cssRules || []).some(rule => rule.styleSheet && _usesStylesheet(rule.styleSheet, paths));
	}

	async function _doStyleUpdate({ file, styleId, css, paths }) {
		clearError(file);
		if (styleId) {
			const { styles } = await import('/__bimba_vendor__/imba');
			// A watched file need not be imported by this tab. Do not activate its
			// global rules until the application actually loads the module.
			if (styles.entries[styleId]) styles.register(styleId, css);
		} else {
			for (const el of document.querySelectorAll('style[data-bimba-css]')) {
				if (paths.includes(el.getAttribute('data-bimba-css'))) el.textContent = css;
			}
			for (const el of document.querySelectorAll('link[rel="stylesheet"]')) {
				const url = new URL(el.href);
				if (url.origin === location.origin && (paths.includes(url.pathname) || _usesStylesheet(el.sheet, paths))) {
					url.searchParams.set('t', Date.now());
					el.href = url.href;
				}
			}
		}
	}

	// ── WebSocket connection ───────────────────────────────────────────────────

	let _connected = false;

	function connect() {
		const ws = new WebSocket('ws://' + location.host + '/__hmr__');

		ws.onopen = () => {
			if (_connected) location.reload();
			else _connected = true;
		};

		ws.onmessage = (e) => {
			const msg = JSON.parse(e.data);
			if      (msg.type === 'update' || msg.type === 'css') _applyUpdate(msg);
			else if (msg.type === 'reload')      _applyUpdate(msg);
			else if (msg.type === 'diagnostics') restoreDiagnostics(msg.items);
			else if (msg.type === 'error')       showError(msg.file, msg.errors, msg.time, msg.paths);
			else if (msg.type === 'clear-error') clearError(msg.file);
		};

		ws.onclose = () => setTimeout(connect, 1000);
	}

	// ── Error overlay ──────────────────────────────────────────────────────────

	const _compileErrors = new Map();
	const _diagnosticListeners = new Set();
	let _diagnostics = null;

	function notifyDiagnostics(listener, snapshot) {
		try { listener(snapshot); }
		catch (error) { console.error('Bimba diagnostics listener failed:', error); }
	}

	function onDiagnostics(listener) {
		if (typeof listener !== 'function') throw new TypeError('Expected a diagnostics listener');
		const subscription = snapshot => notifyDiagnostics(listener, snapshot);
		_diagnosticListeners.add(subscription);
		if (_diagnostics) subscription(_diagnostics);
		return () => _diagnosticListeners.delete(subscription);
	}

	function relevantErrors() {
		_readRequests();
		return Array.from(_compileErrors).filter(([file, item]) => {
			if (_completedModule(file)) return true;
			const paths = item.paths?.length ? item.paths : [fileUrl(normalizeFile(file))];
			return paths.some(url => url === location.pathname || _requestedPaths.has(url));
		});
	}

	function publishDiagnostics() {
		const snapshot = Object.freeze(relevantErrors().flatMap(([file, item]) =>
			item.errors.map(error => Object.freeze({
				file, message: error.message,
				line: Number.isInteger(error.line) ? error.line + 1 : undefined,
			}))
		));
		_diagnostics = snapshot;
		for (const subscription of Array.from(_diagnosticListeners)) {
			if (_diagnosticListeners.has(subscription)) subscription(snapshot);
		}
	}

	function restoreDiagnostics(items) {
		_compileErrors.clear();
		for (const {file, errors, time, paths = []} of items) {
			_compileErrors.set(normalizeFile(file), {errors, time, paths});
		}
		publishDiagnostics();
		renderErrors();
	}

	function normalizeFile(file) {
		let value = String(file || '').split(String.fromCharCode(92)).join('/');
		while (value.startsWith('./')) value = value.slice(2);
		while (value.startsWith('/')) value = value.slice(1);
		return value;
	}

	function sameFile(left, right) {
		const a = normalizeFile(left);
		const b = normalizeFile(right);
		if (!a || !b) return false;
		return a === b || a.endsWith('/' + b) || b.endsWith('/' + a);
	}

	function escapeHtml(value) {
		return String(value ?? '').replace(/[&<>"']/g, ch => ({
			'&': '&amp;',
			'<': '&lt;',
			'>': '&gt;',
			'"': '&quot;',
			"'": '&#39;',
		})[ch]);
	}

	function renderErrors() {
		if (!document.body) return;
		let overlay = document.getElementById('__bimba_error__');

		const files = relevantErrors();
		if (!files.length) {
			if (overlay) overlay.remove();
			return;
		}

		if (!overlay) {
			overlay = document.createElement('div');
			overlay.id = '__bimba_error__';
			overlay.style.cssText = 'position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,.85);display:flex;align-items:center;justify-content:center;font-family:monospace;padding:24px;box-sizing:border-box';
			overlay.addEventListener('click', e => { if (e.target === overlay) overlay.remove(); });
			document.body.appendChild(overlay);
		}

		overlay.innerHTML =
			'<div style="background:#1a1a1a;border:1px solid #ff4444;border-radius:8px;max-width:900px;width:100%;max-height:90vh;overflow:auto;box-shadow:0 0 40px rgba(255,68,68,.3)">' +
				'<div style="background:#ff4444;color:#fff;padding:10px 16px;font-size:13px;font-weight:600;display:flex;justify-content:space-between;align-items:center">' +
					'<span>Compile errors — ' + files.length + '</span>' +
					'<span onclick="document.getElementById(\\'__bimba_error__\\').remove()" style="cursor:pointer;opacity:.7;font-size:16px">✕</span>' +
				'</div>' +
				files.map(([displayFile, item]) => {
					const errors = item.errors || [];
					return '<div style="border-bottom:1px solid #333">' +
						'<div style="padding:10px 16px;background:#241616;color:#ffd1d1;font-size:13px;font-weight:600;display:flex;justify-content:space-between;gap:16px">' +
							'<span>' + escapeHtml(displayFile) + '</span>' +
							'<span style="opacity:.75;font-weight:400">' + escapeHtml(item.time || '') + '</span>' +
						'</div>' +
						errors.map(err =>
							'<div style="padding:16px;border-top:1px solid #333">' +
								'<div style="color:#ff8080;font-size:13px;margin-bottom:10px">' +
									escapeHtml(err.message) +
									(err.line ? ' <span style="color:#888">line ' + escapeHtml(err.line) + '</span>' : '') +
								'</div>' +
								(err.snippet ? '<pre style="margin:0;padding:10px;background:#111;border-radius:4px;font-size:12px;line-height:1.6;color:#ccc;overflow-x:auto;white-space:pre">' + escapeHtml(err.snippet) + '</pre>' : '') +
							'</div>'
						).join('') +
					'</div>';
				}).join('') +
			'</div>';
	}

	function showError(file, errors, time, paths = []) {
		const displayFile = normalizeFile(file);
		for (const key of Array.from(_compileErrors.keys())) {
			if (sameFile(key, displayFile)) _compileErrors.delete(key);
		}
		_compileErrors.set(displayFile, {
			paths,
			errors: Array.isArray(errors) ? errors : [errors],
			time: time || new Date().toLocaleTimeString(),
		});
		publishDiagnostics();
		renderErrors();
	}

	function clearError(file) {
		const count = _compileErrors.size;
		if (file) {
			const displayFile = normalizeFile(file);
			for (const key of Array.from(_compileErrors.keys())) {
				if (sameFile(key, displayFile)) _compileErrors.delete(key);
			}
		} else {
			_compileErrors.clear();
		}
		if (_compileErrors.size !== count) publishDiagnostics();
		renderErrors();
	}

	if (!document.body) document.addEventListener('DOMContentLoaded', () => { publishDiagnostics(); renderErrors(); }, {once:true});
	window.bimba = Object.freeze({onDiagnostics});
	window.dispatchEvent(new Event('bimba:hmr-ready'));
	connect();
})();
</script>`

// ─── Server-side compile cache ────────────────────────────────────────────────

const _compileCache = new Map()  // filepath → { stamp, result }
// Baselines advance only after broadcast, never during an HTTP cache read.
const _published = new Map()
const _importScanner = new Bun.Transpiler({ loader: 'js' })

function dropFileState(filepath) {
	const abs = path.resolve(filepath)
	_compileCache.delete(abs)
	_published.delete(abs)
}

function classified(result, abs) {
	const previous = _published.get(abs)
	return { ...result, changeType: classifyHotUpdate(previous, result), contextChanged: !previous || previous.context !== result.context }
}

function isBareSpecifier(specifier) {
	if (!specifier) return false
	if (specifier.startsWith('.') || specifier.startsWith('/')) return false
	if (/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(specifier)) return false
	if (specifier.startsWith('#')) return false
	return true
}

function escapeRegExp(value) {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function rewriteImports(js, filepath) {
	let imports = []
	try {
		imports = _importScanner.scanImports(js)
	} catch (_) {
		return js
	}

	for (const specifier of new Set(imports.map(item => item.path))) {
		let target
		if (isBareSpecifier(specifier)) target = vendorUrl(specifier, filepath)
		else if (filepath && specifier.startsWith('.') && existsSync(path.resolve(path.dirname(filepath), specifier))) {
			target = specifier.split('/').map(encodeURIComponent).join('/') + (resourceType(specifier) ? '?import' : '')
		} else continue
		const escaped = escapeRegExp(specifier)

		const staticPattern = new RegExp(`((?:import|export)\\s+(?:[^'"]*?\\s+from\\s*)?)(['"])${escaped}\\2`, 'g')
		js = js.replace(staticPattern, (_match, prefix, quote) => `${prefix}${quote}${target}${quote}`)

		const dynamicPattern = new RegExp(`(\\bimport\\s*\\(\\s*)(['"])${escaped}\\2`, 'g')
		js = js.replace(dynamicPattern, (_match, prefix, quote) => `${prefix}${quote}${target}${quote}`)
	}

	return js
}

function isMissingFileError(error) {
	return error?.code === 'ENOENT' || String(error?.message || error).includes('ENOENT: no such file or directory')
}

function fileStamp(abs) {
	try {
		const stat = statSync(abs)
		if (!stat.isFile()) return null
		return `${stat.mtimeMs ?? stat.mtime?.getTime?.() ?? 0}:${stat.size ?? 0}`
	} catch (error) {
		if (isMissingFileError(error)) return null
		throw error
	}
}

function missingCompileResult(filepath) {
	dropFileState(filepath)
	return { js: '', errors: [], slots: null, changeType: 'missing', missing: true }
}

async function compileFile(filepath) {
	const abs = path.resolve(filepath)

	while (true) {
		const stamp = fileStamp(abs)
		if (!stamp) return missingCompileResult(abs)

		const cached = _compileCache.get(abs)
		if (cached && cached.stamp === stamp) {
			if (fileStamp(abs) !== stamp) continue
			return classified(cached.result, abs)
		}

		const file = Bun.file(abs)
		let code
		try {
			code = await file.text()
		} catch (error) {
			if (isMissingFileError(error)) return missingCompileResult(abs)
			throw error
		}

		// A save can land while an older request is compiling. Never publish,
		// cache, or report a result unless it still matches the current file.
		if (fileStamp(abs) !== stamp) continue

		const result = compileHotModule(code, abs)
		if (fileStamp(abs) !== stamp) continue

		const baked = { ...result, js: rewriteImports(result.js, abs) }
		const out = classified(baked, abs)
		// A successful first request establishes the baseline. Failed compiles
		// cannot replace the last working module used by open browser tabs.
		if (!_published.has(abs) && !baked.errors.length) _published.set(abs, baked)
		_compileCache.set(abs, { stamp, result: baked })
		return out
	}
}

import { createStaticMatcher } from './static-assets.js';

// ─── HTML helpers ─────────────────────────────────────────────────────────────

function findHtml(flagHtml, staticDir) {
	if (flagHtml) return flagHtml;
	const candidates = [
		...(staticDir ? [path.join(staticDir, 'index.html')] : []),
		'./index.html', './public/index.html', './src/index.html',
	];
	return candidates.find(p => existsSync(p)) || './index.html';
}

// ─── Vendor modules ──────────────────────────────────────────────────────────

const _vendorCache = new Map() // entrypoint → { mtime, code }
const IMBA_VENDOR_EXTERNALS = ['imba', 'imba/*']

function shouldExternalizeImbaForVendor(entrypoint) {
	return entrypoint !== 'imba' && !entrypoint.startsWith('imba/')
}

function vendorUrl(specifier, filepath) {
	const directory = filepath && path.dirname(path.resolve(filepath))
	const context = directory && shouldExternalizeImbaForVendor(specifier) ? '?dir=' + encodeURIComponent(directory) : ''
	return '/__bimba_vendor__/' + encodeURIComponent(specifier) + context
}

function resolveFileCandidate(filepath) {
	const candidates = [
		filepath,
		filepath + '.ts',
		filepath + '.tsx',
		filepath + '.js',
		filepath + '.mjs',
		filepath + '.cjs',
		filepath + '.imba',
		filepath + '.css',
		path.join(filepath, 'index.ts'),
		path.join(filepath, 'index.tsx'),
		path.join(filepath, 'index.js'),
		path.join(filepath, 'index.mjs'),
		path.join(filepath, 'index.cjs'),
		path.join(filepath, 'index.imba'),
	]

	for (const candidate of candidates) {
		if (!existsSync(candidate)) continue
		try {
			if (statSync(candidate).isFile()) return candidate
		} catch (_) {
			// ignore vanished files and continue resolving
		}
	}

	return null
}

function vendorSpecifierFromPath(pathname) {
	const prefix = '/__bimba_vendor__/'
	if (!pathname.startsWith(prefix)) return null
	const specifier = decodeURIComponent(pathname.slice(prefix.length))
	return specifier || null
}

async function bundleVendor(entrypoint, directory = process.cwd()) {
	const key = directory + '\0' + entrypoint
	try {
		const stat = path.isAbsolute(entrypoint) && existsSync(entrypoint) ? statSync(entrypoint) : null
		const mtime = stat?.mtimeMs || 0
		const cached = _vendorCache.get(key)
		if (cached && cached.mtime === mtime) return cached

		// Bun resolves the virtual wrapper from the project and owns package
		// exports/browser/CommonJS handling without a generated file on disk.
		const buildEntrypoint = path.isAbsolute(entrypoint) ? entrypoint
			: path.join(directory, 'node_modules', '.cache', 'bimba', 'vendor-entry', encodeURIComponent(entrypoint) + '.js')
		const specifier = JSON.stringify(entrypoint)
		const files = path.isAbsolute(entrypoint) ? {} : {
			[buildEntrypoint]: `export * from ${specifier};\nimport * as mod from ${specifier};\nexport default (mod.default ?? mod);\n`,
		}
		const externalizeImba = shouldExternalizeImbaForVendor(entrypoint)
		const result = await Bun.build({
			entrypoints: [buildEntrypoint],
			files,
			target: 'browser',
			format: 'esm',
			metafile: true,
			write: false,
			minify: false,
			sourcemap: 'none',
			packages: 'bundle',
			external: externalizeImba ? IMBA_VENDOR_EXTERNALS : [],
			define: IMBA_RUNTIME_DEFINES,
			plugins: [resources.plugin, imbaPlugin],
		})

		if (!result.success) {
			return { mtime, errors: result.logs.map(log => String(log)) }
		}

		const output = result.outputs.find(output => output.path.endsWith('.js')) || result.outputs[0]
		if (!output) return { mtime, errors: ['Bun.build did not return a JavaScript output'] }

		let code = await output.text()
		if (externalizeImba) code = rewriteImports(code)
		const bundled = { mtime, code, inputs: Object.keys(result.metafile.inputs).map(input => path.resolve(input)) }
		_vendorCache.set(key, bundled)
		return bundled
	} catch (error) {
		return { mtime: 0, errors: [error?.message || String(error)] }
	}
}


async function serveTypeScriptFile(filepath) {
	const loader = filepath.endsWith('.tsx') ? 'tsx' : 'ts'
	const transpiler = new Bun.Transpiler({ loader, target: 'browser' })
	const source = await Bun.file(filepath).text()
	const js = registerHotModule(rewriteImports(await transpiler.transform(source), filepath), filepath)
	return new Response(js, { headers: { 'Content-Type': 'application/javascript' } })
}

// Rewrite production HTML for the dev server:
// strips existing importmap + data-entrypoint script, then injects the Imba
// entrypoint module + HMR client before </head>.
function transformHtml(html, entrypoint, imports = {}) {
	html = html.replace(/<script\s+type=["']importmap["'][^>]*>[\s\S]*?<\/script>/gi, '')
	html = html.replace(/<script([^>]*)\bdata-entrypoint\b([^>]*)><\/script>/gi, '')

	const entryUrl = fileUrl(entrypoint)
	const importMap = Object.keys(imports).length ? `<script type="importmap">${JSON.stringify({ imports }).replaceAll('<', '\\u003c')}</script>\n` : ''

	html = html.replace('</head>', () =>
		`${importMap}\t\t<script type="module" src="${entryUrl}"></script>\n${hmrClient}\n\t</head>`
	)
	return html
}

// ─── Dev server ───────────────────────────────────────────────────────────────

export function serve(entrypoint, flags = {}) {
	const port      = flags.port ?? 5200
	const staticDir = flags.static ? path.resolve(flags.static) : null
	const isStaticIgnored = createStaticMatcher(flags.staticIgnore || [])
	const htmlPath  = findHtml(flags.html, staticDir)
	const htmlDir   = path.dirname(htmlPath)
	const srcDir   = flags.watchRoot ?? path.dirname(entrypoint)
	const sockets  = new Set()
	const moduleUrls = new Map()
	const bundledFiles = new Set()
	const publishedCss = new Map()
	const sources = new Resources()
	const watchers = new Map()

	async function serveHtml(filepath) {
		const file = 'html:' + normalizeFile(filepath)
		try {
			const html = await Bun.file(filepath).text()
			await markSuccess(file)
			return new Response(transformHtml(html, entrypoint, flags.imports), {
				headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
			})
		} catch (error) {
			if (isMissingFileError(error)) {
				clearError(file)
				return new Response('Not Found', {status:404})
			}
			return responseError(file, [error])
		}
	}

	function rememberModuleUrl(filepath, pathname) {
		const absolute = path.resolve(filepath)
		if (!moduleUrls.has(absolute)) moduleUrls.set(absolute, new Set())
		moduleUrls.get(absolute).add(pathname)
	}


	async function serveJavaScriptFile(filepath, moduleUrl) {
		rememberModuleUrl(filepath, moduleUrl)
		let source
		if (filepath.endsWith('.cjs') || resourceType(filepath) === 'json') {
			const bundled = await bundleVendor(path.resolve(filepath))
			if (bundled.errors?.length) throw new Error(bundled.errors.join('\n'))
			for (const input of bundled.inputs) {
				rememberModuleUrl(input, moduleUrl)
				bundledFiles.add(input)
			}
			source = bundled.code
		} else source = await Bun.file(filepath).text()
		const js = registerHotModule(rewriteImports(source, filepath), filepath)
		return new Response(js, { headers: { 'Content-Type': 'application/javascript' } })
	}

	function modulePaths(filepath) {
		return [...new Set([fileUrl(normalizeFile(filepath)), ...(moduleUrls.get(path.resolve(filepath)) || [])])]
	}

	// ── Live status block (shows only the current compile state) ───────────────

	let _statusRows = 0
	let _statusTimer = null
	let _statusFile = null
	let _statusInline = false
	let _statusWidth = 0
	let _eraseTimers = []
	const _isTTY = process.stdout.isTTY

	function stripAnsi(text) {
		return String(text).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
	}

	function renderedRows(lines) {
		const columns = Math.max(1, process.stdout.columns || 80)
		return lines.reduce((total, line) => {
			const length = stripAnsi(line).length
			return total + Math.max(1, Math.ceil(length / columns))
		}, 0)
	}

	function clearStatus(file) {
		if (file && _statusFile && _statusFile !== file) return false
		if (_statusTimer) {
			clearTimeout(_statusTimer)
			_statusTimer = null
		}
		_eraseTimers.forEach(timer => clearTimeout(timer))
		_eraseTimers = []
		if (_isTTY && _statusInline) {
			process.stdout.write('\r\x1b[J')
		} else if (_isTTY && _statusRows) {
			process.stdout.write(`\x1b[${_statusRows}A\r\x1b[J`)
		}
		_statusRows = 0
		_statusFile = null
		_statusInline = false
		_statusWidth = 0
		return true
	}

	function formatErrorLines(errors) {
		const lines = []
		for (const err of errors || []) {
			const message = errorMessage(err)
			const line = errorLine(err)
			lines.push(`           ${theme.error(' ' + message + ' ')}${line != null ? theme.margin(` line ${line + 1} `) : ''}`)
			const snippet = errorSnippet(err)
			if (snippet && snippet !== message) {
				lines.push(...String(snippet).split('\n').slice(0, 6).map(item => `           ${theme.code(item)}`))
			}
			lines.push('')
		}
		return lines
	}

	function statusLines(file, state, errors) {
		const now = new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
		const status = state === 'ok' ? theme.success(' ok ') : theme.failure(' fail ')
		const lines = [`  ${theme.folder(now)}  ${theme.filename(file)}  ${status}`]
		if (errors?.length) lines.push('', ...formatErrorLines(errors))
		return lines
	}

	function printStatus(file, state, errors, options = {}) {
		// non-TTY (pipes, Claude Code bash, CI): plain newline-terminated output,
		// no ANSI cursor tricks, no fade-out — so logs stay readable.
		if (!_isTTY) {
			const now = new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
			const tag = state === 'ok' ? 'ok' : 'fail'
			process.stdout.write(`  ${now}  ${file}  ${tag}\n`)
			if (errors?.length) {
				for (const err of errors) {
					const msg = err.message || String(err)
					const line = err.range?.start?.line
					process.stdout.write(`    ${msg}${line ? ` (line ${line})` : ''}\n`)
				}
			}
			return
		}

		clearStatus()
		_statusFile = file
		const lines = statusLines(file, state, errors)
		if (options.fadeAfter && lines.length === 1) {
			const plain = stripAnsi(lines[0])
			process.stdout.write(lines[0])
			_statusRows = 1
			_statusInline = true
			_statusWidth = plain.length
			_statusTimer = setTimeout(() => eraseStatus(file), options.fadeAfter)
			return
		}

		process.stdout.write(lines.join('\n') + '\n')
		_statusRows = renderedRows(lines)

		if (options.clearAfter) _statusTimer = setTimeout(() => clearStatus(file), options.clearAfter)
	}

	function eraseStatus(file) {
		if (file && _statusFile && _statusFile !== file) return
		_statusTimer = null
		if (!_isTTY || !_statusInline) {
			clearStatus(file)
			return
		}

		const total = _statusWidth
		for (let i = 1; i <= total; i++) {
			_eraseTimers.push(setTimeout(() => {
				if (!_statusInline || _statusFile !== file) return
				process.stdout.write('\x1b[1D \x1b[1D')
				if (i === total) {
					_statusRows = 0
					_statusFile = null
					_statusInline = false
					_statusWidth = 0
					_eraseTimers = []
				}
			}, i * 22))
		}
	}

	// ── File watcher ───────────────────────────────────────────────────────────

	const _activeErrors = new Map()
	const _terminalErrors = new Map()

	function broadcast(payload) {
		const msg = JSON.stringify(payload)
		for (const socket of sockets) socket.send(msg)
	}

	function normalizeFile(file) {
		let value = String(file || '')
		if (path.isAbsolute(value)) {
			const rel = path.relative(process.cwd(), value)
			if (!rel.startsWith('..')) value = rel
		}
		value = value.replaceAll('\\', '/')
		while (value.startsWith('./')) value = value.slice(2)
		while (value.startsWith('/')) value = value.slice(1)
		return value
	}

	const srcRoot = path.resolve(srcDir)
	const srcRel = normalizeFile(srcRoot)

	function unprefixFile(file) {
		return normalizeFile(file).replace(/^(?:html|css|js|ts|static):/, '')
	}

	function fileVariants(file) {
		const key = unprefixFile(file)
		const variants = new Set([key])

		if (srcRel && key.startsWith(srcRel + '/')) variants.add(key.slice(srcRel.length + 1))
		else if (srcRel && key) variants.add(srcRel + '/' + key)

		return Array.from(variants).filter(Boolean)
	}

	function terminalErrorKey(file) {
		const variants = fileVariants(file)
		const rooted = variants.find(variant => srcRel && variant.startsWith(srcRel + '/'))
		return `path:${rooted || variants[0] || normalizeFile(file)}`
	}

	function fileCandidates(file) {
		const candidates = []
		for (const variant of fileVariants(file)) {
			candidates.push(path.resolve(variant))
			if (!variant.startsWith(srcRel + '/')) candidates.push(path.resolve(srcRoot, variant))
		}
		return candidates
	}

	function physicalFileKey(file) {
		for (const candidate of fileCandidates(file)) {
			try {
				const stat = statSync(candidate)
				if (!stat.isFile()) continue
				const real = realpathSync(candidate).replaceAll('\\', '/')
				return `fs:${stat.dev}:${stat.ino}:${real}`
			} catch(_) {
				// ignore non-existing aliases
			}
		}
		return null
	}

	function errorKey(file) {
		return physicalFileKey(file) || `path:${normalizeFile(file)}`
	}

	function sameFile(left, right) {
		const leftPhysical = physicalFileKey(left)
		const rightPhysical = physicalFileKey(right)
		if (leftPhysical && rightPhysical && leftPhysical === rightPhysical) return true

		const lefts = fileVariants(left)
		const rights = fileVariants(right)

		for (const a of lefts) {
			for (const b of rights) {
				if (a === b || a.endsWith('/' + b) || b.endsWith('/' + a)) return true
			}
		}

		return false
	}

	function takeError(file) {
		let previous = null
		const target = errorKey(file)
		const keys = Array.from(_activeErrors.keys())
		for (const key of keys) {
			const item = _activeErrors.get(key)
			const storedFile = item?.file || key.replace(/^path:/, '')
			if (key !== target && !sameFile(storedFile, file)) continue
			previous ||= _activeErrors.get(key)
			_activeErrors.delete(key)
		}
		return previous
	}

	function errorMessage(error) {
		return error?.message || String(error)
	}

	function errorLine(error) {
		return error?.range?.start?.line ?? error?.line
	}

	function errorSnippet(error) {
		try {
			return error?.toSnippet?.() || error?.snippet || error?.stack || errorMessage(error)
		} catch(_) {
			return error?.snippet || error?.stack || errorMessage(error)
		}
	}

	function serializeErrors(errors) {
		return errors.map(error => ({
			message: errorMessage(error),
			line: errorLine(error),
			snippet: errorSnippet(error),
		}))
	}

	function normalizeErrors(errors) {
		const list = Array.isArray(errors) ? errors : [errors]
		const seen = new Set()
		const normalized = []

		for (const error of list) {
			const serialized = {
				message: errorMessage(error),
				line: errorLine(error),
				snippet: errorSnippet(error),
			}
			const key = JSON.stringify(serialized)
			if (seen.has(key)) continue
			seen.add(key)
			normalized.push(error)
		}

		return normalized
	}

	function errorSignature(errors) {
		return serializeErrors(errors)
			.map(error => [error.message, error.line ?? ''].join('\n'))
			.join('\n---\n')
	}

	function terminalErrorSignature(errors) {
		return serializeErrors(errors)
			.map(error => [error.message, error.line ?? ''].join('\n'))
			.join('\n---\n')
	}

	function renderActiveErrors() {
		if (!_isTTY) return false
		if (!_activeErrors.size) {
			clearStatus()
			return false
		}

		clearStatus()
		const lines = []
		for (const item of _activeErrors.values()) {
			if (lines.length) lines.push('')
			lines.push(...statusLines(item.file, 'fail', item.errors))
		}
		process.stdout.write(lines.join('\n') + '\n')
		_statusFile = null
		_statusRows = renderedRows(lines)
		return true
	}

	function existingFileForError(file) {
		for (const candidate of fileCandidates(file)) {
			try {
				const stat = statSync(candidate)
				if (stat.isFile()) return candidate
			} catch(_) {
				// ignore aliases that no longer exist
			}
		}
		return null
	}

	async function reconcileActiveErrors() {
		if (!_activeErrors.size) return false

		let changed = false
		const items = Array.from(_activeErrors.values())
		for (const item of items) {
			const filepath = existingFileForError(item.file)
			if (!filepath) {
				if (takeError(item.file)) {
					_terminalErrors.delete(terminalErrorKey(item.file))
					broadcast({ type: 'clear-error', file: item.file })
					changed = true
				}
				continue
			}

			if (!filepath.endsWith('.imba')) continue

			const out = await compileFile(filepath)
			if (out.errors?.length) continue

			if (takeError(item.file)) {
				_terminalErrors.delete(terminalErrorKey(item.file))
				broadcast({ type: 'clear-error', file: item.file })
				changed = true
			}
		}

		return changed
	}

	function showTrackedError(item) {
		const file = item.file
		if (_isTTY) renderActiveErrors()
		else printStatus(file, 'fail', item.errors)
		broadcast({ type: 'error', file, paths: item.paths, time: item.time, errors: item.payload })
	}

	function reportError(file, errors, paths = []) {
		const display = normalizeFile(file)
		const key = errorKey(display)
		const terminalKey = terminalErrorKey(display)
		const list = normalizeErrors(errors)
		const signature = errorSignature(list)
		const printSignature = terminalErrorSignature(list)
		const previous = takeError(display)
		const now = Date.now()
		const recent = _terminalErrors.get(terminalKey)
		const duplicate = previous?.signature === signature
			|| previous?.printSignature === printSignature
			|| recent?.signature === printSignature

		const filepath = existingFileForError(display)
		const item = {
			file: display,
			paths: [...new Set([...(previous?.paths || []), ...paths,
				...(filepath ? modulePaths(filepath) : [fileUrl(unprefixFile(display))])])],
			signature,
			printSignature,
			errors: list,
			payload: serializeErrors(list),
			time: new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
		}
		_activeErrors.set(key, item)
		_terminalErrors.set(terminalKey, { signature: printSignature, time: now })

		// Repeated reports of the same active error update the browser overlay,
		// but never print or re-render another terminal entry until clear-error.
		if (duplicate) {
			broadcast({ type: 'error', file: display, paths: item.paths, time: item.time, errors: item.payload })
			return
		}

		showTrackedError(item)
	}

	function errorText(errors) {
		const list = normalizeErrors(errors)
		return list.map(errorMessage).join('\n')
	}

	function responseError(file, errors, paths) {
		reportError(file, errors, paths)
		return new Response(errorText(errors), { status: 500 })
	}

	function clearError(file) {
		const key = file ? normalizeFile(file) : null
		const wasStatusFile = key && _statusFile && sameFile(_statusFile, key)
		const hadError = key ? !!takeError(key) : _activeErrors.size > 0

		if (!key) {
			_activeErrors.clear()
			_terminalErrors.clear()
		} else if (hadError) {
			_terminalErrors.delete(terminalErrorKey(key))
		}

		let showedNext = false
		if (_isTTY && _activeErrors.size && (!key || hadError || wasStatusFile)) showedNext = renderActiveErrors()
		else if (!key || hadError || wasStatusFile) clearStatus(key)

		broadcast({ type: 'clear-error', file: key })

		return { cleared: hadError || wasStatusFile, file: key, showedNext }
	}

	async function markSuccess(file) {
		const key = normalizeFile(file)
		const result = clearError(key)
		const reconciled = await reconcileActiveErrors()
		const active = _activeErrors.size
		let showedNext = result.showedNext
		if (_isTTY && reconciled) {
			showedNext = active ? renderActiveErrors() : false
			if (!showedNext && result.showedNext) clearStatus()
		}
		const shouldPrint = (result?.cleared || reconciled) && !showedNext && !active
		if (shouldPrint) {
			printStatus(key, 'ok', null, { fadeAfter: 3500 })
		}
		return { cleared: !!result?.cleared || reconciled, printed: !!shouldPrint, showedNext: !!showedNext, active }
	}

	const _debounce = new Map()
	const _watchVersion = new Map()

	function watchedFile(filename) {
		filename = filename && String(filename)
		if (!filename) return null

		let filepath
		if (path.isAbsolute(filename)) {
			filepath = path.resolve(filename)
		} else {
			const rel = normalizeFile(filename)
			filepath = (rel === srcRel || rel.startsWith(srcRel + '/'))
				? path.resolve(filename)
				: path.resolve(srcRoot, filename)
		}

		const rel = normalizeFile(filepath)
		return { filepath, rel }
	}

	function isStaticFile(filepath) {
		return Boolean(staticDir && within(staticDir, filepath) && !isStaticIgnored(path.relative(staticDir, path.resolve(filepath))))
	}

	function staticPaths(filepath) {
		const rel = path.relative(staticDir, path.resolve(filepath)).split(path.sep).join('/')
		const url = '/' + rel
		return rel === 'index.html' ? ['/', url] : [url]
	}

	function scheduleCompile(filename) {
		const file = watchedFile(filename)
		if (!file) return
		const inStatic = isStaticFile(file.filepath)
		if (!inStatic && !/\.(?:imba|ts|tsx|js|mjs|cjs|css)$/.test(file.rel) && !moduleUrls.has(file.filepath)) return
		_vendorCache.clear()

		const version = (_watchVersion.get(file.rel) || 0) + 1
		_watchVersion.set(file.rel, version)

		const pending = _debounce.get(file.rel)
		if (pending) clearTimeout(pending)

		_debounce.set(file.rel, setTimeout(() => {
			_debounce.delete(file.rel)
			if (bundledFiles.has(file.filepath)) reloadChangedFile(file, version)
			else if (inStatic) {
				if (file.rel.endsWith('.css')) updateCssFile(file, version, staticPaths(file.filepath))
				else reloadChangedFile(file, version, staticPaths(file.filepath))
			}
			else if (file.rel.endsWith('.imba')) compileChangedFile(file, version)
			else if (file.rel.endsWith('.css')) updateCssFile(file, version)
			else reloadChangedFile(file, version)
		}, 150))
	}

	function isCurrentChange(file, version) {
		return _watchVersion.get(file.rel) === version
	}

	function reloadChangedFile(file, version, paths = modulePaths(file.filepath)) {
		if (!isCurrentChange(file, version)) return
		clearError(file.rel)
		printStatus(file.rel, 'ok', null, { fadeAfter: 3500 })
		broadcast({ type: 'reload', file: file.rel, paths })
	}

	async function updateCssFile(file, version, paths = modulePaths(file.filepath)) {
		try {
			const css = existsSync(file.filepath) ? await Bun.file(file.filepath).text() : ''
			if (!isCurrentChange(file, version) || publishedCss.get(file.filepath) === css) return
			publishedCss.set(file.filepath, css)
			clearError(file.rel)
			printStatus(file.rel, 'ok', null, { fadeAfter: 3500 })
			broadcast({ type: 'css', file: file.rel, css, paths })
		} catch (error) {
			if (isCurrentChange(file, version)) reportError(file.rel, [error])
		}
	}

	async function compileChangedFile(file, version) {
		const { filepath, rel } = file

		try {
			if (!existsSync(filepath)) {
				if (!isCurrentChange(file, version)) return
				dropFileState(filepath)
				clearError(rel)
				return
			}

			const out = await compileFile(filepath)

			if (!isCurrentChange(file, version)) return
			if (out.missing) {
				clearError(rel)
				return
			}

			if (out.errors?.length) {
				reportError(rel, out.errors)
				return
			}

			const success = await markSuccess(rel)
			if (!isCurrentChange(file, version)) return

			// No change at all — skip
			if (out.changeType === 'none') return

			if (!success.printed && !success.showedNext && !success.active) printStatus(rel, 'ok', null, { fadeAfter: 3500 })
			_published.set(path.resolve(filepath), out)
			// Bootstrapping the entrypoint again repeats mounts and subscriptions.
			const paths = modulePaths(filepath)
			if (out.changeType === 'css') broadcast({ type: 'css', file: rel, paths, styleId: out.styleId, css: out.css })
			else if (path.resolve(filepath) === path.resolve(entrypoint)) broadcast({ type: 'reload', file: rel, paths })
			else broadcast({ type: 'update', file: rel, paths, contextChanged: out.contextChanged })
		} catch(e) {
			if (!isCurrentChange(file, version)) return
			if (isMissingFileError(e)) {
				dropFileState(filepath)
				clearError(rel)
				return
			}
			reportError(rel, [{ message: e.message, snippet: e.stack || e.message }])
		}
	}

	function observes(filepath) {
		return [...watchers.keys()].some(directory => within(directory, filepath))
	}

	function observe(directory) {
		directory = realpathSync(directory)
		if (observes(directory)) return
		const watcher = watch(directory, {recursive:true}, (_event, filename) => {
			if (filename) scheduleCompile(path.resolve(directory, String(filename)))
		})
		for (const [root, previous] of watchers) if (within(directory, root)) {
			previous.close()
			watchers.delete(root)
		}
		watchers.set(directory, watcher)
	}
	observe(srcRoot)
	if (staticDir && existsSync(staticDir)) observe(staticDir)

	// ── HTTP + WebSocket server ────────────────────────────────────────────────

	const server = bunServe({
		port,
		hostname: flags.hostname,
		development: true,

		fetch: async (req, server) => {
			const url = new URL(req.url)
			const errorResponse = (file, errors) => responseError(file, errors, [url.pathname])
			let pathname = url.pathname
			try {
			const response = await flags.fetch?.(req, server)
			if (response != null) return response
			if (!pathname.startsWith('/__bimba_vendor__/')) pathname = decodeURIComponent(pathname)

			// WebSocket upgrade for HMR
			if (pathname === '/__hmr__') {
				if (server.upgrade(req)) return undefined
			}

			if (pathname.startsWith('/__bimba_vendor__/')) {
				const specifier = vendorSpecifierFromPath(pathname)
				const file = 'vendor:' + (specifier || pathname)
				const directory = url.searchParams.get('dir') || process.cwd()
				if (!within(process.cwd(), directory) && ![...sources.roots.values()].some(root => within(root, directory))) return new Response('Not Found', {status:404})
				const bundled = specifier ? await bundleVendor(specifier, directory) : null
				if (bundled?.code) {
					await markSuccess(file)
					return new Response(bundled.code, { headers: { 'Content-Type': 'application/javascript' } })
				}

				return errorResponse(file, bundled?.errors || [`Could not bundle vendor module: ${specifier}`])
			}

			const mounted = pathname.startsWith('/__bimba_files__/')
			const sourceFile = mounted ? sources.resolve(pathname) || resources.resolve(pathname) : null
			if (mounted && !sourceFile) return new Response('Not Found', {status:404})
			if (!mounted && staticDir && isStaticIgnored(pathname)) return new Response('Not Found', {status:404})
			const localFile = () => sourceFile
				|| (staticDir && resolveFileCandidate(path.resolve(staticDir, '.' + pathname)))
				|| resolveFileCandidate(path.join(htmlDir, pathname))
				|| resolveFileCandidate('.' + pathname)
			const sourcePath = sourceFile || pathname
			const lastSegment = pathname.split('/').pop()
			const fallback = !mounted && (flags.fallback ? flags.fallback(pathname) : !lastSegment.includes('.'))
			const documentRoute = fallback && lastSegment.includes('.')
			const resource = resourceType(sourcePath)
			const moduleRequest = url.searchParams.has('import') || req.headers.get('sec-fetch-dest') === 'script'
			if (resource && !documentRoute && (moduleRequest || !sourcePath.endsWith('.html'))) {
				const filepath = localFile()
				const file = (resource === 'css' ? 'css:' : 'static:') + normalizeFile(filepath || pathname)
				if (!filepath) return new Response('Not Found', {status:404})
				try {
					rememberModuleUrl(filepath, url.pathname)
					if (resource === 'css' && !publishedCss.has(path.resolve(filepath))) publishedCss.set(path.resolve(filepath), await Bun.file(filepath).text())
					const response = !moduleRequest ? new Response(Bun.file(filepath), {headers:{'Cache-Control':'no-store'}})
						: resource === 'json' ? await serveJavaScriptFile(filepath, url.pathname)
						: new Response(resources.module(filepath, mounted ? url.pathname : resources.url(filepath)), {headers:{'Content-Type':'application/javascript'}})
					await markSuccess(file)
					return response
				} catch (error) {
					if (isMissingFileError(error)) {
						clearError(file)
						return new Response('Not Found', {status:404})
					}
					return errorResponse(file, [error])
				}
			}

			// HTML: index or any .html file
			if (pathname === '/' || sourcePath.endsWith('.html') || documentRoute) {
				return serveHtml(sourceFile || (pathname === '/' || documentRoute ? htmlPath : '.' + pathname))
			}

			// Imba files: compile on demand and serve as JS
			if (sourcePath.endsWith('.imba')) {
				const filepath = sourceFile || '.' + pathname
				rememberModuleUrl(filepath, url.pathname)
				const file = normalizeFile(pathname)
				try {
					const out = await compileFile(filepath)
					if (out.missing) {
						clearError(file)
						return new Response('Not Found', { status: 404 })
					}
					if (out.errors?.length) {
						return errorResponse(file, out.errors)
					}
					await markSuccess(file)
					return new Response(out.js, { headers: { 'Content-Type': 'application/javascript' } })
				} catch(e) {
					if (isMissingFileError(e)) {
						dropFileState(filepath)
						clearError(file)
						return new Response('Not Found', { status: 404 })
					}
					return errorResponse(file, [{ message: e.message, snippet: e.stack || e.message }])
				}
			}

			if (!pathname.startsWith('/node_modules/') && /\.(?:js|mjs|cjs)$/.test(sourcePath)) {
				const jsFile = localFile()
				if (jsFile) {
					const file = 'js:' + normalizeFile(jsFile)
					try {
						const response = await serveJavaScriptFile(jsFile, url.pathname)
						await markSuccess(file)
						return response
					} catch (error) {
						if (isMissingFileError(error)) {
							clearError(file)
							return new Response('Not Found', { status: 404 })
						}
						return errorResponse(file, [error])
					}
				}
			}

			// Local TypeScript modules: strip types and preserve ESM imports so
			// .imba files can import typed data/configuration during development.
			if (!pathname.startsWith('/node_modules/') && (sourcePath.endsWith('.ts') || sourcePath.endsWith('.tsx'))) {
				const tsFile = localFile()
				if (tsFile) {
					rememberModuleUrl(tsFile, url.pathname)
					const file = 'ts:' + normalizeFile(tsFile)
					try {
						const response = await serveTypeScriptFile(tsFile)
						await markSuccess(file)
						return response
					} catch (error) {
						if (isMissingFileError(error)) {
							clearError(file)
							return new Response('Not Found', { status: 404 })
						}
						return errorResponse(file, [error])
					}
				}
			}

			// Direct node_modules URLs (from user import maps or explicit imports)
			// are bundled through Bun too, so browser/cjs/exports handling stays
			// in one place.
			if (pathname.startsWith('/node_modules/')) {
				const resolved = resolveFileCandidate('.' + pathname)
				if (resolved?.endsWith('.imba')) {
					rememberModuleUrl(resolved, url.pathname)
					const out = await compileFile(resolved)
					const file = normalizeFile(resolved)
					if (out.missing) {
						clearError(file)
						return new Response('Not Found', { status: 404 })
					}
					if (out.errors?.length) {
						return errorResponse(file, out.errors)
					}
					await markSuccess(file)
					return new Response(out.js, { headers: { 'Content-Type': 'application/javascript' } })
				}

				if (resolved) {
					const file = 'vendor:' + normalizeFile(pathname)
					const bundled = await bundleVendor(path.resolve(resolved))
					if (bundled?.code) {
						await markSuccess(file)
						return new Response(bundled.code, { headers: { 'Content-Type': 'application/javascript' } })
					}
					return errorResponse(file, bundled?.errors || [`Could not bundle ${pathname}`])
				}
			}

			if (mounted) return new Response('Not Found', {status:404})

			// Static files: check explicit --static dir first, then htmlDir, then root
			try {
				if (staticDir) {
					const inStaticPath = path.resolve(staticDir, '.' + pathname)
					if (inStaticPath.startsWith(staticDir + path.sep)) {
						const rel = path.relative(staticDir, inStaticPath)
						if (!isStaticIgnored(rel)) {
							const inStatic = Bun.file(inStaticPath)
							if (await inStatic.exists()) {
								await markSuccess('static:' + normalizeFile(inStaticPath))
								return new Response(inStatic)
							}
						} else {
							return new Response('Not Found', { status: 404 })
						}
					}
				}
				const inHtmlDirPath = path.join(htmlDir, pathname)
				const inHtmlDir = Bun.file(inHtmlDirPath)
				if (await inHtmlDir.exists()) {
					await markSuccess('static:' + normalizeFile(inHtmlDirPath))
					return new Response(inHtmlDir)
				}
				const inRootPath = '.' + pathname
				const inRoot = Bun.file(inRootPath)
				if (await inRoot.exists()) {
					await markSuccess('static:' + normalizeFile(inRootPath))
					return new Response(inRoot)
				}
			} catch (error) {
				if (!isMissingFileError(error)) return errorResponse('static:' + normalizeFile(pathname), [error])
			}

			// Try extensions for extensionless paths (e.g. node_modules imports)
			if (!lastSegment.includes('.')) {
				// Try .imba first (compile on the fly), then TypeScript and JavaScript.
				const imbaPath = '.' + pathname + '.imba'
				if (existsSync(imbaPath)) {
					rememberModuleUrl(imbaPath, pathname)
					const out = await compileFile(imbaPath)
					const file = normalizeFile(imbaPath)
					if (out.missing) {
						clearError(file)
						return new Response('Not Found', { status: 404 })
					}
					if (out.errors?.length) {
						return errorResponse(file, out.errors)
					}
					await markSuccess(file)
					return new Response(out.js, { headers: { 'Content-Type': 'application/javascript' } })
				}
				for (const ext of ['.ts', '.tsx', '.js', '.mjs', '.cjs']) {
					const withExt = '.' + pathname + ext
					if (existsSync(withExt)) {
						rememberModuleUrl(withExt, pathname)
						const typed = ext === '.ts' || ext === '.tsx'
						const file = (typed ? 'ts:' : 'js:') + normalizeFile(withExt)
						try {
							const response = typed
								? await serveTypeScriptFile(withExt)
								: await serveJavaScriptFile(withExt, url.pathname)
							await markSuccess(file)
							return response
						} catch (error) {
							if (isMissingFileError(error)) {
								clearError(file)
								return new Response('Not Found', { status: 404 })
							}
							return errorResponse(file, [error])
						}
					}
				}
			}

			if (fallback) return serveHtml(htmlPath)

			return new Response('Not Found', { status: 404 })
			} catch (error) {
				const file = 'server:' + normalizeFile(pathname || req.url)
				if (isMissingFileError(error)) {
					clearError(file)
					return new Response('Not Found', { status: 404 })
				}
				return errorResponse(file, [error])
			}
		},

		websocket: {
			open:    ws => {
				sockets.add(ws)
				const items = Array.from(_activeErrors.values(), ({file, paths, time, payload}) => ({file, paths, time, errors:payload}))
				ws.send(JSON.stringify({type:'diagnostics', items}))
			},
			close:   ws => { sockets.delete(ws) },
			message: () => {},
		},
	})

	server.moduleUrl = (filepath, root = process.cwd()) => {
		const address = sources.mount(filepath, root)
		if (!observes(realpathSync(filepath))) observe(root)
		return address
	}

	const stop = server.stop.bind(server)
	server.stop = closeActiveConnections => {
		for (const watcher of watchers.values()) watcher.close()
		watchers.clear()
		sources.roots.clear()
		for (const timer of _debounce.values()) clearTimeout(timer)
		_debounce.clear()
		clearTimeout(_statusTimer)
		return stop(closeActiveConnections)
	}
	console.log(theme.folder('──────────────────────────────────────────────────────────────────────'))
	console.log(theme.start('Dev server running at ') + theme.success(server.url.toString()))
	console.log(theme.folder('──────────────────────────────────────────────────────────────────────'))
	return server
}
