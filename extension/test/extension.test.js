// Tests the extension's tab-group and port logic against a fake Chrome: one group per
// agent (never duplicates), reserved ports, shareTabs default, and cleaning up leftover
// agent groups. Run: bun extension/test/extension.test.js
import { join } from "node:path";
import { makeFakeChrome } from "./fake-chrome.js";

const dir = join(import.meta.dir, "..");
const assert = (cond, msg) => {
	if (!cond) throw new Error(`FAIL: ${msg}`);
	console.log(`ok  ${msg}`);
};

async function boot(local, opts = {}) {
	const fake = makeFakeChrome({ local, ...opts });
	globalThis.chrome = fake.chrome;
	globalThis.importScripts = () => {};
	const opened = [];
	globalThis.__amtuWsOpened = opened;
	globalThis.WebSocket = class { constructor(url) { this.url = url; this.readyState = 3; opened.push(url); } send() {} close() {} };
	globalThis.WebSocket.OPEN = 1;
	globalThis.WebSocket.CONNECTING = 0;
	// background.js then hub-client.js, the way Chrome's importScripts shares one global scope.
	const code = (await Bun.file(join(dir, "hub-client.js")).text()) + "\n" + (await Bun.file(join(dir, "background.js")).text());
	(0, eval)(code);
	await ready;
	return fake;
}

let failed = false;
try {
	// ---- defaults and reserved ports ----
	let fake = await boot({ ports: [9224, 9225, 9226, 9227, 9229, 9524], leases: { 9226: { agent: "old", group: "Port 9226", since: 1 } } });
	assert(settings.shareTabs === true, "\"Let agents see my own tabs\" is on by default");
	assert(!settings.ports.includes(9226) && !settings.ports.includes(9229) && !settings.leases[9226], "reserved ports (9226 = the user's Chrome debug port) are dropped from the pool");
	assert(!DEFAULT_PORTS.includes(9226) && !DEFAULT_PORTS.includes(9222) && DEFAULT_PORTS.length === 10, "default ports skip reserved ones");
	await chrome.storage.local.set({ shareTabs: false });
	await applySettings();
	assert(settings.shareTabs === false, "a user who turns sharing off keeps it off");

	// ---- claims: same agent, same port and group; low port numbers ----
	fake = await boot({});
	const a = await hubOps.claim({ agent: "claude", group: "Claude" });
	const a2 = await hubOps.claim({ agent: "claude" });
	assert(a.port === a2.port && a2.group === "Claude", `the same agent claiming again (no group given) keeps its port and group (${a.port}, ${a2.group})`);
	const b = await hubOps.claim({ agent: "hermes", group: "Hermes", avoid: [9224, 9225, 9226] });
	assert(b.port !== 9226 && b.port < 9240, `a claim never lands on a reserved port and stays low (${b.port})`);
	let threw = "";
	await hubOps.claim({ agent: "x", port: 9226 }).catch((e) => (threw = e.message));
	assert(/reserved/.test(threw), "claiming 9226 by number is refused");
	await settingsSync();

	// ---- one tab group per agent, reused ----
	const lane = { port: a.port, open: true };
	lanes.set(a.port, lane);
	const t1 = await chrome.tabs.create({ url: "https://a.example" });
	const t2 = await chrome.tabs.create({ url: "https://b.example" });
	claims.set(t1.id, a.port).set(t2.id, a.port);
	const g1 = await groupTabs([t1.id], "Claude", "blue");
	const g2 = await groupTabs([t2.id], "Claude", "blue");
	assert(g1.grouped[t1.id] === g2.grouped[t2.id] && fake.groups.size === 1, "a second batch of an agent's tabs joins its existing group");
	// Chrome's title query is a pattern: "Claude" also matches "Claude â€º Research". It must not be reused.
	const t3 = await chrome.tabs.create({ url: "https://c.example" });
	await groupTabs([t3.id], "Claude â€º Research", "blue");
	const t4 = await chrome.tabs.create({ url: "https://d.example" });
	await groupTabs([t4.id], "Claude", "blue");
	assert((await chrome.tabs.get(t4.id)).groupId === g1.grouped[t1.id], "group lookup matches the exact title, not a pattern");
	// Leftover duplicates (from older versions) are folded into one.
	const d1 = await chrome.tabs.create({ url: "https://e.example" });
	const d2 = await chrome.tabs.create({ url: "https://f.example" });
	const dupA = await chrome.tabs.group({ tabIds: [d1.id] });
	await chrome.tabGroups.update(dupA, { title: "Agents" });
	const dupB = await chrome.tabs.group({ tabIds: [d2.id] });
	await chrome.tabGroups.update(dupB, { title: "Agents" });
	await dedupeGroups();
	const agentsGroups = [...fake.groups.values()].filter((g) => g.title === "Agents");
	assert(agentsGroups.length === 1, "duplicate groups with one title in a window are merged into one");
	assert(laneLook(9999).title === "Agents", "a port used without a claim shares the \"Agents\" group, not a new \"Port <n>\" group");

	// ---- cleanup of leftover agent groups ----
	fake = await boot({ groupColors: { Claude: "blue", Hermes: "yellow" } });
	const mk = async (url, title, { agentPort, seen, active } = {}) => {
		const t = await chrome.tabs.create({ url, active });
		if (agentPort) createdTabs.set(t.id, agentPort), claims.set(t.id, agentPort);
		if (seen) seenTabs.add(t.id);
		let g = [...fake.groups.values()].find((x) => x.title === title && x.windowId === 1);
		const gid = await chrome.tabs.group(g ? { tabIds: [t.id], groupId: g.id } : { tabIds: [t.id] });
		await chrome.tabGroups.update(gid, { title });
		return t.id;
	};
	const closeMe = await mk("https://agent-only.example", "Port 9226", { agentPort: 9230 });
	const lookedAt = await mk("https://looked.example", "Port 9226", { agentPort: 9230, seen: true });
	const usersTab = await mk("https://mail.example", "Claude");
	const agentClaude = await mk("https://agent.example", "Claude", { agentPort: 9231 });
	const otherAgents = await mk("https://x.example", "Agents", { agentPort: 9232 });
	const dupAgents = await mk("https://y.example", "Agents", { agentPort: 9232, active: true });
	const personal = await mk("https://bank.example", "Taxes");
	const hung = await mk("https://leave-site.example", "Hermes", { agentPort: 9233 });
	fake.hang.add(hung);
	const before = fake.groups.size;
	const dry = await hubOps.cleanupGroups({ dryRun: true });
	assert(dry.groupsAfter === before && fake.tabs.has(closeMe), "dryRun only reports");
	const started = Date.now();
	const res = await hubOps.cleanupGroups({});
	assert(Date.now() - started < 8000, `a tab stuck closing doesn't hang the cleanup (${Date.now() - started} ms)`);
	assert(!fake.tabs.has(closeMe) && !fake.tabs.has(otherAgents) && !fake.tabs.has(agentClaude), "agent-opened tabs the user never looked at close");
	assert(fake.tabs.has(lookedAt) && fake.tabs.get(lookedAt).groupId === -1, "an agent tab the user looked at stays open, ungrouped");
	assert(fake.tabs.has(dupAgents) && fake.tabs.get(dupAgents).groupId === -1, "the user's active tab stays open, ungrouped");
	assert(fake.tabs.has(usersTab) && fake.tabs.get(usersTab).groupId === -1, "a tab the user opened in an agent-named group is only ungrouped");
	assert(fake.tabs.get(personal).groupId >= 0 && [...fake.groups.values()].map((g) => g.title).join() === "Taxes" || [...fake.groups.values()].every((g) => g.title === "Taxes" || g.title === "Hermes"), "the user's own groups are untouched");
	assert(res.groupsBefore === before && res.groupsAfter <= 2, `groups before ${res.groupsBefore}, after ${res.groupsAfter}`);
	assert(fake.saved.length === 0, `cleanup leaves no saved-group chips behind (saved: ${fake.saved.join(", ") || "none"})`);
	const extra = await hubOps.cleanupGroups({ titles: ["Taxes"], dryRun: true });
	assert(extra.removed.some((r) => r.title === "Taxes"), "extra titles can be named explicitly");
	// Releasing an agent closes its tabs without leaving a saved-group chip.
	fake = await boot({ leases: { 9250: { agent: "temp", group: "Temp", since: 1 } }, groupColors: { Temp: "green" }, ports: [9250] });
	lanes.set(9250, { port: 9250, open: true });
	const r1 = await chrome.tabs.create({ url: "https://r1.example" });
	const r2 = await chrome.tabs.create({ url: "https://r2.example" });
	for (const t of [r1, r2]) createdTabs.set(t.id, 9250), claims.set(t.id, 9250);
	await groupTabs([r1.id, r2.id], "Temp", "green");
	const rel = await hubOps.release({ agent: "temp", all: true });
	assert(rel.closedTabs === 2 && fake.groups.size === 0 && fake.saved.length === 0, `release closes the agent's tabs and its group with no saved chip (saved: ${fake.saved.join(", ") || "none"})`);
	// An agent closing its own last tab (Target.closeTarget) leaves no chip either.
	const r3 = await chrome.tabs.create({ url: "https://r3.example" });
	claims.set(r3.id, 9250);
	await groupTabs([r3.id], "Temp", "green");
	await runRpc(lanes.get(9250), { op: "removeTab", tabId: r3.id });
	assert(fake.saved.length === 0 && !fake.tabs.has(r3.id), "an agent closing its last tab leaves no saved-group chip");
	// A group an agent holds a lease on right now is left alone.
	fake = await boot({ leases: { 9240: { agent: "live", group: "Live", since: Date.now() } }, groupColors: { Live: "red" }, ports: [9240] });
	const live = await chrome.tabs.create({ url: "https://live.example" });
	createdTabs.set(live.id, 9240);
	claims.set(live.id, 9240);
	const lg = await chrome.tabs.group({ tabIds: [live.id] });
	await chrome.tabGroups.update(lg, { title: "Live" });
	await hubOps.cleanupGroups({});
	assert(fake.tabs.has(live.id) && fake.tabs.get(live.id).groupId === lg, "an agent's group in active use is kept");

	// ---- normal vs Incognito/private window guard ----
	const manifest = JSON.parse(await Bun.file(join(dir, "manifest.json")).text());
	assert(manifest.incognito === "split" && manifest.version === "1.7.4", "manifest uses split incognito mode (separate worker per context) and version 1.7.4");

	fake = await boot({});
	fake.addWindow({ id: 2, incognito: true });
	fake.setFocusedWindow(2);
	await Bun.sleep(5);
	// The fake Chrome mirrors the real bug: without an explicit windowId, tabs.create lands in the focused Incognito window.
	const probe = await chrome.tabs.create({ url: "https://private-probe.example" });
	assert(probe.windowId === 2 && probe.incognito === true, "fake Chrome models the bug: an unqualified tabs.create lands in the focused Incognito window");
	const guardLogs = [];
	const realHubSend = hubSend;
	hubSend = (msg) => { if (msg?.t === "log") guardLogs.push(msg); else realHubSend(msg); };
	const guardLane = { port: 9224, open: true };
	lanes.set(9224, guardLane);
	const normalCreated = await runRpc(guardLane, { op: "createTab", url: "https://normal.example" });
	assert(normalCreated.tab.windowId === 1 && normalCreated.tab.incognito === false, "with an Incognito window focused, createTab still opens in Riley's normal Chrome window");

	const helloOther = await buildHello({ port: 9225, open: true });
	assert(!helloOther.tabs.some((t) => t.tabId === probe.id) && helloOther.tabs.every((t) => t.incognito !== true), "buildHello hides the user's Incognito tabs from agents even with shareTabs on");
	const helloOwn = await buildHello(guardLane);
	assert(helloOwn.tabs.some((t) => t.tabId === normalCreated.tab.tabId && t.incognito === false), "buildHello still lists the agent's own normal-window tab");

	let attachErr = "";
	await runRpc(guardLane, { op: "attach", tabId: probe.id }).catch((e) => (attachErr = e.message));
	assert(/Refused:.*Incognito\/private/.test(attachErr), `attach on an Incognito tab is refused with a clear error (${attachErr})`);
	assert(!fake.debuggerLog.attach.includes(probe.id), "the refused Incognito tab was never attached");
	let sendErr = "";
	await runRpc(guardLane, { op: "send", tabId: probe.id, method: "Runtime.evaluate", params: { expression: "1" } }).catch((e) => (sendErr = e.message));
	assert(/Refused:/.test(sendErr) && !fake.debuggerLog.send.some((c) => c.target.tabId === probe.id), "CDP commands aimed at an Incognito tab are refused and never sent");
	let groupErr = "";
	await runRpc(guardLane, { op: "group", tabIds: [probe.id], title: "OpenCode", color: "blue" }).catch((e) => (groupErr = e.message));
	assert(/Refused:/.test(groupErr) && fake.tabs.get(probe.id).groupId === -1, "grouping an Incognito tab is refused and leaves it untouched");
	let removeErr = "";
	await runRpc(guardLane, { op: "removeTab", tabId: probe.id }).catch((e) => (removeErr = e.message));
	assert(/Refused:/.test(removeErr) && fake.tabs.has(probe.id), "closing a tab in an Incognito window is refused and the tab is left alone");
	assert(guardLogs.some((l) => /guard: refused attach/.test(l.message)) && guardLogs.every((l) => !JSON.stringify(l).includes("private-probe")), "every refusal is logged, without any URL or page data");
	let mixedErr = "";
	await runRpc(guardLane, { op: "group", tabIds: [normalCreated.tab.tabId, probe.id], title: "OpenCode", color: "blue" }).catch((e) => (mixedErr = e.message));
	assert(/Refused:/.test(mixedErr) && fake.tabs.get(normalCreated.tab.tabId).groupId === -1 && fake.groups.size === 0, "a group request mixing a normal tab with an Incognito tab is refused without grouping anything");

	await runRpc(guardLane, { op: "attach", tabId: normalCreated.tab.tabId });
	await runRpc(guardLane, { op: "send", tabId: normalCreated.tab.tabId, method: "Runtime.evaluate", params: { expression: "1" } });
	await runRpc(guardLane, { op: "group", tabIds: [normalCreated.tab.tabId], title: "OpenCode", color: "blue" });
	assert(fake.debuggerLog.attach.includes(normalCreated.tab.tabId) && fake.tabs.get(normalCreated.tab.tabId).groupId >= 0, "normal-window tabs can still be attached, driven and grouped");

	// Only an Incognito window open: refuse instead of opening a private tab.
	fake = await boot({});
	fake.removeWindow(1);
	fake.addWindow({ id: 2, incognito: true, focused: true });
	await Bun.sleep(5);
	let noNormalErr = "";
	await runRpc({ port: 9224, open: true }, { op: "createTab", url: "https://x.example" }).catch((e) => (noNormalErr = e.message));
	assert(/Refused: no normal Chrome window is open/.test(noNormalErr), "when only an Incognito window is open, createTab refuses with a clear error");
	assert(fake.tabs.size === 0, "and nothing is created in the Incognito window");

	// Defensive check: if Chrome ignores windowId and lands the tab in Incognito, close it and refuse.
	fake = await boot({});
	fake.addWindow({ id: 2, incognito: true, focused: true });
	await Bun.sleep(5);
	const realCreate = chrome.tabs.create;
	chrome.tabs.create = async ({ url, active }) => realCreate({ url, active, windowId: 2 });
	let leakErr = "";
	await runRpc({ port: 9224, open: true }, { op: "createTab", url: "https://leak.example" }).catch((e) => (leakErr = e.message));
	assert(/Refused: the new tab did not land/.test(leakErr) && fake.tabs.size === 0, "if a created tab ever lands in Incognito or another window, it is closed at once and createTab refuses");

	// Groups and cleanup never touch an Incognito window.
	fake = await boot({ groupColors: { Claude: "blue" } });
	fake.addWindow({ id: 2, incognito: true });
	const normalTab = await chrome.tabs.create({ url: "https://normal.example", windowId: 1 });
	const privateTab = await chrome.tabs.create({ url: "https://private.example", windowId: 2 });
	const pg = await chrome.tabs.group({ tabIds: [privateTab.id], createProperties: { windowId: 2 } });
	await chrome.tabGroups.update(pg, { title: "Claude", color: "blue" });
	const ng = await chrome.tabs.group({ tabIds: [normalTab.id], createProperties: { windowId: 1 } });
	await chrome.tabGroups.update(ng, { title: "Claude", color: "blue" });
	const listed = await hubOps.groups();
	assert(listed.groups.length === 1 && listed.groups.every((g) => g.windowId === 1) && listed.groups[0].tabs.every((t) => t.tabId !== privateTab.id), "groups API ignores groups and tabs in Incognito windows");
	await hubOps.cleanupGroups({ includeActiveAgents: true });
	assert(fake.tabs.has(privateTab.id) && fake.tabs.get(privateTab.id).groupId === pg, "cleanup never closes or ungroups tabs in an Incognito window");
	assert(fake.tabs.has(normalTab.id), "cleanup still handles normal-window tabs");

	// ---- Incognito toggle: default OFF, Chrome permission gate, separate contexts ----
	fake = await boot({});
	let incStatus = await hubOps.status();
	assert(incStatus.incognitoToggle === false && incStatus.incognitoAllowed === false && incStatus.incognitoEnabled === false, "incognito toggle defaults OFF and status exposes incognitoToggle/incognitoAllowed/incognitoEnabled = false");
	let offClaimErr = "";
	await hubOps.claim({ agent: "inc-off", group: "IncOff", incognito: true }).catch((e) => (offClaimErr = e.message));
	assert(/Incognito use is off/.test(offClaimErr) && !Object.values(fake.store.local.leases ?? {}).some((l) => l?.context === "incognito"), "claim incognito with toggle OFF is refused with a clear error and saves no lease");

	fake = await boot({ allowIncognito: true }, { incognitoAllowed: false });
	incStatus = await hubOps.status();
	assert(incStatus.incognitoToggle === true && incStatus.incognitoAllowed === false && incStatus.incognitoEnabled === false, "toggle ON without Chrome incognito permission keeps incognitoEnabled false");
	let deniedErr = "";
	await hubOps.claim({ agent: "inc-denied", group: "Inc", incognito: true }).catch((e) => (deniedErr = e.message));
	assert(/Chrome has not allowed/.test(deniedErr) && deniedErr.includes("chrome://extensions/?id=test") && !Object.values(fake.store.local.leases ?? {}).some((l) => l?.context === "incognito"), "claim incognito with Chrome permission denied gives clear chrome://extensions guidance and saves no lease");
	const normalStill = await hubOps.claim({ agent: "norm-ok", group: "Normal" });
	assert(normalStill.context === "normal" && normalStill.port > 0, "normal-window claims still work when the toggle is ON but Chrome denied incognito access");
	let openDeniedErr = "";
	await hubOps.openIncognitoWindow().catch((e) => (openDeniedErr = e.message));
	assert(/Chrome has not allowed/.test(openDeniedErr) && fake.windows.size === 1, "openIncognitoWindow is refused while Chrome has not allowed incognito access");

	fake = await boot({ allowIncognito: true }, { incognitoAllowed: true });
	incStatus = await hubOps.status();
	assert(incStatus.incognitoToggle === true && incStatus.incognitoAllowed === true && incStatus.incognitoEnabled === true, "toggle ON + Chrome permission allowed reports incognitoEnabled true");
	const normalClaim = await hubOps.claim({ agent: "dual", group: "Dual" });
	const incClaim = await hubOps.claim({ agent: "dual", group: "Dual Inc", incognito: true });
	assert(normalClaim.context === "normal" && incClaim.context === "incognito" && incClaim.incognito === true && normalClaim.port !== incClaim.port, "normal and incognito claims from one agent get separate ports/contexts, never mixed");
	assert(fake.store.local.leases[normalClaim.port].context === "normal" && fake.store.local.leases[incClaim.port].context === "incognito", "leases record their context separately");
	const dualStatus = await hubOps.status();
	assert(dualStatus.ports.find((p) => p.port === normalClaim.port).context === "normal" && dualStatus.ports.find((p) => p.port === incClaim.port).context === "incognito", "status lists each port's context");
	const opened = await hubOps.openIncognitoWindow();
	const openedWin = fake.windows.get(opened.windowId);
	assert(openedWin && openedWin.incognito === true && opened.context === "incognito" && fake.store.local.amtuIncognitoWindowId === openedWin.id, "openIncognitoWindow opens a background Incognito window only when toggle ON + Chrome allows it");
	const incLaneClaim = await hubOps.claim({ agent: "dual", group: "Dual Inc", port: normalClaim.port, incognito: true }).catch((e) => e.message);
	assert(/held by dual as a normal lane/.test(String(incLaneClaim)), "reusing a normal-lane port for an incognito claim is refused (contexts never mix)");

	// Incognito worker: only runs when toggle ON + Chrome allows; sees only its own tabs.
	fake = await boot(
		{ allowIncognito: true, ports: [9240], leases: { 9240: { agent: "inc", group: "Inc", since: 1, context: "incognito" } } },
		{ inIncognitoContext: true, incognitoAllowed: true, initialWindows: [{ id: 2, incognito: true, focused: true }] },
	);
	const incLane = { port: 9240, open: true };
	lanes.set(9240, incLane);
	const privateUserTab = await chrome.tabs.create({ url: "https://private-user.example", active: false, windowId: 2 });
	const helloInc = await buildHello(incLane);
	assert(helloInc.tabs.length === 0, "incognito worker's hello hides Riley's own unclaimed private tabs even with shareTabs on");
	const createdInc = await runRpc(incLane, { op: "createTab", url: "https://incognito-work.example" });
	assert(createdInc.tab.incognito === true && createdInc.tab.windowId === 2, "incognito lane creates tabs only in its Incognito window");
	const helloIncAfter = await buildHello(incLane);
	assert(helloIncAfter.tabs.some((t) => t.tabId === createdInc.tab.tabId) && !helloIncAfter.tabs.some((t) => t.tabId === privateUserTab.id), "incognito hello lists only the lane's own Incognito tab, never the user's private tab");
	await runRpc(incLane, { op: "attach", tabId: createdInc.tab.tabId });
	await runRpc(incLane, { op: "send", tabId: createdInc.tab.tabId, method: "Runtime.evaluate", params: { expression: "1" } });
	assert(fake.debuggerLog.attach.includes(createdInc.tab.tabId), "incognito lane can attach and drive its own Incognito tab when enabled");
	await runRpc(incLane, { op: "group", tabIds: [createdInc.tab.tabId], title: "Inc", color: "purple" });
	assert(fake.tabs.get(createdInc.tab.tabId).groupId >= 0, "incognito lane groups its own tab inside the Incognito window");
	fake.addWindow({ id: 1, incognito: false });
	const normalWindowTab = await chrome.tabs.create({ url: "https://normal-window.example", windowId: 1 });
	let crossCtxErr = "";
	await runRpc(incLane, { op: "attach", tabId: normalWindowTab.id }).catch((e) => (crossCtxErr = e.message));
	assert(/Refused:.*not in an Incognito window/.test(crossCtxErr) && !fake.debuggerLog.attach.includes(normalWindowTab.id), "incognito worker refuses normal-window tabs (contexts never mix)");

	// Incognito worker refuses when the toggle is OFF even if Chrome allows access.
	fake = await boot(
		{ allowIncognito: false, ports: [9241], leases: { 9241: { agent: "inc", group: "Inc", since: 1, context: "incognito" } } },
		{ inIncognitoContext: true, incognitoAllowed: true, initialWindows: [{ id: 2, incognito: true, focused: true }] },
	);
	let incOffErr = "";
	await runRpc({ port: 9241, open: true }, { op: "createTab", url: "https://blocked-inc.example" }).catch((e) => (incOffErr = e.message));
	assert(/Refused: Incognito use is turned off/.test(incOffErr) && fake.tabs.size === 0, "incognito worker refuses createTab when the toggle is OFF (nothing created)");
	await Bun.sleep(15);
	assert(globalThis.__amtuWsOpened.length === 0, "incognito worker does not connect to the hub while the toggle is OFF");

	fake = await boot(
		{ allowIncognito: true },
		{ inIncognitoContext: true, incognitoAllowed: true, initialWindows: [{ id: 2, incognito: true, focused: true }] },
	);
	await Bun.sleep(15);
	assert(globalThis.__amtuWsOpened.length === 1 && globalThis.__amtuWsOpened[0].includes("context=incognito"), "incognito worker connects with context=incognito only when toggle ON + Chrome allows it");
	const openedFromIncognito = await hubOps.openIncognitoWindow().catch((e) => e.message);
	assert(/must be called from the normal extension context/.test(String(openedFromIncognito)), "openIncognitoWindow is only accepted from the normal extension worker");

	// Incognito lane reuses the blank tab of the window the hub opened for it (no stray tab/window).
	fake = await boot(
		{ allowIncognito: true, ports: [9242], leases: { 9242: { agent: "inc", group: "Inc", since: 1, context: "incognito" } }, amtuIncognitoWindowId: 5 },
		{ inIncognitoContext: true, incognitoAllowed: true, initialWindows: [{ id: 5, incognito: true, focused: true }] },
	);
	const blankTab = await chrome.tabs.create({ url: "about:blank", active: false, windowId: 5 });
	const reused = await runRpc({ port: 9242, open: true }, { op: "createTab", url: "https://reused.example" });
	assert(reused.tab.tabId === blankTab.id && reused.tab.url === "https://reused.example" && fake.store.local.amtuIncognitoWindowId === undefined, "incognito lane reuses the hub-opened blank tab instead of leaving a stray blank tab/window");
	// ---- tab removal isolation: lane cannot remove another agent's tab ----
	fake = await boot({});
	const laneX = { port: 9245, open: true };
	const laneY = { port: 9246, open: true };
	lanes.set(9245, laneX).set(9246, laneY);
	const createdX = await runRpc(laneX, { op: "createTab", url: "https://x-agent.example" });
	let crossRemoveErr = "";
	await runRpc(laneY, { op: "removeTab", tabId: createdX.tab.tabId }).catch((e) => (crossRemoveErr = e.message));
	assert(/owned by another agent/.test(crossRemoveErr), "removeTab refuses to close a tab owned by another agent");
	assert(fake.tabs.has(createdX.tab.tabId), "the other agent's tab was not removed");

	// ---- release with shareTabs:true sends tabUpdated to owner lane ----
	const ownerPosted = [];
	laneX.open = true;
	const origHubSend = globalThis.hubSend;
	globalThis.hubSend = (msg) => {
		if (msg.t === "lane" && msg.port === 9245) ownerPosted.push(msg.msg);
		origHubSend?.(msg);
	};
	await release(createdX.tab.tabId);
	globalThis.hubSend = origHubSend;
	const updatedMsg = ownerPosted.find((m) => m.t === "tabUpdated" && m.tab?.tabId === createdX.tab.tabId);
	assert(updatedMsg?.tab?.claimed === false, "releasing a tab notifies owner lane with tabUpdated (claimed: false)");

	console.log("\nall extension checks passed");
} catch (err) {
	console.error(err.stack ?? err.message);
	failed = true;
}
process.exit(failed ? 1 : 0);

async function settingsSync() {
	settings = await loadSettings();
}
