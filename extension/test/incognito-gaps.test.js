// Fills the coverage gaps left by 1.7.3 (agents never use Incognito/private or non-normal
// Chrome windows) and 1.7.4 (opt-in Incognito toggle, OFF by default, split contexts kept
// apart). Everything runs against the in-memory fake Chrome: no browser, no hub, no network.
// A test marked skip documents a real bug that this test suite found; it is listed in the PR
// and left for a behaviour fix. Run: bun extension/test/incognito-gaps.test.js
import { join } from "node:path";
import { makeFakeChrome } from "./fake-chrome.js";

const dir = join(import.meta.dir, "..");
const extensionCode = (await Bun.file(join(dir, "hub-client.js")).text()) + "\n" + (await Bun.file(join(dir, "background.js")).text());
const sleep = (ms) => Bun.sleep(ms);

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
test.skip = (name, reason, fn) => tests.push({ name, fn, skip: reason });
function check(cond, msg) {
	if (!cond) throw new Error(msg);
}

// Boots background.js + hub-client.js the way Chrome's importScripts shares one global scope.
// "before" runs on the fake Chrome before the worker starts (to seed tabs or session state).
// Every hub message is captured in "sent" instead of going over a socket.
async function boot(local = {}, opts = {}, { before, wsOpen = false } = {}) {
	const fake = makeFakeChrome({ local, ...opts });
	if (before) await before(fake);
	globalThis.chrome = fake.chrome;
	globalThis.importScripts = () => {};
	const sockets = [];
	globalThis.WebSocket = class {
		constructor(url) {
			this.url = url;
			this.readyState = wsOpen ? 1 : 3;
			this.closed = false;
			sockets.push(this);
		}
		send() {}
		close() {
			this.closed = true;
			this.readyState = 3;
		}
	};
	globalThis.WebSocket.OPEN = 1;
	globalThis.WebSocket.CONNECTING = 0;
	(0, eval)(extensionCode);
	await ready;
	const sent = [];
	hubSend = (msg) => sent.push(msg);
	await sleep(10);
	return { fake, sent, sockets };
}
const refusal = (promise) => promise.then(() => "", (err) => String(err?.message ?? err));
const openLane = (port) => {
	const lane = { port, open: true };
	lanes.set(port, lane);
	return lane;
};
const fireStorageChange = (changes) => {
	for (const fn of chrome.storage.onChanged.fns) fn(changes, "local");
};

// ---- 1.7.3: non-normal windows (popup / app) are treated like Incognito ----

test("a tab in a popup or app window is never attached, driven, grouped, activated or closed", async () => {
	const { fake } = await boot({});
	fake.addWindow({ id: 7, type: "popup" });
	fake.addWindow({ id: 8, type: "app" });
	const lane = openLane(9224);
	for (const windowId of [7, 8]) {
		const tab = await chrome.tabs.create({ url: `https://window-${windowId}.example`, windowId });
		for (const msg of [
			{ op: "attach", tabId: tab.id },
			{ op: "send", tabId: tab.id, method: "Runtime.evaluate", params: { expression: "1" } },
			{ op: "group", tabIds: [tab.id] },
			{ op: "activateTab", tabId: tab.id },
			{ op: "removeTab", tabId: tab.id },
		]) {
			const err = await refusal(runRpc(lane, msg));
			check(/Refused:.*non-normal Chrome window/.test(err), `${msg.op} on a tab in a ${fake.windows.get(windowId).type} window should be refused, got "${err}"`);
		}
		check(fake.tabs.has(tab.id) && fake.tabs.get(tab.id).groupId === -1, "the tab is left open and ungrouped");
		check(!fake.debuggerLog.attach.includes(tab.id) && !fake.debuggerLog.send.some((c) => c.target.tabId === tab.id), "the debugger never touched it");
	}
});

test("with a popup window focused, createTab still opens in the normal window", async () => {
	const { fake } = await boot({}, { initialWindows: [{ id: 1 }, { id: 7, type: "popup", focused: true }] });
	const created = await runRpc(openLane(9224), { op: "createTab", url: "https://work.example" });
	check(created.tab.windowId === 1, `expected window 1, got ${created.tab.windowId}`);
	check(![...fake.tabs.values()].some((t) => t.windowId === 7), "nothing opened in the popup window");
});

test("with only popup/app windows open, createTab refuses and creates nothing", async () => {
	const { fake } = await boot({}, { initialWindows: [{ id: 7, type: "popup", focused: true }, { id: 8, type: "app" }] });
	const err = await refusal(runRpc(openLane(9224), { op: "createTab", url: "https://x.example" }));
	check(/Refused: no normal Chrome window is open/.test(err), `got "${err}"`);
	check(fake.tabs.size === 0, "no tab was created");
});

// ---- 1.7.3: the main normal window is remembered, never an Incognito one ----

test("createTab keeps using the last focused normal window after the user focuses an Incognito window", async () => {
	const { fake } = await boot({}, { initialWindows: [{ id: 1, focused: true }, { id: 3 }] });
	fake.addWindow({ id: 2, incognito: true });
	fake.setFocusedWindow(3);
	await sleep(5);
	fake.setFocusedWindow(2);
	await sleep(5);
	const created = await runRpc(openLane(9224), { op: "createTab", url: "https://work.example" });
	check(created.tab.windowId === 3 && created.tab.incognito === false, `expected normal window 3, got window ${created.tab.windowId}`);
	check(fake.store.session.mainWindowId === 3, `remembered main window should stay 3, got ${fake.store.session.mainWindowId}`);
});

test("with no remembered normal window, createTab picks the normal window that already holds agent tabs", async () => {
	const { fake } = await boot({}, { initialWindows: [{ id: 1 }, { id: 3 }, { id: 2, incognito: true, focused: true }] });
	const agentTab = await chrome.tabs.create({ url: "https://agent.example", windowId: 3 });
	claims.set(agentTab.id, 9224);
	const created = await runRpc(openLane(9224), { op: "createTab", url: "https://more.example" });
	check(created.tab.windowId === 3, `expected window 3 (holds the agent's tab), got ${created.tab.windowId}`);
	check(fake.store.session.mainWindowId === 3, "the picked window is remembered");
});

test("createTab retries once when the chosen window closed in between, and does not retry other errors", async () => {
	await boot({});
	const realCreate = chrome.tabs.create;
	let calls = 0;
	chrome.tabs.create = async (props) => {
		if (calls++ === 0) throw new Error("No window with id: 1.");
		return realCreate(props);
	};
	const created = await runRpc(openLane(9224), { op: "createTab", url: "https://retry.example" });
	check(calls === 2 && created.tab.windowId === 1, `expected one retry into window 1 (calls ${calls})`);
	calls = 0;
	chrome.tabs.create = async () => {
		calls++;
		throw new Error("boom");
	};
	const err = await refusal(runRpc(lanes.get(9224), { op: "createTab", url: "https://boom.example" }));
	check(err === "boom" && calls === 1, `other errors are not retried (calls ${calls}, "${err}")`);
});

// ---- 1.7.3: restored state, Chrome events and spawned tabs stay in the normal context ----

test("after a worker restart, saved claims on Incognito or popup-window tabs are not restored", async () => {
	const ids = {};
	await boot(
		{ ports: [9224], leases: { 9224: { agent: "a", group: "A", since: 1 } } },
		{ initialWindows: [{ id: 1, focused: true }, { id: 2, incognito: true }, { id: 7, type: "popup" }] },
		{
			before: async (fake) => {
				for (const [key, windowId] of [["normal", 1], ["private", 2], ["popup", 7]])
					ids[key] = (await fake.chrome.tabs.create({ url: `https://${key}.example`, windowId })).id;
				const all = Object.values(ids);
				await fake.chrome.storage.session.set({ tabState: { claims: all.map((id) => [id, 9224]), created: all.map((id) => [id, 9224]), seen: all } });
			},
		},
	);
	check(claims.get(ids.normal) === 9224 && createdTabs.get(ids.normal) === 9224 && seenTabs.has(ids.normal), "the normal tab's claim is restored");
	for (const key of ["private", "popup"])
		check(!claims.has(ids[key]) && !createdTabs.has(ids[key]) && !seenTabs.has(ids[key]), `the ${key} tab's saved claim is dropped`);
});

test("Chrome events about the user's Incognito tabs never reach agents", async () => {
	const { fake, sent } = await boot({});
	fake.addWindow({ id: 2, incognito: true });
	openLane(9224);
	const priv = await chrome.tabs.create({ url: "https://private-event.example", windowId: 2 });
	const norm = await chrome.tabs.create({ url: "https://normal-event.example", windowId: 1 });
	for (const tab of [priv, norm]) {
		for (const fn of chrome.tabs.onCreated.fns) await fn({ ...fake.tabs.get(tab.id) });
		for (const fn of chrome.tabs.onUpdated.fns) await fn(tab.id, { status: "complete" }, { ...fake.tabs.get(tab.id) });
	}
	await sleep(5);
	const laneMsgs = sent.filter((m) => m.t === "lane").map((m) => m.msg);
	check(laneMsgs.some((m) => m.tab?.tabId === norm.id), "control: the user's normal tab is shared (shareTabs on)");
	check(!laneMsgs.some((m) => m.tab?.tabId === priv.id) && !JSON.stringify(sent).includes("private-event"), "no tabCreated/tabUpdated for the Incognito tab");
});

test(
	"a user's tab in a popup/app window is not announced to agents on tabs.onUpdated",
	async () => {
		const { fake, sent } = await boot({});
		fake.addWindow({ id: 7, type: "popup" });
		openLane(9224);
		const pop = await chrome.tabs.create({ url: "https://popup-event.example", windowId: 7 });
		const norm = await chrome.tabs.create({ url: "https://normal-update.example", windowId: 1 });
		for (const tab of [pop, norm])
			for (const fn of chrome.tabs.onUpdated.fns) await fn(tab.id, { status: "complete" }, { ...fake.tabs.get(tab.id) });
		await sleep(5);
		check(sent.some((m) => m.t === "lane" && m.msg?.t === "tabUpdated" && m.msg.tab?.tabId === norm.id), "control: the user's normal-window tab update is still shared");
		check(!JSON.stringify(sent).includes("popup-event"), "the popup-window tab was announced to an agent");
	},
);

test("a tab spawned from an agent's tab is adopted only when it lands in a normal window", async () => {
	const { fake } = await boot({});
	fake.addWindow({ id: 2, incognito: true });
	fake.addWindow({ id: 7, type: "popup" });
	openLane(9224);
	const source = await chrome.tabs.create({ url: "https://agent.example", windowId: 1 });
	claims.set(source.id, 9224);
	const spawned = {};
	for (const [key, windowId] of [["normal", 1], ["private", 2], ["popup", 7]]) {
		spawned[key] = (await chrome.tabs.create({ url: `https://spawned-${key}.example`, windowId })).id;
		for (const fn of chrome.webNavigation.onCreatedNavigationTarget.fns) fn({ sourceTabId: source.id, tabId: spawned[key] });
	}
	await sleep(10);
	check(claims.get(spawned.normal) === 9224 && createdTabs.get(spawned.normal) === 9224, "control: a normal-window spawned tab joins the agent");
	check(!claims.has(spawned.private) && !createdTabs.has(spawned.private), "an Incognito spawned tab is not adopted");
	check(!claims.has(spawned.popup) && !createdTabs.has(spawned.popup), "a popup-window spawned tab is not adopted");
});

test("ungroup and activateTab on an Incognito tab are refused, even if a stale claim points at it", async () => {
	const { fake } = await boot({});
	fake.addWindow({ id: 2, incognito: true });
	const lane = openLane(9224);
	const priv = await chrome.tabs.create({ url: "https://private.example", windowId: 2 });
	claims.set(priv.id, 9224);
	const ungroupErr = await refusal(runRpc(lane, { op: "ungroup", tabIds: [priv.id] }));
	check(/Refused:.*Incognito\/private/.test(ungroupErr), `ungroup: got "${ungroupErr}"`);
	const activateErr = await refusal(runRpc(lane, { op: "activateTab", tabId: priv.id }));
	check(/Refused:.*Incognito\/private/.test(activateErr), `activateTab: got "${activateErr}"`);
});

test("dedupeGroups never merges tab groups inside an Incognito window", async () => {
	const { fake } = await boot({});
	fake.addWindow({ id: 2, incognito: true });
	const groupIds = [];
	for (const url of ["https://p1.example", "https://p2.example"]) {
		const tab = await chrome.tabs.create({ url, windowId: 2 });
		const gid = await chrome.tabs.group({ tabIds: [tab.id], createProperties: { windowId: 2 } });
		await chrome.tabGroups.update(gid, { title: "Agents" });
		groupIds.push(gid);
	}
	await dedupeGroups();
	check(groupIds.every((gid) => fake.groups.has(gid)), "both Incognito groups are left as they were");
});

// ---- 1.7.4: the Incognito worker and the user's toggle ----

test("the Incognito worker always allows detach (cleanup) while the toggle is OFF, but refuses driving", async () => {
	const { fake } = await boot(
		{ allowIncognito: false },
		{ inIncognitoContext: true, incognitoAllowed: true, initialWindows: [{ id: 2, incognito: true, focused: true }] },
	);
	const lane = openLane(9241);
	const tab = await chrome.tabs.create({ url: "https://private.example", windowId: 2 });
	owners.set(tab.id, new Set([9241]));
	const detachErr = await refusal(runRpc(lane, { op: "detach", tabId: tab.id }));
	check(detachErr === "" && fake.debuggerLog.detach.includes(tab.id) && !owners.has(tab.id), `detach should run (got "${detachErr}")`);
	const attachErr = await refusal(runRpc(lane, { op: "attach", tabId: tab.id }));
	check(/Refused: Incognito use is turned off/.test(attachErr), `attach should be refused (got "${attachErr}")`);
});

test("the Incognito worker refuses work and stays off the hub when Chrome withdrew its Incognito permission", async () => {
	const { fake, sockets } = await boot(
		{ allowIncognito: true, ports: [9241], leases: { 9241: { agent: "inc", group: "Inc", since: 1, context: "incognito" } } },
		{ inIncognitoContext: true, incognitoAllowed: false, initialWindows: [{ id: 2, incognito: true, focused: true }] },
	);
	const err = await refusal(runRpc(openLane(9241), { op: "createTab", url: "https://inc.example" }));
	check(/Refused: Incognito use is turned off or Chrome has not allowed/.test(err) && fake.tabs.size === 0, `got "${err}"`);
	check(sockets.length === 0, "no hub connection from the Incognito worker");
});

test("turning the toggle OFF disconnects the Incognito worker and hands its tabs back; ON reconnects it", async () => {
	const { fake, sockets } = await boot(
		{ allowIncognito: true, ports: [9240], leases: { 9240: { agent: "inc", group: "Inc", since: 1, context: "incognito" } } },
		{ inIncognitoContext: true, incognitoAllowed: true, initialWindows: [{ id: 2, incognito: true, focused: true }] },
		{ wsOpen: true },
	);
	check(sockets.length === 1 && sockets[0].url.includes("context=incognito"), `the Incognito worker connected first (${sockets.length})`);
	const lane = openLane(9240);
	const created = await runRpc(lane, { op: "createTab", url: "https://inc-work.example" });
	check(claims.get(created.tab.tabId) === 9240, "control: the lane owns its tab");
	await chrome.storage.local.set({ allowIncognito: false });
	fireStorageChange({ allowIncognito: { oldValue: true, newValue: false } });
	await sleep(20);
	check(sockets[0].closed && hub.ws === null, "the hub socket is closed and not replaced");
	check(claims.size === 0 && !lane.open, "the Incognito tabs are released and lanes closed");
	check(fake.tabs.has(created.tab.tabId), "the tab itself is handed back, not closed");
	await chrome.storage.local.set({ allowIncognito: true });
	fireStorageChange({ allowIncognito: { oldValue: false, newValue: true } });
	await sleep(20);
	check(sockets.length === 2 && sockets[1].url.includes("context=incognito") && hub.ws === sockets[1], "turning it back ON reconnects");
});

test("changing the Incognito toggle never disconnects the normal worker", async () => {
	const { sockets } = await boot({ allowIncognito: true }, { incognitoAllowed: true }, { wsOpen: true });
	check(sockets.length === 1 && sockets[0].url.includes("context=normal"), "control: the normal worker connected");
	await chrome.storage.local.set({ allowIncognito: false });
	fireStorageChange({ allowIncognito: { oldValue: true, newValue: false } });
	await sleep(20);
	check(!sockets[0].closed && hub.ws === sockets[0], "the normal worker stays connected");
});

test("release closes the hub-opened Incognito window only when it holds nothing but a blank tab", async () => {
	const incLocal = () => ({ allowIncognito: true, ports: [9242], leases: { 9242: { agent: "inc", group: "Inc", since: 1, context: "incognito" } }, amtuIncognitoWindowId: 5 });
	const incOpts = { inIncognitoContext: true, incognitoAllowed: true, initialWindows: [{ id: 5, incognito: true, focused: true }, { id: 6, incognito: true }] };
	let { fake } = await boot(incLocal(), incOpts);
	await chrome.tabs.create({ url: "about:blank", windowId: 5 });
	await hubOps.release({ agent: "inc", all: true });
	check(!fake.windows.has(5) && fake.windows.has(6) && fake.store.local.amtuIncognitoWindowId === undefined, "the idle blank window AMTU opened is closed and forgotten");

	({ fake } = await boot(incLocal(), incOpts));
	await chrome.tabs.create({ url: "about:blank", windowId: 5 });
	const userTab = await chrome.tabs.create({ url: "https://users-own-private.example", windowId: 5 });
	await hubOps.release({ agent: "inc", all: true });
	check(fake.windows.has(5) && fake.tabs.has(userTab.id), "a window with the user's own page in it stays open");
});

test("release with incognito:true/false only gives back ports of that context", async () => {
	const { fake } = await boot({ allowIncognito: true }, { incognitoAllowed: true });
	const normal = await hubOps.claim({ agent: "dual", group: "Work" });
	const inc = await hubOps.claim({ agent: "dual", group: "Work Inc", incognito: true });
	const r1 = await hubOps.release({ agent: "dual", all: true, incognito: false });
	check(r1.released.join() === String(normal.port) && fake.store.local.leases[inc.port]?.context === "incognito", `incognito:false released ${r1.released}`);
	const normal2 = await hubOps.claim({ agent: "dual", group: "Work" });
	const r2 = await hubOps.release({ agent: "dual", ports: [normal2.port, inc.port], incognito: true });
	check(r2.released.join() === String(inc.port) && fake.store.local.leases[normal2.port]?.context === "normal", `incognito:true released ${r2.released}`);
});

test("an agent's normal and Incognito claims keep their own group and port when claimed again", async () => {
	await boot({ allowIncognito: true }, { incognitoAllowed: true });
	const normal = await hubOps.claim({ agent: "dual", group: "Work" });
	const inc = await hubOps.claim({ agent: "dual", incognito: true });
	check(inc.group !== "Work", `an Incognito claim with no group must not take the normal lane's group (got "${inc.group}")`);
	const incAgain = await hubOps.claim({ agent: "dual", incognito: true });
	check(incAgain.port === inc.port && incAgain.context === "incognito", `Incognito re-claim keeps port ${inc.port} (got ${incAgain.port})`);
	const normalAgain = await hubOps.claim({ agent: "dual" });
	check(normalAgain.port === normal.port && normalAgain.group === "Work" && normalAgain.context === "normal", `normal re-claim keeps port ${normal.port} and group Work (got ${normalAgain.port}, ${normalAgain.group})`);
});

test("the normal worker tells the hub each port's context; the Incognito worker never pushes ports", async () => {
	let { sent } = await boot({ allowIncognito: true }, { incognitoAllowed: true });
	const normal = await hubOps.claim({ agent: "dual", group: "Work" });
	const inc = await hubOps.claim({ agent: "dual", group: "Work Inc", incognito: true });
	await applySettings();
	const push = sent.filter((m) => m.t === "ports").at(-1);
	check(push && push.contexts[normal.port] === "normal" && push.contexts[inc.port] === "incognito", `contexts sent: ${JSON.stringify(push?.contexts)}`);

	({ sent } = await boot(
		{ allowIncognito: true, ports: [9240], leases: { 9240: { agent: "inc", group: "Inc", since: 1, context: "incognito" } } },
		{ inIncognitoContext: true, incognitoAllowed: true, initialWindows: [{ id: 2, incognito: true, focused: true }] },
	));
	pushPortsToHub();
	await applySettings();
	check(!sent.some((m) => m.t === "ports"), "the Incognito worker sent a ports list");
});

test("a non-split manifest keeps Incognito blocked even with the toggle ON and Chrome allowing it", async () => {
	const { fake } = await boot({ allowIncognito: true }, { incognitoAllowed: true, manifest: { version: "test", incognito: "spanning" } });
	const st = await hubOps.status();
	check(st.incognitoToggle === true && st.incognitoAllowed === true && st.incognitoEnabled === false, `status: ${JSON.stringify({ t: st.incognitoToggle, a: st.incognitoAllowed, e: st.incognitoEnabled })}`);
	const claimErr = await refusal(hubOps.claim({ agent: "x", incognito: true }));
	check(/does not support separate Incognito windows/.test(claimErr), `claim: got "${claimErr}"`);
	const openErr = await refusal(hubOps.openIncognitoWindow());
	check(openErr !== "" && fake.windows.size === 1, `openIncognitoWindow should refuse (got "${openErr}")`);
});

test("the welcome tab opens in the normal window on install, and never from the Incognito worker", async () => {
	let { fake } = await boot({}, { initialWindows: [{ id: 1 }, { id: 2, incognito: true, focused: true }] });
	for (const fn of chrome.runtime.onInstalled.fns) fn({ reason: "install" });
	await sleep(10);
	const welcome = [...fake.tabs.values()].filter((t) => t.url === "welcome.html");
	check(welcome.length === 1 && welcome[0].windowId === 1 && !welcome[0].incognito, `welcome tab: ${JSON.stringify(welcome)}`);

	({ fake } = await boot({ allowIncognito: true }, { inIncognitoContext: true, incognitoAllowed: true, initialWindows: [{ id: 2, incognito: true, focused: true }] }));
	for (const fn of chrome.runtime.onInstalled.fns) fn({ reason: "install" });
	await sleep(10);
	check(fake.tabs.size === 0, "the Incognito worker opened a tab on install");
});

// ---- 1.7.4: what the user and agents are told ----

test("the agent prompt says Incognito is OFF by default and only offers it when the toggle is ON", async () => {
	const buildAgentPrompt = new Function(`${await Bun.file(join(dir, "agent-prompt.js")).text()}\nreturn buildAgentPrompt;`)();
	const base = { claimBody: { agent: "a", group: "G" }, groupName: "G", shareTabs: true };
	const off = buildAgentPrompt(base);
	check(/Incognito windows are OFF/.test(off) && !off.includes('"incognito": true'), "default prompt must say Incognito is OFF and not offer it");
	const on = buildAgentPrompt({ ...base, allowIncognito: true });
	check(on.includes('"incognito": true') && !/Incognito windows are OFF/.test(on), "prompt with the toggle ON offers an Incognito claim");
	check(/user's own normal-window tabs/.test(off), "shared-tab line limits agents to normal-window tabs");
});

test("options page: the Incognito toggle starts unchecked, and ticking it saves the setting and shows Chrome's steps", async () => {
	const html = await Bun.file(join(dir, "options.html")).text();
	const input = /<input[^>]*id="allowIncognito"[^>]*>/.exec(html)?.[0] ?? "";
	check(input.includes('type="checkbox"') && !/\bchecked\b/.test(input), `the checkbox must not be pre-checked in the HTML: ${input}`);

	const page = await loadOptionsPage({});
	check(page.el("allowIncognito").checked === false, "with nothing saved, the toggle shows OFF");
	check(page.el("incognitoGuide").hidden === true, "Chrome's steps stay hidden while the toggle is OFF");
	check(/Incognito windows are OFF/.test(page.el("prompt").textContent), "the copied agent prompt says Incognito is OFF");

	page.el("allowIncognito").checked = true;
	await page.fire("allowIncognito", "change");
	check(page.fake.store.local.allowIncognito === true, "ticking the toggle saves allowIncognito: true");
	check(page.el("incognitoGuide").hidden === false && page.el("incognitoAccess").textContent === "OFF", "with Chrome's permission still off, the steps to allow it show");
	page.el("allowIncognito").checked = false;
	await page.fire("allowIncognito", "change");
	check(page.fake.store.local.allowIncognito === false && page.el("incognitoGuide").hidden === true, "unticking saves false and hides the steps");

	const saved = await loadOptionsPage({ allowIncognito: true }, { incognitoAllowed: true });
	check(saved.el("allowIncognito").checked === true && saved.el("incognitoGuide").hidden === true && saved.el("incognitoAccess").textContent === "ON", "a saved ON setting with Chrome allowing it shows ON with no steps");
});

// A tiny stand-in DOM for options.js: only what it touches. No network: fetch always fails.
async function loadOptionsPage(local, opts = {}) {
	const fake = makeFakeChrome({ local, ...opts });
	const nodes = new Map();
	const makeNode = (id) => {
		const listeners = {};
		return {
			id, checked: false, hidden: false, textContent: "", className: "", value: "", href: "", disabled: false,
			style: { setProperty() {} },
			classList: { add() {}, remove() {} },
			lastChild: { textContent: "" },
			listeners,
			addEventListener(type, fn) { (listeners[type] ??= []).push(fn); },
			append() {},
			replaceChildren() {},
		};
	};
	const el = (id) => {
		if (!nodes.has(id)) nodes.set(id, makeNode(id));
		return nodes.get(id);
	};
	const document = { getElementById: el, createElement: () => makeNode(""), visibilityState: "hidden" };
	const navigator = { clipboard: { writeText: async () => {} } };
	const fetch = async () => { throw new Error("no network in tests"); };
	const setInterval = () => 0;
	const prompt = await Bun.file(join(dir, "agent-prompt.js")).text();
	const options = await Bun.file(join(dir, "options.js")).text();
	new Function("document", "chrome", "navigator", "fetch", "setInterval", "DOWNLOAD_URL", `${prompt}\n${options}`)(document, fake.chrome, navigator, fetch, setInterval, "https://download.invalid");
	await sleep(10);
	return {
		fake,
		el,
		fire: async (id, type) => {
			for (const fn of el(id).listeners[type] ?? []) await fn({ target: el(id) });
			await sleep(5);
		},
	};
}

let passed = 0;
let failed = 0;
let skipped = 0;
for (const t of tests) {
	if (t.skip) {
		skipped++;
		console.log(`skip ${t.name} (${t.skip})`);
		continue;
	}
	try {
		await t.fn();
		passed++;
		console.log(`ok  ${t.name}`);
	} catch (err) {
		failed++;
		console.log(`FAIL ${t.name}\n     ${err?.stack ?? err}`);
	}
}
console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped`);
process.exit(failed ? 1 : 0);
