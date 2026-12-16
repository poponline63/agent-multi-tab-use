// A small in-memory Chrome (windows, tabs, tab groups, storage) for testing
// background.js and hub-client.js without a browser. Only what the extension calls
// is modelled. Windows can be normal or incognito (Chrome's "spanning" extension
// mode), and tabs.create() without windowId goes to the last-focused window just
// like Chrome does, so the incognito guard is tested against the real failure mode.
export function makeFakeChrome({ local = {} } = {}) {
	const store = { local: structuredClone(local), session: {} };
	const tabs = new Map();
	const groups = new Map();
	const windows = new Map([[1, { id: 1, type: "normal", incognito: false, focused: true, state: "normal" }]]);
	let focusedWindowId = 1;
	let nextTabId = 1;
	let nextGroupId = 100;
	const listeners = () => ({ fns: [], addListener(fn) { this.fns.push(fn); } });
	const windowFocus = listeners();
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
	const chrome = {
		runtime: { id: "test", getManifest: () => ({ version: "test" }), reload() {}, openOptionsPage() {}, onStartup: listeners(), onInstalled: listeners() },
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
			onFocusChanged: windowFocus,
			onCreated: listeners(),
			onRemoved: listeners(),
		},
		tabs: {
			onCreated: listeners(), onUpdated: listeners(), onRemoved: listeners(), onActivated: listeners(),
			create: async ({ url, active = false, windowId }) => {
				// Like Chrome: an omitted windowId means "the current (last-focused) window",
				// which can be Riley's incognito window when the extension is in spanning mode.
				const targetWindowId = windowId ?? focusedWindowId;
				const win = windows.get(targetWindowId);
				if (!win) throw new Error(`No window with id: ${targetWindowId}.`);
				const tab = { id: nextTabId++, url, title: "", active, windowId: targetWindowId, incognito: win.incognito === true, pinned: false, groupId: -1, discarded: false, status: "complete" };
				tabs.set(tab.id, tab);
				return { ...tab };
			},
			get: async (id) => {
				if (!tabs.has(id)) throw new Error(`No tab with id: ${id}.`);
				return { ...tabs.get(id) };
			},
			query: async (q = {}) => [...tabs.values()].filter((t) => (q.groupId === undefined || t.groupId === q.groupId) && (q.windowId === undefined || t.windowId === q.windowId)).map((t) => ({ ...t })),
			update: async (id) => ({ ...tabs.get(id) }),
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
		windows.delete(id);
		if (focusedWindowId === id) focusedWindowId = windows.keys().next().value ?? -1;
	};
	return { chrome, store, tabs, groups, windows, hang, saved, debuggerLog, addWindow, setFocusedWindow, removeWindow };
}
