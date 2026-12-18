// Self-check: runs the real hub (on test port 9299 and test ports 9724+, so it never\n// touches the live extension or relays) + the extension's hub-client.js against an in-memory
// chrome.storage, then drives the agent API. Usage: bun selftest.js (from companion/)
// "--lease" runs only the idle-lease check, on its own hub (the main run calls it).
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const LEASE = process.argv.includes("--lease");
const LOG_FILE = join(tmpdir(), `amtu-selftest-${process.pid}.log`);
const TEST_HUB = LEASE ? 9298 : 9299;
const SCAN_FROM = LEASE ? 9824 : 9724;
const FOREIGN = 9729;
const store = { ports: LEASE ? [9824] : [9724, 9725, 9726], leases: {}, groupColors: {}, allowIncognito: false };
const removedTabs = [];
const sentMethods = [];
const createTabCalls = [];
let createTabOverride = null;
let incognitoAllowed = false;
let incognitoWindowCreated = null;
const incognitoCreateCalls = [];
const incognitoReleaseCalls = [];
// A stand-in for Chrome behind the extension: tabs per port, answers attach/send/createTab.
const fakeTabs = new Map();
let nextTab = 100;
function sendHello(port) {
	const tabs = (fakeTabs.get(port) ?? []).map((tab) => ({ ...tab, claimed: true }));
	hubSend({ t: "lane", port, msg: { t: "hello", userAgent: "selftest", browserVersion: "Chrome/selftest", tabs, attachedTabIds: [] } });
}
function fakeExtension(port, msg) {
	if (msg?.t !== "rpc") return;
	const reply = (result) => hubSend({ t: "lane", port, msg: { t: "rpcResult", id: msg.id, ok: true, result } });
	if (msg.op === "createTab") {
		createTabCalls.push(msg.url);
		if (createTabOverride) return createTabOverride(reply, msg);
		const tab = { tabId: nextTab++, url: msg.url, title: "", active: false, windowId: 1, pinned: false, groupId: -1, incognito: false };
		fakeTabs.set(port, [...(fakeTabs.get(port) ?? []), tab]);
		return reply({ tab });
	}
	if (msg.op === "removeTab") {
		removedTabs.push(msg.tabId);
		return reply({});
	}
	if (msg.op === "send") sentMethods.push(msg.method);
	if (msg.op === "send" && msg.method === "Runtime.evaluate") return reply({ result: { type: "string", value: `tab ${msg.tabId} says hi` } });
	if (msg.op === "group") return reply({ grouped: Object.fromEntries(msg.tabIds.map((id) => [String(id), 10])) });
	reply({});
}
Object.assign(globalThis, {
	COLORS: ["blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange", "grey"],
	MAX_PORTS: 250,
	validPort: (p) => Number.isInteger(p) && p > 0 && p <= 65535,
	settings: store,
	// Every port is a lane; the fake extension below answers the relays' RPCs.
	lanes: { get: (port) => ({ port }), values: () => [] },
	laneOpened: (port) => sendHello(port),
	lanesClosed: () => {},
	handleRelayMessage: (lane, msg) => fakeExtension(lane.port, msg),
	claims: new Map(),
	createdTabs: new Map(),
	seenTabs: new Set(),
	// Mirrors background.js: unclaim the port's tabs and tell its relay they're gone.
	releasePortTabs: async (port) => {
		for (const [tabId, owner] of [...claims]) {
			if (owner !== port) continue;
			claims.delete(tabId);
			hubSend({ t: "lane", port, msg: { t: "tabRemoved", tabId } });
		}
	},
	loadSettings: async () => ({ ports: [...store.ports], leases: structuredClone(store.leases), groupColors: structuredClone(store.groupColors), shareTabs: store.shareTabs === true, allowIncognito: store.allowIncognito === true }),
	chrome: {
		runtime: { id: "test", getManifest: () => ({ version: "0.0.1-test", incognito: "split" }), reload: () => {} },
		extension: { inIncognitoContext: false, isAllowedIncognitoAccess: async () => incognitoAllowed },
		windows: {
			create: async (opts) => {
				incognitoWindowCreated = opts;
				return { id: 999, type: "normal", incognito: opts?.incognito === true, focused: false };
			},
			getAll: async () => [{ id: 1, type: "normal", incognito: false, focused: true }],
			getLastFocused: async () => ({ id: 1, type: "normal", incognito: false, focused: true }),
		},
		tabs: { remove: async (id) => void removedTabs.push(id), ungroup: async () => {}, query: async () => [] },
		tabGroups: { query: async () => [] },
		storage: {
			local: { get: async (d) => ({ ...d, ...Object.fromEntries(Object.keys(d).filter((k) => k in store).map((k) => [k, structuredClone(store[k])])) }), set: async (p) => Object.assign(store, structuredClone(p)) },
			session: { get: async () => ({ laneStatus: [] }), set: async () => {} },
		},
	},
});
const RealWS = WebSocket;
globalThis.WebSocket = class extends RealWS {
	constructor(url) {
		super(url, { headers: { Origin: "chrome-extension://selftest" } });
	}
};

// Stands in for another app (e.g. an agent's private Chrome) on a port we'd otherwise hand out.
const other = LEASE ? null : Bun.serve({ hostname: "127.0.0.1", port: FOREIGN, fetch: () => new Response("not a relay", { status: 404 }) });
const hub = Bun.spawn([process.execPath, join(import.meta.dir, "main.js")], {
	env: {
		...process.env,
		AMTU_HUB_PORT: String(TEST_HUB),
		AMTU_READY_MS: "1000",
		AMTU_SCAN_FROM: String(SCAN_FROM),
		AMTU_NO_AUTOSTART: "1",
		AMTU_EXT_WAIT_MS: "1500",
		AMTU_LEASE_IDLE_MS: LEASE ? "800" : "3600000",
		AMTU_UNLEASED_IDLE_MS: LEASE ? "800" : "3600000",
		AMTU_EXPIRY_CHECK_MS: LEASE ? "300" : "3600000",
		AMTU_LOG_FILE: LOG_FILE,
		AMTU_INCOGNITO_GRACE_MS: "50",
		AMTU_INCOGNITO_WAIT_MS: "5000",
		// Windows takes ~2s to refuse a closed localhost port, longer than the probe waits.
		// A 1 ms probe reproduces that here: every probe of a free port times out.
		AMTU_PROBE_MS: "1",
	},
	stdout: "ignore",
	stderr: "inherit",
});
await Bun.sleep(800);
const api = (path, body) =>
	fetch(`http://127.0.0.1:${TEST_HUB}${path}`, body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}).then(
		async (r) => ({ status: r.status, ...(await r.json()) }),
	);
const assert = (cond, msg) => {
	if (!cond) throw new Error(`FAIL: ${msg}`);
	console.log(`ok  ${msg}`);
};

if (LEASE) {
	try {
		(0, eval)(await Bun.file(join(import.meta.dir, "..", "extension", "hub-client.js")).text());
		globalThis.HUB_URL = `ws://127.0.0.1:${TEST_HUB}/ext`;
		connectHub();
		await Bun.sleep(800);
		const first = await api("/claim", { agent: "forgetful" });
		const sticky = await api("/claim", { agent: "other" });
		assert(sticky.port !== first.port, "a fresh lease is not handed to another agent");
		await api("/release", { agent: "other", port: sticky.port });
		await Bun.sleep(1200);
		const next = await api("/claim", { agent: "newcomer" });
		assert(next.port === first.port && !store.ports.includes(first.port + 2), `a lease idle past the limit goes back to the pool (got ${next.port}, wanted ${first.port})`);
		await api("/release", { agent: "newcomer", all: true });
		// An agent kept opening tabs after its lease expired, then went quiet too.
		claims.set(700, first.port);
		createdTabs.set(700, first.port);
		await Bun.sleep(1200);
		const third = await api("/claim", { agent: "third" });
		assert(removedTabs.includes(700) && third.port === first.port, `idle tabs on a port nobody leases are tidied, and the port is free again (got ${third.port})`);
		// The agent's session ends (no more commands): its tabs close by themselves, no claim needed.
		claims.set(701, third.port);
		createdTabs.set(701, third.port);
		await Bun.sleep(2000);
		const after = await api("/status");
		assert(removedTabs.includes(701) && !after.ports.some((p) => p.agent === "third"), "an idle agent's lease ends and its tabs close on the timer, without another claim");
	} catch (err) {
		console.error(err.message);
		process.exitCode = 1;
	} finally {
		hub.kill();
	}
	process.exit();
}

try {
	// Before the extension connects: the "Chrome is down" path, without touching a real browser.
	const down = await api("/claim", { agent: "early" });
	assert(down.status === 503 && down.retry === true && /Retry in a few seconds/.test(down.error), "no Chrome yet: claim returns 503 + retry, not a scary 400");
	assert((await api("/status")).chromeConnected === false, "GET /status says chromeConnected:false");
	(0, eval)(await Bun.file(join(import.meta.dir, "..", "extension", "hub-client.js")).text());
	globalThis.HUB_URL = `ws://127.0.0.1:${TEST_HUB}/ext`;
	connectHub();
	await Bun.sleep(800);
	assert((await api("/")).endpoints["POST /claim"], "GET / lists endpoints");
	const a = await api("/claim", { agent: "hermes", group: "Hermes" });
	assert(a.port === 9724 && a.group === "Hermes", "hermes gets 9724 in its group");
	const b = await api("/claim", { agent: "codex" });
	assert(b.port === 9725 && b.group === "Agents", "codex (no group given) gets 9725 in the default Agents group");
	const c = await api("/claim", { agent: "hermes-2", group: "hermes" });
	assert(c.port === 9726 && c.group === "Hermes", "a second agent claiming the same group (any case) shares it");
	const d = await api("/claim", { agent: "claude", group: "Claude", count: 4 });
	const got = d.claimed.map((x) => x.port);
	assert(got.join() === "9727,9728,9730,9731", `count:4 adds ports when the pool is empty, skipping ${FOREIGN} (another app): ${got}`);
	assert(!store.ports.includes(FOREIGN), "the other app's port was never added");
	const scanned = (await api("/status")).usedByOtherApps;
	assert(scanned.includes(FOREIGN) && !scanned.some((p) => p >= 9724 && p <= 9740 && p !== FOREIGN), `slow-to-refuse free ports are not mistaken for other apps' ports (other apps: ${scanned.filter((p) => p >= 9724 && p < 9760)})`);
	const reserved = await api("/claim", { agent: "chrome-debugger", port: 9226 });
	assert(/can't be used/.test(reserved.error ?? ""), "port 9226 (the user's Chrome debug port) is never handed out");
	assert((await fetch(`http://127.0.0.1:${TEST_HUB}/agent-guide`).then((r) => r.text())).includes("/claim"), "GET /agent-guide serves plain-text agent instructions");
	const again = await api("/claim", { agent: "hermes", group: "Hermes" });
	assert(again.port === 9724, "an agent that claims again gets its same port back");
	const again4 = await api("/claim", { agent: "claude", group: "Claude", count: 4 });
	assert(again4.claimed.map((x) => x.port).join() === got.join() && store.ports.length === 7, "count claims are sticky too, no extra ports created");
	const e = await api("/claim", { agent: "thief", port: 9724 });
	assert(/held by hermes/.test(e.error), "can't take a port another agent holds");
	const wrongRelease = await api("/release", { port: 9726, agent: "codex" });
	assert(/held by hermes-2/.test(wrongRelease.error), "can't release someone else's port");
	await api("/release", { agent: "claude", ports: [9730, 9731] });
	const reuse = await api("/claim", { agent: "newbie", group: "Hermes" });
	assert(reuse.port === 9730 && store.ports.length === 7, "a released port goes back to the pool: the next agent gets it, no new port");
	const relayUp = await fetch("http://127.0.0.1:9724/json/version").then((r) => r.status, () => 0);
	assert(relayUp === 200, "a relay listens on claimed port 9724 and reaches Chrome over the one extension socket");
	const add = await api("/ports", { add: 10 });
	assert(add.added.length === 10 && store.ports.length === 17, "POST /ports adds ports");
	const st = await api("/status");
	assert(st.ports.find((p) => p.port === 9726).agent === "hermes-2" && st.usedByOtherApps.includes(FOREIGN), "GET /status shows holders and other apps' ports");
	assert(st.groups.find((g) => g.name === "Hermes")?.ports.join() === "9724,9726,9730", "GET /status lists each group with its ports");
	await api("/release", { agent: "newbie", all: true });
	assert(store.ports.length === 10, `free ports beyond the spare pool are removed again (${store.ports.length} ports)`);

	// release tidies: closes tabs the agent opened unless the user looked at them
	claims.set(501, 9725).set(502, 9725).set(503, 9725);
	createdTabs.set(501, 9725).set(502, 9725);
	seenTabs.add(502);
	hubSend({ t: "lane", port: 9725, msg: { t: "tabCreated", tab: { tabId: 502, url: "https://x.com/i/history", title: "History", active: false, windowId: 1, pinned: false, groupId: -1, claimed: true } } });
	await Bun.sleep(100);
	const listed = async () => (await fetch("http://127.0.0.1:9725/json/list").then((r) => r.json())).map((t) => t.url);
	assert((await listed()).includes("https://x.com/i/history"), "the agent's tab is listed on its port while it holds the lease");
	hubSend({ t: "lane", port: 9725, msg: { t: "tabCreated", tab: { tabId: 504, url: "https://mail.example/inbox", title: "Inbox", active: true, windowId: 1, pinned: false, groupId: -1 } } });
	await Bun.sleep(100);
	const flags = Object.fromEntries((await fetch("http://127.0.0.1:9725/json/list").then((r) => r.json())).map((t) => [t.url, t.owned]));
	assert(flags["https://x.com/i/history"] === true && flags["https://mail.example/inbox"] === false, `/json/list marks the agent's own tabs (owned:true) apart from the user's shared tabs: ${JSON.stringify(flags)}`);
	hubSend({ t: "lane", port: 9725, msg: { t: "tabRemoved", tabId: 504 } });
	await Bun.sleep(50);
	const tidy = await api("/release", { agent: "codex", port: 9725 });
	assert(tidy.closedTabs === 1 && removedTabs.join() === "501", "release closes the agent's unseen tab, keeps the one the user looked at and the adopted one");
	await Bun.sleep(100);
	assert(![...claims.values()].includes(9725) && (await listed()).length === 0, "kept tabs go back to the user: unclaimed and no longer listed to the port's next agent");
	claims.clear();

	// codex's lease on 9725 is gone, but codex keeps opening tabs there.
	claims.set(601, 9725);
	createdTabs.set(601, 9725);
	const late = await api("/claim", { agent: "late" });
	assert(late.port !== 9725, `a port that still has another agent's tabs is not handed out (got ${late.port})`);
	const byNumber = await api("/claim", { agent: "late-2", port: 9725 });
	assert(/still has another agent's tabs/.test(byNumber.error ?? ""), "nor can it be claimed by number");
	const back = await api("/claim", { agent: "codex" });
	assert(back.port === 9725, `the agent that held it last gets its port and tabs back (got ${back.port})`);
	await api("/release", { agent: "late", all: true });
	assert(!removedTabs.includes(601), "releasing another agent's port never closes codex's tab");
	await api("/release", { agent: "codex", all: true });
	assert(removedTabs.includes(601), "codex's own release still tidies its tab");
	claims.clear();
	createdTabs.clear();

	const sub = await api("/claim", { agent: "hermes-research", group: "Research", parent: "Hermes" });
	assert(sub.group === "Hermes › Research", "claim with parent makes a sub group titled 'Parent › Name'");
	assert(store.groupColors["Hermes › Research"] === store.groupColors.Hermes, "sub group starts in its parent's color");
	const again2 = await api("/claim", { agent: "hermes-research", group: "Hermes › Research" });
	assert(again2.port === sub.port, "the full 'Parent › Name' finds the same sub group");
	const nested = await api("/group", { name: "Deeper", parent: "Hermes › Research" });
	assert(/can't have their own sub groups/.test(nested.error), "sub groups are one level deep");
	const recolor = await api("/group", { name: "hermes", color: "green" });
	assert(recolor.name === "Hermes" && store.groupColors.Hermes === "green", "POST /group recolors a group");
	await api("/group/delete", { name: "Hermes" });
	assert(!Object.keys(store.groupColors).some((n) => n.startsWith("Hermes")), "deleting a group forgets it and its sub groups");
	await api("/release", { agent: "hermes-research", all: true });
	const pref = await api("/settings", { closeTabsOnRelease: true });
	assert(/Nothing to set/.test(pref.message ?? ""), "the old closeTabsOnRelease setting explains the new tidy rule");
	const take = await api("/take", { agent: "hermes", from: "Claude", to: "Hermes", count: 1 });
	assert(take.status === 404, "/take is gone (ports aren't tied to groups any more)");
	const warn = await api("/status");
	assert(warn.extension === "0.0.1-test" && /versions differ/.test(warn.warning ?? ""), "GET /status warns agents when extension and app versions differ");
	const off = await api("/settings", { agent: "hermes", shareTabs: false });
	assert(off.shareTabs === false && store.shareTabs === false, "shareTabs:false applies at once");
	const askShare = await api("/settings", { agent: "hermes", shareTabs: true });
	assert(askShare.status === 409 && /Confirm you want to let every agent see/.test(askShare.message) && store.shareTabs === false, "shareTabs:true asks the user first and changes nothing yet");
	const fakeShare = await api("/settings", { agent: "hermes", shareTabs: true, confirm: "nope1234" });
	assert(/invalid or expired/.test(fakeShare.error), "a made-up confirmation token is refused");
	const share = await api("/settings", { agent: "hermes", shareTabs: true, confirm: askShare.confirmToken });
	assert(share.shareTabs === true && store.shareTabs === true, "confirmed shareTabs:true turns sharing on");
	const web = await fetch(`http://127.0.0.1:${TEST_HUB}/status`, { headers: { Origin: "https://evil.example" } });
	assert(web.status === 403, "web pages are refused");
	// ---- one socket carries every port; agents ride out an extension reconnect ----
	const cdpPort = (await api("/claim", { agent: "cdp-test" })).port;
	const cdp = new RealWS(`ws://127.0.0.1:${cdpPort}/cdp`);
	await new Promise((resolve) => (cdp.onopen = resolve));
	let cdpId = 0;
	const cdpWaits = new Map();
	cdp.onmessage = (e) => {
		const m = JSON.parse(e.data);
		if (m.id) cdpWaits.get(m.id)?.(m);
	};
	const send = (method, params = {}, sessionId) =>
		new Promise((resolve) => {
			const id = ++cdpId;
			cdpWaits.set(id, resolve);
			cdp.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
		});
	const created = await send("Target.createTarget", { url: "https://example.com" });
	const attached = await send("Target.attachToTarget", { targetId: created.result?.targetId, flatten: true });
	const said = await send("Runtime.evaluate", { expression: "1" }, attached.result?.sessionId);
	assert(/says hi/.test(said.result?.result?.value ?? ""), `CDP create, attach, evaluate work through the shared socket: ${JSON.stringify(said.result ?? said.error)}`);
	globalThis.hub.ws.close();
	const during = await send("Runtime.evaluate", { expression: "1" }, attached.result?.sessionId);
	assert(/says hi/.test(during.result?.result?.value ?? ""), `a command sent while the extension reconnects waits and succeeds, same session: ${JSON.stringify(during.result ?? during.error)}`);
	await send("Page.enable", {}, attached.result?.sessionId);
	const dropped = fakeTabs.get(cdpPort).at(-1).tabId;
	hubSend({ t: "lane", port: cdpPort, msg: { t: "detached", tabId: dropped, reason: "target_closed" } });
	hubSend({ t: "lane", port: cdpPort, msg: { t: "detached", tabId: dropped, reason: "target_closed" } });
	await new Promise((resolve) => setTimeout(resolve, 300));
	const after = await send("Runtime.evaluate", { expression: "1" }, attached.result?.sessionId);
	assert(/says hi/.test(after.result?.result?.value ?? "") && sentMethods.filter((m) => m === "Page.enable").length >= 2, `Chrome dropping the debugger twice in a row (a password manager's frames) reattaches, replays Page.enable, same session: ${JSON.stringify(after.result ?? after.error)}`);

	// ---- Incognito/private context and non-normal profile guards ----
	const newCtx = await send("Target.createBrowserContext", {});
	assert(newCtx.error && /Refused:.*Incognito\/private/.test(newCtx.error.message), `Target.createBrowserContext (an Incognito/private context) is refused with a clear error: ${newCtx.error?.message}`);
	const createCountBefore = createTabCalls.length;
	const badCtx = await send("Target.createTarget", { url: "https://blocked.example", browserContextId: "incognito-or-other-profile-context" });
	assert(badCtx.error && /Refused:.*Incognito\/private/.test(badCtx.error.message) && createTabCalls.length === createCountBefore, `Target.createTarget with a non-default browserContextId is refused and creates nothing: ${badCtx.error?.message}`);
	const defaultCtx = await send("Target.createTarget", { url: "https://ok.example", browserContextId: "agent-multi-tab-use-default" });
	assert(!defaultCtx.error && createTabCalls.at(-1) === "https://ok.example", "the one normal-profile context id stays accepted for compatibility");
	hubSend({ t: "lane", port: cdpPort, msg: { t: "tabCreated", tab: { tabId: 990, url: "https://private-announced.example", title: "Private", active: false, windowId: 99, pinned: false, groupId: -1, incognito: true } } });
	await Bun.sleep(100);
	const targetsNow = await send("Target.getTargets", {});
	const listedNow = await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then((r) => r.json());
	assert(!targetsNow.result?.targetInfos?.some((t) => t.url === "https://private-announced.example") && !listedNow.some((t) => t.url === "https://private-announced.example"), "bridge ignores and never lists an Incognito tab announced by the extension");
	createTabOverride = (reply, msg) => reply({ tab: { tabId: 991, url: msg.url, title: "", active: false, windowId: 99, pinned: false, groupId: -1, incognito: true } });
	const leaked = await send("Target.createTarget", { url: "https://would-be-private.example" });
	createTabOverride = null;
	assert(leaked.error && /Refused:.*Incognito\/private/.test(leaked.error.message) && removedTabs.includes(991), `if the extension reports a created tab as Incognito, the bridge closes it and refuses: ${leaked.error?.message}`);
	const logText = existsSync(LOG_FILE) ? readFileSync(LOG_FILE, "utf8") : "";
	assert(
		/refused a request for another browser context/.test(logText) &&
			/refused Target\.createBrowserContext/.test(logText) &&
			/ignored a tab from the other browser context/.test(logText) &&
			/refused Target\.createTarget: created tab was outside this lane's browser context/.test(logText),
		"the bridge logs every refused Incognito/private context or tab",
	);
	assert(!logText.includes("blocked.example") && !logText.includes("would-be-private.example"), "guard log lines never contain the refused URL");

	// ---- PUT /json/new assigns and returns real groupId without stalling ----
	const putStart = Date.now();
	const putNew = await fetch(`http://127.0.0.1:${cdpPort}/json/new?https://example.com/http-tab`, { method: "PUT" }).then((r) => r.json());
	const putElapsed = Date.now() - putStart;
	assert(putNew.groupId === 10 && putElapsed < 500, `PUT /json/new groups tab and returns groupId: ${putNew.groupId} in ${putElapsed}ms`);
	const jsonList = await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then((r) => r.json());
	const listedHttpTab = jsonList.find((t) => t.url === "https://example.com/http-tab");
	assert(listedHttpTab?.groupId === 10, `/json/list reflects the tab's real groupId: ${listedHttpTab?.groupId}`);

	// ---- Target.getTargetInfo with targetId on page session ----
	const infoOnSession = await send("Target.getTargetInfo", { targetId: created.result?.targetId }, attached.result?.sessionId);
	assert(infoOnSession.result?.targetInfo?.targetId === created.result?.targetId, `Target.getTargetInfo on page session returns targetInfo: ${JSON.stringify(infoOnSession.result ?? infoOnSession.error)}`);
	const sentBefore = sentMethods.length;
	await send("Target.getTargetInfo", { targetId: "0F3A-frame" }, attached.result?.sessionId);
	assert(sentMethods.slice(sentBefore).includes("Target.getTargetInfo"), "Target.getTargetInfo for one of Chrome's own ids goes through to the tab");
	const badTargetInfo = await send("Target.getTargetInfo", { targetId: "PAGE99999" });
	assert(badTargetInfo.error && /No target with id/.test(badTargetInfo.error.message), `Target.getTargetInfo on non-existent target returns error: ${badTargetInfo.error?.message}`);

	// ---- Target.closeTarget refuses non-existent or unowned target ----
	const badClose = await send("Target.closeTarget", { targetId: "PAGE99999" });
	assert(badClose.error && /No target with id/.test(badClose.error.message), `Target.closeTarget for non-existent target returns error: ${badClose.error?.message}`);

	// ---- Target.setDiscoverTargets({ discover: false }) ----
	await send("Target.setDiscoverTargets", { discover: false });
	let discoverEvents = [];
	const prevOnMsg = cdp.onmessage;
	cdp.onmessage = (e) => {
		const m = JSON.parse(e.data);
		if (m.method === "Target.targetCreated") discoverEvents.push(m);
		if (m.id) cdpWaits.get(m.id)?.(m);
	};
	hubSend({ t: "lane", port: cdpPort, msg: { t: "tabCreated", tab: { tabId: 888, url: "https://disc.example", title: "Disc", active: false, windowId: 1, pinned: false, groupId: -1 } } });
	await Bun.sleep(50);
	assert(discoverEvents.length === 0, `Target.setDiscoverTargets({ discover: false }) emits no targetCreated events: got ${discoverEvents.length}`);
	cdp.onmessage = prevOnMsg;

	// ---- an update without a claimed flag keeps the owner; claimed: false drops it ----
	const tab888 = { tabId: 888, url: "https://disc.example", title: "Disc", active: false, windowId: 1, pinned: false, groupId: -1 };
	const owned888 = async (extra) => {
		hubSend({ t: "lane", port: cdpPort, msg: { t: "tabUpdated", tab: { ...tab888, ...extra } } });
		await Bun.sleep(50);
		return (await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then((r) => r.json())).find((t) => t.url === tab888.url)?.owned;
	};
	assert((await owned888({ claimed: true })) === true, "claimed: true marks the tab as this port's own");
	assert((await owned888({})) === true, "an update without the flag keeps the owner");
	hubSend({ t: "lane", port: cdpPort, msg: { t: "tabUpdated", tab: { tabId: 888, url: "https://disc.example", title: "Disc", active: false, windowId: 1, pinned: false, groupId: -1, claimed: false } } });
	await Bun.sleep(50);
	const listAfterUnclaim = await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then((r) => r.json());
	const discTab = listAfterUnclaim.find((t) => t.url === "https://disc.example");
	assert(discTab?.owned === false, `tabUpdated with claimed: false marks tab owned: false: ${discTab?.owned}`);

	// ---- Target.setAutoAttach idempotency on tab session ----
	const tabForAuto = await send("Target.createTarget", { url: "https://autoattach.example" });
	const tabTarget = await send("Target.attachToTarget", { targetId: `TAB${tabForAuto.result?.targetId.replace(/^PAGE/, "")}`, flatten: false });
	let autoAttachEvents = [];
	cdp.onmessage = (e) => {
		const m = JSON.parse(e.data);
		if (m.method === "Target.attachedToTarget") autoAttachEvents.push(m);
		if (m.id) cdpWaits.get(m.id)?.(m);
	};
	await send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false }, tabTarget.result?.sessionId);
	await send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false }, tabTarget.result?.sessionId);
	assert(autoAttachEvents.length === 1, `Target.setAutoAttach on tab session is idempotent: got ${autoAttachEvents.length} attachedToTarget event(s)`);
	cdp.onmessage = prevOnMsg;

	await api("/release", { agent: "cdp-test", all: true });
	claims.clear();
	const connected = await api("/claim", { agent: "after-cdp" });
	assert(connected.port !== cdpPort, `a port with an agent still connected is not handed out, even with no lease or tabs (got ${connected.port})`);
	await api("/release", { agent: "after-cdp", all: true });
	cdp.close();

	// ---- Incognito toggle & separate Incognito context ----
	const makeCdp = async (port) => {
		const ws = new RealWS(`ws://127.0.0.1:${port}/cdp`);
		await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error("cdp error")); });
		let n = 0;
		const waits = new Map();
		ws.onmessage = (e) => {
			const m = JSON.parse(e.data);
			if (m.id) { waits.get(m.id)?.(m); waits.delete(m.id); }
		};
		return {
			ws,
			send: (method, params = {}, sessionId) => new Promise((resolve) => {
				const id = ++n;
				waits.set(id, resolve);
				ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
			}),
			close: () => ws.close(),
		};
	};
	const openFakeIncognito = () => new Promise((resolve, reject) => {
		const ws = new RealWS(`ws://127.0.0.1:${TEST_HUB}/ext?profile=${encodeURIComponent(store.profileId || "")}&context=incognito`, { headers: { Origin: "chrome-extension://selftest" } });
		ws.onopen = () => resolve(ws);
		ws.onerror = () => reject(new Error("fake incognito ws error"));
		ws.onmessage = (e) => {
			const msg = JSON.parse(e.data);
			if (msg.t === "laneOpen") {
				const port = msg.port;
				ws.send(JSON.stringify({ t: "lane", port, msg: { t: "hello", userAgent: "incognito-selftest", browserVersion: "Chrome/incognito-selftest", tabs: [], attachedTabIds: [] } }));
				return;
			}
			if (msg.t === "lane" && msg.msg?.t === "rpc") {
				const { port } = msg;
				const rpc = msg.msg;
				const reply = (result) => ws.send(JSON.stringify({ t: "lane", port, msg: { t: "rpcResult", id: rpc.id, ok: true, result } }));
				if (rpc.op === "createTab") {
					incognitoCreateCalls.push(rpc.url);
					reply({ tab: { tabId: 800 + incognitoCreateCalls.length, url: rpc.url, title: "", active: false, windowId: 99, pinned: false, groupId: -1, incognito: true } });
				} else if (rpc.op === "group") {
					reply({ grouped: Object.fromEntries((rpc.tabIds ?? []).map((id) => [String(id), 55])) });
				} else if (rpc.op === "send") {
					reply({ result: { type: "string", value: "incognito says hi" } });
				} else reply({});
				return;
			}
			if (msg.t === undefined && msg.id && msg.op) {
				if (msg.op === "release") {
					incognitoReleaseCalls.push(msg.args);
					const ports = msg.args?.ports ?? [];
					for (const p of ports) delete store.leases[p];
					ws.send(JSON.stringify({ id: msg.id, ok: true, result: { released: ports, closedTabs: ports.length } }));
				} else if (msg.op === "groups") {
					ws.send(JSON.stringify({ id: msg.id, ok: true, result: { groups: [{ id: 55, title: "Inc", color: "purple", windowId: 99, agentGroup: true, tabs: [] }] } }));
				} else if (msg.op === "cleanupGroups") {
					ws.send(JSON.stringify({ id: msg.id, ok: true, result: { dryRun: false, groupsBefore: 1, groupsAfter: 0, removed: [], closedTabs: 0, ungroupedTabs: 0, releasedPorts: [] } }));
				} else ws.send(JSON.stringify({ id: msg.id, ok: true, result: {} }));
			}
		};
	});
	const stDefault = await api("/status");
	assert(stDefault.incognitoToggle === false && stDefault.incognitoAllowed === false && stDefault.incognitoEnabled === false && stDefault.incognitoConnected === false, "status defaults incognito OFF (incognitoToggle/Allowed/Enabled/Connected all false)");
	const offInc = await api("/claim", { agent: "inc-test", group: "Inc", incognito: true });
	assert(offInc.status === 400 && /Incognito use is off/.test(offInc.error ?? ""), `claim incognito with toggle OFF is refused: ${offInc.error}`);
	const refusedIncSocket = new RealWS(`ws://127.0.0.1:${TEST_HUB}/ext?profile=${encodeURIComponent(store.profileId || "")}&context=incognito`, { headers: { Origin: "chrome-extension://selftest" } });
	const refusedIncCode = await new Promise((resolve) => (refusedIncSocket.onclose = (e) => resolve(e.code)));
	assert(refusedIncCode === 4009 && (await api("/status")).incognitoConnected === false, "hub refuses an Incognito worker connection while incognito is disabled");
	store.allowIncognito = true;
	incognitoAllowed = false;
	const deniedInc = await api("/claim", { agent: "inc-test", group: "Inc", incognito: true });
	assert(deniedInc.status === 400 && /Chrome has not allowed/.test(deniedInc.error ?? "") && deniedInc.error.includes("chrome://extensions/?id=test") && !Object.values(store.leases).some((l) => l?.context === "incognito"), `toggle ON + Chrome permission OFF refuses incognito with chrome://extensions guidance and saves no lease: ${deniedInc.error}`);
	const stAllowed = await api("/status");
	assert(stAllowed.incognitoToggle === true && stAllowed.incognitoAllowed === false && stAllowed.incognitoEnabled === false, "status reports toggle ON but Chrome permission OFF keeps incognitoEnabled false");
	incognitoAllowed = true;
	const stReady = await api("/status");
	assert(stReady.incognitoToggle === true && stReady.incognitoAllowed === true && stReady.incognitoEnabled === true && stReady.incognitoConnected === false, "status reports incognitoEnabled true once toggle ON + Chrome permission allowed");
	const incClaimPromise = api("/claim", { agent: "inc-test", group: "Inc", incognito: true });
	for (let i = 0; i < 60 && !incognitoWindowCreated; i++) await Bun.sleep(50);
	assert(incognitoWindowCreated && incognitoWindowCreated.incognito === true && incognitoWindowCreated.focused === false, "when no Incognito worker is connected, hub asks the normal worker to open a background Incognito window");
	const incWs = await openFakeIncognito();
	await Bun.sleep(150);
	const incClaim = await incClaimPromise;
	assert(incClaim.port && incClaim.context === "incognito" && incClaim.incognito === true && incClaim.ready === true, `incognito claim succeeds once the Incognito worker connects: ${JSON.stringify(incClaim).slice(0, 220)}`);
	const incPort = incClaim.port;
	const stInc = await api("/status");
	assert(stInc.incognitoConnected === true && stInc.ports.find((p) => p.port === incPort)?.context === "incognito", "status shows the Incognito worker connected and the incognito port's context");
	const normClaim = await api("/claim", { agent: "norm-test", group: "Norm" });
	assert(normClaim.context === "normal" && normClaim.incognito === false && normClaim.port !== incPort && normClaim.ready === true, "a normal claim still gets a separate normal-context lane while incognito is enabled");
	const ig = await api("/groups");
	assert(ig.groups.some((g) => g.context === "incognito" && g.windowId === 99), "GET /groups merges Incognito worker groups marked context incognito");
	const incCdp = await makeCdp(incPort);
	const incCreate = await incCdp.send("Target.createTarget", { url: "https://incognito.example" });
	assert(!incCreate.error && incognitoCreateCalls.includes("https://incognito.example") && !createTabCalls.includes("https://incognito.example"), `incognito lane creates tabs only through the Incognito worker (not the normal worker): ${JSON.stringify(incCreate).slice(0, 180)}`);
	const incAttach = await incCdp.send("Target.attachToTarget", { targetId: incCreate.result?.targetId, flatten: true });
	const incSaid = await incCdp.send("Runtime.evaluate", { expression: "1" }, incAttach.result?.sessionId);
	assert(/incognito says hi/.test(incSaid.result?.result?.value ?? ""), `incognito lane CDP attach/evaluate works in its own context: ${JSON.stringify(incSaid.result ?? incSaid.error)}`);
	const incList = await fetch(`http://127.0.0.1:${incPort}/json/list`).then((r) => r.json());
	assert(incList.some((t) => t.url === "https://incognito.example" && t.owned === true), "incognito lane /json/list lists its own Incognito tab");
	const crossCtx = await incCdp.send("Target.createTarget", { url: "https://wrong-context.example", browserContextId: "agent-multi-tab-use-default" });
	assert(crossCtx.error && /Refused:.*Incognito context/.test(crossCtx.error.message) && !incognitoCreateCalls.includes("https://wrong-context.example"), "incognito lane refuses the normal profile's browserContextId (contexts never mix)");
	const ownCtx = await incCdp.send("Target.createTarget", { url: "https://own-context.example", browserContextId: "agent-multi-tab-use-incognito" });
	assert(!ownCtx.error && incognitoCreateCalls.includes("https://own-context.example"), "incognito lane accepts its own Incognito context id");
	const incNewCtx = await incCdp.send("Target.createBrowserContext", {});
	assert(incNewCtx.error && /Refused:.*Incognito\/private/.test(incNewCtx.error.message), "incognito lane still refuses creating extra browser contexts");
	incCdp.close();
	const incRel = await api("/release", { agent: "inc-test", all: true });
	assert(incRel.released?.includes(incPort) && incRel.closedTabs === 1 && incognitoReleaseCalls.length === 1 && incognitoReleaseCalls[0].ports?.includes(incPort), `release routes the Incognito port to the Incognito worker: ${JSON.stringify(incRel)}`);
	assert(!store.leases[incPort], "released incognito lease is removed");
	await api("/release", { agent: "norm-test", all: true });
	incWs.close();
	await Bun.sleep(100);
	const stAfterInc = await api("/status");
	assert(stAfterInc.incognitoConnected === false && stAfterInc.chromeConnected === true, "closing the Incognito worker clears incognitoConnected while normal Chrome stays connected");
	store.allowIncognito = false;
	incognitoAllowed = false;

	// ---- safety ----
	const rebound = await new Promise((resolve) => {
		const sock = require("node:net").createConnection({ host: "127.0.0.1", port: TEST_HUB }, () => sock.write("GET /status HTTP/1.0\r\nHost: evil.example:9299\r\n\r\n"));
		sock.once("data", (chunk) => (resolve(String(chunk).split("\r\n")[0]), sock.destroy()));
	});
	assert(/ 403 /.test(rebound), `a request for another Host name (DNS rebinding) is refused: ${rebound}`);
	const intruder = new RealWS(`ws://127.0.0.1:${TEST_HUB}/ext`, { headers: { Origin: "chrome-extension://someone-else" } });
	const intruderCode = await new Promise((resolve) => (intruder.onclose = (e) => resolve(e.code)));
	assert(intruderCode === 4009, "a second browser/extension can't take over while one is connected");
	assert((await api("/status")).chromeConnected === true, "and the first one stays connected");
	const otherProfile = new RealWS(`ws://127.0.0.1:${TEST_HUB}/ext?profile=other-chrome-profile`, { headers: { Origin: "chrome-extension://selftest" } });
	const otherProfileCode = await new Promise((resolve) => (otherProfile.onclose = (e) => resolve(e.code)));
	assert(otherProfileCode === 4009 && (await api("/status")).chromeConnected === true, "a second Chrome profile (different profile id) can't take over the hub connection");
	const held = (await api("/claim", { agent: "holder" })).port;
	const anon = await api("/release", { port: held });
	assert(/held by holder; send "agent"/.test(anon.error ?? ""), "release without the holder's agent name is refused");
	await api("/release", { port: held, agent: "holder" });

	const { PERMANENT_ATTACH_ERROR } = await import("./relay/bridge.ts");
	assert(PERMANENT_ATTACH_ERROR.test("Cannot access a chrome:// URL") && !PERMANENT_ATTACH_ERROR.test("Cannot access a chrome-extension:// URL of different extension"), "another extension's frame in a page doesn't ban the tab; chrome:// pages still do");

	// ---- idle leases go back to the pool (separate hub with a short idle time) ----
	const lease = Bun.spawnSync([process.execPath, import.meta.path, "--lease"], { stdout: "inherit", stderr: "inherit" });
	assert(lease.exitCode === 0, "idle lease expiry check passed");
	console.log("\nall hub checks passed");
} catch (err) {
	console.error(err.message);
	process.exitCode = 1;
} finally {
	hub.kill();
	other?.stop(true);
	try { unlinkSync(LOG_FILE); } catch {}
	process.exit();
}


