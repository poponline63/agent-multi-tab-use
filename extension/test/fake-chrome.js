// A small in-memory Chrome (windows, tabs, tab groups, storage, extension incognito
// permission) for testing background.js and hub-client.js without a browser.
// Windows can be normal or Incognito; tabs.create() without windowId goes to the
// last-focused window just like Chrome does. The worker can be booted as the
// normal context or as the separate Incognito context (Chrome's "split" mode).
export function makeFakeChrome({
	local = {},
	inIncognitoContext = false,
	incognitoAllowed = false,
	initialWindows = null,
	manifest = { version: "test", incognito: "split" },
} = {}) {
	const store = { local: structuredClone(local), session: {} };
	const tabs = new Map();
	const groups = new Map();
	const windows = new Map();
	const seed = initialWindows ?? [{ id: 1, type: "normal", incognito: false, focused: true, state: "normal" }];
	for (const w of seed)
		windows.set(w.id, { id: w.id, type: w.type ?? "normal", incognito: w.incognito === true, focused: false, state: "normal" });
	let focusedWindowId = (seed.find((w) => w.focused) ?? seed[0])?.id ?? 1;
	for (const w of windows.values()) w.focused = w.id === focusedWindowId;
	let nextWindowId = Math.max(0, ...windows.keys()) + 1;
	let nextTabId = 1;
	let nextGroupId = 100;
	let incognitoPermission = incognitoAllowed;
	const listeners = () => ({ fns: [], addListener(fn) { this.fns.push(fn); } });
	const windowFocus = listeners();
	const windowCreated = listeners();
	const windowRemoved = listeners();
	const hang = new Set(); // tab ids whose close never finishes (a "Leave site?" prompt)
	const saved = []; // Like Chrome 126+: a group whose last tab is closed is kept as a saved group (a chip
	// the user must delete by hand); a group emptied by ungrouping just goes away.
	const prune = (closing = false) => {
		for (const [id, g] of [...groups]) {
			if ([...tabs.values()].some((t) => t.groupId === id)) continue;
			if (closing && g.title) saved.push(g.title);
			groups.delete(id);
		}
	};
	const storageArea = (area) => ({
		get: async (keys) => {
			if (typeof keys === "string") return keys in store[area] ? { [keys]: structuredClone(store[area][keys]) } : {};
			if (Array.isArray(keys)) return Object.fromEntries(keys.filter((k) => k in store[area]).map((k) => [k, structuredClone(store[area][k])]));
			return { ...keys, ...Object.fromEntries(Object.keys(keys ?? {}).filter((k) => k in store[area]).map((k) => [k, structuredClone(store[area][k])])) };
		},
		set: async (patch) => void Object.assign(store[area], structuredClone(patch)),
		remove: async (keys) => [keys].flat().forEach((k) => delete store[area][k]),
	});
	const debuggerLog = { attach: [], detach: [], send: [] };
	const makeTab = (url, active, windowId) => {
		const win = windows.get(windowId);
		if (!win) throw new Error(`No window with id: ${windowId}.`);
		const tab = { id: nextTabId++, url, title: "", active, windowId, incognito: win.incognito === true, pinned: false, groupId: -1, discarded: false, status: "complete" };
		tabs.set(tab.id, tab);
		return tab;
	};
	const chrome = {
		runtime: { id: "test", getManifest: () => ({ ...manifest }), reload() {}, openOptionsPage() {}, onStartup: listeners(), onInstalled: listeners() },
		extension: { inIncognitoContext, isAllowedIncognitoAccess: async () => incognitoPermission },
		storage: { local: storageArea("local"), session: storageArea("session"), onChanged: listeners() },
		alarms: { create() {}, onAlarm: listeners() },
		action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, onClicked: listeners() },
		scripting: { executeScript: async () => [] },
		webNavigation: { onCreatedNavigationTarget: listeners(), onCommitted: listeners() },
		debugger: {
			getTargets: async () => [],
			attach: async ({ tabId }) => { debuggerLog.attach.push(tabId); },
			detach: async ({ tabId }) => { debuggerLog.detach.push(tabId); },
			sendCommand: async (target, method, params) => { debuggerLog.send.push({ target, method, params }); return {}; },
			onEvent: listeners(),
			onDetach: listeners(),
		},
		windows: {
			WINDOW_ID_NONE: -1,
			getAll: async ({ windowTypes } = {}) => [...windows.values()].filter((w) => !windowTypes || windowTypes.includes(w.type)).map((w) => ({ ...w })),
			get: async (id) => {
				if (!windows.has(id)) throw new Error(`No window with id: ${id}.`);
				return { ...windows.get(id) };
			},
			getLastFocused: async ({ windowTypes } = {}) => {
				const win = windows.get(focusedWindowId);
				if (!win || (windowTypes && !windowTypes.includes(win.type))) throw new Error("No last focused window.");
				return { ...win };
			},
			create: async ({ incognito = false, focused = true, url } = {}) => {
				const id = nextWindowId++;
				const win = { id, type: "normal", incognito: incognito === true, focused: false, state: "normal" };
				windows.set(id, win);
				const tab = makeTab(url ?? "about:blank", true, id);
				for (const fn of windowCreated.fns) fn(win);
				if (focused) setFocusedWindow(id);
				return { ...win, tabs: [{ ...tab }] };
			},
			remove: async (id) => {
				if (!windows.has(id)) throw new Error(`No window with id: ${id}.`);
				for (const [tabId, tab] of [...tabs]) if (tab.windowId === id) tabs.delete(tabId);
				windows.delete(id);
				if (focusedWindowId === id) focusedWindowId = windows.keys().next().value ?? -1;
				for (const fn of windowRemoved.fns) fn(id);
				prune(true);
			},
			onFocusChanged: windowFocus,
			onCreated: windowCreated,
			onRemoved: windowRemoved,
		},
		tabs: {
			onCreated: listeners(), onUpdated: listeners(), onRemoved: listeners(), onActivated: listeners(),
			create: async ({ url, active = false, windowId }) => {
				// Like Chrome: an omitted windowId means "the current (last-focused) window".
				const targetWindowId = windowId ?? focusedWindowId;
				return { ...makeTab(url, active, targetWindowId) };
			},
			get: async (id) => {
				if (!tabs.has(id)) throw new Error(`No tab with id: ${id}.`);
				return { ...tabs.get(id) };
			},
			query: async (q = {}) => [...tabs.values()].filter((t) => (q.groupId === undefined || t.groupId === q.groupId) && (q.windowId === undefined || t.windowId === q.windowId)).map((t) => ({ ...t })),
			update: async (id, props = {}) => {
				const tab = tabs.get(id);
				if (!tab) throw new Error(`No tab with id: ${id}.`);
				Object.assign(tab, props);
				return { ...tab };
			},
			reload: async () => {},
			remove: (id) => {
				if (hang.has(id)) return new Promise(() => {});
				for (const i of [id].flat()) tabs.delete(i);
				prune(true);
				return Promise.resolve();
			},
			group: async ({ tabIds, groupId, createProperties }) => {
				const ids = [tabIds].flat();
				let gid = groupId;
				if (gid === undefined) {
					const winId = createProperties?.windowId ?? tabs.get(ids[0]).windowId;
					gid = nextGroupId++;
					groups.set(gid, { id: gid, title: "", color: "grey", windowId: winId, collapsed: false });
				}
				if (!groups.has(gid)) throw new Error(`No group with id: ${gid}.`);
				for (const id of ids) {
					const tab = tabs.get(id);
					if (tab.windowId !== groups.get(gid).windowId) throw new Error("Cannot group tabs from different windows.");
					tab.groupId = gid;
				}
				prune();
				return gid;
			},
			ungroup: async (tabIds) => {
				for (const id of [tabIds].flat()) if (tabs.has(id)) tabs.get(id).groupId = -1;
				prune();
			},
		},
		tabGroups: {
			// Like Chrome, "title" is a pattern; the extension must not rely on it being exact.
			query: async (q = {}) => [...groups.values()].filter((g) => (q.windowId === undefined || g.windowId === q.windowId) && (q.title === undefined || g.title.includes(q.title.replace(/\*/g, "")))).map((g) => ({ ...g })),
			update: async (id, props) => Object.assign(groups.get(id), props),
			get: async (id) => ({ ...groups.get(id) }),
		},
	};
	const addWindow = ({ id, incognito = false, type = "normal", focused = false } = {}) => {
		const win = { id, type, incognito, focused: false, state: "normal" };
		windows.set(id, win);
		if (focused) setFocusedWindow(id);
		return win;
	};
	const setFocusedWindow = (id) => {
		if (!windows.has(id)) throw new Error(`No window with id: ${id}.`);
		focusedWindowId = id;
		for (const win of windows.values()) win.focused = win.id === id;
		for (const fn of windowFocus.fns) fn(id);
	};
	const removeWindow = (id) => {
		for (const [tabId, tab] of [...tabs]) if (tab.windowId === id) tabs.delete(tabId);
		windows.delete(id);
		if (focusedWindowId === id) focusedWindowId = windows.keys().next().value ?? -1;
	};
	const setIncognitoAllowed = (value) => { incognitoPermission = value === true; };
	return { chrome, store, tabs, groups, windows, hang, saved, debuggerLog, addWindow, setFocusedWindow, removeWindow, setIncognitoAllowed };
}
