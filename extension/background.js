// Agent Multi Tab Use: one Chrome, many relay lanes.
// Each lane is the extension's side of one port's relay in the companion app, so
// every agent gets a home port. All lanes share the one hub websocket (messages
// are tagged with their port), so there is a single connection to keep alive and
// no per-port reconnect state. chrome.debugger allows one attachment per tab
// per extension, so attachments are shared: owners tracks which lanes use a tab,
// CDP events go only to those lanes, and the tab detaches when the last one leaves.
//
// Tab ownership: the relay attaches every tab for discovery, so attach is not a
// claim. A lane claims a tab when it creates it or asks to group it (the relay
// groups exactly the tabs an agent drives). A claimed tab is hidden from every
// other lane (they get tabRemoved) until the owner ungroups it or is released.
// Ownership is kept in chrome.storage.session, so a service-worker restart (Chrome
// stops idle workers) or an app restart doesn't take agents' tabs away.
//
// Groups: each port's lease names the Chrome tab group its tabs go in; ports
// leased under the same name share one group.
var MAX_PORTS = 250;
// Never handed out: Chrome's usual remote-debugging ports (the user's own Chrome may
// listen on one) and Node's inspector. Mirrors RESERVED_PORTS in the companion app.
var RESERVED_PORTS = [9222, 9226, 9229];
var DEFAULT_PORTS = Array.from({ length: 13 }, (_, i) => 9224 + i).filter((p) => !RESERVED_PORTS.includes(p)).slice(0, 10);
var COLORS = ["blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange", "grey"];
var lanes = new Map();
var owners = new Map();
var claims = new Map();
// Tab -> port that opened it. Releasing a port closes only the tabs that port opened and still owns;
// tabs it adopted (from the user, or left behind by another agent) are handed back open.
var createdTabs = new Map();
// Tabs an agent opened that the user has since looked at: release hands these back instead of closing them.
var seenTabs = new Set();
var settings = { ports: [], leases: {}, groupColors: {}, shareTabs: true, allowIncognito: false };

// ---- context guard ---------------------------------------------------------
// Two separate Chrome contexts exist in "split" incognito mode: the normal
// worker (IS_INCOGNITO false) and the Incognito worker (IS_INCOGNITO true).
// When the user toggle is OFF (default) or Chrome has not allowed incognito
// access, the Incognito worker refuses every RPC and never connects. Each
// worker only ever touches tabs/windows of its own context, creates tabs in an
// explicit window of that context, and refuses + logs anything from the other.
var mainWindowId = null;
var mainWindowLoaded = false;
var verifiedContextTabs = new Set();

function logGuard(message, data) {
  try { hubSend({ t: "log", message: `guard: ${message}`, data }); } catch {}
}
async function incognitoUsable() {
  const stored = await chrome.storage.local.get({ allowIncognito: false }).catch(() => ({ allowIncognito: false }));
  settings.allowIncognito = stored?.allowIncognito === true;
  return (await incognitoStatus()).incognitoEnabled;
}
async function contextWindows() {
  if (!chrome.windows?.getAll)
    return [];
  const wins = await chrome.windows.getAll({ windowTypes: ["normal"] }).catch(() => []);
  return (Array.isArray(wins) ? wins : []).filter((w) => w && w.type === "normal" && (w.incognito === true) === IS_INCOGNITO);
}
function rememberMainWindow(win) {
  if (!win || win.type !== "normal" || (win.incognito === true) !== IS_INCOGNITO || typeof win.id !== "number")
    return;
  mainWindowId = win.id;
  chrome.storage.session.set({ mainWindowId }).catch(() => {});
}
async function mainContextWindow() {
  if (!mainWindowLoaded) {
    mainWindowLoaded = true;
    const stored = await chrome.storage.session.get("mainWindowId").catch(() => null);
    if (stored && Number.isInteger(stored.mainWindowId))
      mainWindowId = stored.mainWindowId;
  }
  const wins = await contextWindows();
  const byId = new Map(wins.map((w) => [w.id, w]));
  if (mainWindowId !== null && byId.has(mainWindowId))
    return byId.get(mainWindowId);
  const focused = await chrome.windows?.getLastFocused?.({ windowTypes: ["normal"] }).catch(() => null);
  if (focused && focused.type === "normal" && (focused.incognito === true) === IS_INCOGNITO && byId.has(focused.id)) {
    rememberMainWindow(focused);
    return focused;
  }
  if (!wins.length)
    return null;
  // No remembered or focused window in this context: prefer the window that already
  // holds agent tabs (or a group), otherwise the oldest window of this context.
  let pick = null;
  try {
    const tabs = (await chrome.tabs.query({})).filter((t) => (t.incognito === true) === IS_INCOGNITO && byId.has(t.windowId));
    const claimed = new Set([...(typeof claims !== "undefined" ? claims.keys() : []), ...(typeof createdTabs !== "undefined" ? createdTabs.keys() : [])]);
    pick = wins.find((w) => tabs.some((t) => t.windowId === w.id && (claimed.has(t.id) || t.groupId >= 0))) ?? null;
  } catch {}
  pick ??= [...wins].sort((a, b) => a.id - b.id)[0];
  rememberMainWindow(pick);
  return pick;
}
async function contextTabOrRefuse(tabId, op) {
  if (verifiedContextTabs.has(tabId))
    return null;
  const tab = await chrome.tabs.get(tabId);
  const winIds = await ownContextWindowIdSet();
  if (!isContextTab(tab, winIds)) {
    const what = IS_INCOGNITO ? "a non-Incognito tab" : "an Incognito/private or non-normal tab";
    logGuard(`refused ${op} on ${what}`, { op, tabId, windowId: tab.windowId, context: CONTEXT });
    throw new Error(IS_INCOGNITO
      ? `Refused: tab ${tabId} is not in an Incognito window. This Incognito lane only controls tabs in its own Incognito context and never touches normal Chrome windows.`
      : `Refused: tab ${tabId} is in an Incognito/private window (or a non-normal Chrome window). Agent Multi Tab Use only works in your main normal Chrome window and never attaches to or controls private tabs.`);
  }
  verifiedContextTabs.add(tabId);
  return tab;
}
async function closeMarkedIncognitoWindowIfIdle() {
  if (!IS_INCOGNITO)
    return;
  const { amtuIncognitoWindowId } = await chrome.storage.local.get("amtuIncognitoWindowId").catch(() => ({}));
  if (!amtuIncognitoWindowId)
    return;
  const tabs = await chrome.tabs.query({ windowId: amtuIncognitoWindowId }).catch(() => []);
  if (!tabs.length) {
    await chrome.storage.local.remove("amtuIncognitoWindowId").catch(() => {});
    return;
  }
  const hasAgentTab = tabs.some((t) => t.id !== undefined && (claims.has(t.id) || createdTabs.has(t.id)));
  const onlyBlank = tabs.every((t) => /^(about:blank|chrome:\/\/newtab\/?)$/i.test(t.url || t.pendingUrl || ""));
  if (!hasAgentTab && onlyBlank) {
    await chrome.windows.remove(amtuIncognitoWindowId).catch(() => {});
    await chrome.storage.local.remove("amtuIncognitoWindowId").catch(() => {});
  }
}
async function createContextTab(url) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const win = await mainContextWindow();
    if (!win) {
      logGuard(`refused createTab: no ${CONTEXT} Chrome window is open`);
      throw new Error(IS_INCOGNITO
        ? "Refused: no Incognito window is open for this Incognito lane. The hub opens one when an Incognito lane is claimed; retry the claim."
        : "Refused: no normal Chrome window is open (only an Incognito/private window, or none). Agent Multi Tab Use only opens tabs in your main normal Chrome window.");
    }
    let tab = null;
    if (IS_INCOGNITO) {
      // Reuse the blank tab of a window AMTU opened for this Incognito lane, so no stray
      // blank tab/window is left behind and the window closes itself when the agent tab closes.
      const marker = await chrome.storage.local.get("amtuIncognitoWindowId").catch(() => ({}));
      if (marker?.amtuIncognitoWindowId === win.id) {
        const tabs = await chrome.tabs.query({ windowId: win.id }).catch(() => []);
        const blank = tabs.find((t) => t.id !== undefined && !claims.has(t.id) && !createdTabs.has(t.id) && /^(about:blank|chrome:\/\/newtab\/?)$/i.test(t.url || ""));
        if (blank) {
          try {
            tab = await chrome.tabs.update(blank.id, { url });
            await chrome.storage.local.remove("amtuIncognitoWindowId");
          } catch {
            tab = null;
          }
        }
      }
    }
    if (!tab) {
      try {
        tab = await chrome.tabs.create({ url, active: false, windowId: win.id });
      } catch (err) {
        if (attempt === 0 && /no window|invalid window|window.*(closed|removed)/i.test(String(err?.message ?? err))) {
          mainWindowId = null;
          continue;
        }
        throw err;
      }
    }
    if ((tab.incognito === true) !== IS_INCOGNITO || tab.windowId !== win.id) {
      if (tab.id !== undefined)
        await chrome.tabs.remove(tab.id).catch(() => {});
      logGuard(`refused createTab: new tab did not land in the ${CONTEXT} context`, { op: "createTab", context: CONTEXT, windowId: win.id, tabId: tab.id, tabWindowId: tab.windowId });
      throw new Error(IS_INCOGNITO
        ? "Refused: the new tab did not open in this Incognito context. It was closed; nothing was opened in a normal Chrome window."
        : "Refused: the new tab did not land in your main normal Chrome window (Incognito/private or another window). It was closed; nothing was opened.");
    }
    if (tab.id !== undefined)
      verifiedContextTabs.add(tab.id);
    return tab;
  }
  logGuard(`refused createTab: ${CONTEXT} window went away`);
  throw new Error(IS_INCOGNITO
    ? "Refused: the Incognito window went away before the tab could be opened. Nothing was opened."
    : "Refused: the main normal Chrome window closed before the tab could be opened. Nothing was opened in Incognito or any other window.");
}

function validPort(port) {
  return Number.isInteger(port) && port > 0 && port <= 65535 && !RESERVED_PORTS.includes(port);
}
async function loadSettings() {
  // shareTabs is on unless the user turned it off. allowIncognito (agents may use
  // Incognito windows) is OFF unless the user turned the extension toggle ON.
  const stored = await chrome.storage.local.get({ ports: DEFAULT_PORTS, leases: {}, groupColors: {}, shareTabs: true, groups: null, allowIncognito: false });
  const ports = [...new Set((Array.isArray(stored.ports) ? stored.ports : DEFAULT_PORTS).map(Number).filter(validPort))].slice(0, MAX_PORTS);
  let leases = stored.leases && typeof stored.leases === "object" ? { ...stored.leases } : {};
  for (const port of RESERVED_PORTS)
    delete leases[port];
  const groupColors = stored.groupColors && typeof stored.groupColors === "object" ? { ...stored.groupColors } : {};
  // Up to 1.5, named groups owned their ports and leases were bare agent names.
  if (Array.isArray(stored.groups)) {
    for (const g of stored.groups) {
      if (g && typeof g.name === "string" && COLORS.includes(g.color))
        groupColors[g.name] ??= g.color;
    }
    leases = Object.fromEntries(Object.entries(leases).map(([port, lease]) => [
      port,
      typeof lease === "string" ? { agent: lease, group: stored.groups.find((g) => g?.ports?.includes(Number(port)))?.name ?? null, since: Date.now() } : lease
    ]));
    await chrome.storage.local.set({ leases, groupColors });
    await chrome.storage.local.remove(["groups", "closeTabsOnRelease"]);
  }
  return { ports, leases, groupColors, shareTabs: stored.shareTabs !== false, allowIncognito: stored.allowIncognito === true };
}
var tabStateSaving = null;
function saveTabState() {
  tabStateSaving ??= Promise.resolve().then(() => {
    tabStateSaving = null;
    return chrome.storage.session.set({ tabState: { claims: [...claims], created: [...createdTabs], seen: [...seenTabs] } });
  }).catch(() => {});
}
async function loadTabState() {
  const [{ tabState } = {}, tabs, winIds] = await Promise.all([chrome.storage.session.get("tabState").catch(() => ({})), chrome.tabs.query({}), ownContextWindowIdSet()]);
  const alive = new Set(tabs.filter((tab) => isContextTab(tab, winIds)).map((tab) => tab.id));
  for (const [tabId, port] of tabState?.claims ?? []) {
    if (alive.has(tabId))
      claims.set(tabId, port);
  }
  for (const [tabId, port] of tabState?.created ?? []) {
    if (alive.has(tabId))
      createdTabs.set(tabId, port);
  }
  for (const tabId of tabState?.seen ?? []) {
    if (alive.has(tabId))
      seenTabs.add(tabId);
  }
}
function laneLook(port) {
  const title = settings.leases[port]?.group;
  if (title) {
    const named = Object.keys(settings.groupColors).find((name) => name.toLowerCase() === title.toLowerCase());
    return { title, color: settings.groupColors[named] ?? "grey" };
  }
  // A port nobody claimed (an agent dialed the number directly): its tabs share the one
  // "Agents" group instead of a "Port <n>" group per port.
  const named = Object.keys(settings.groupColors).find((name) => name.toLowerCase() === "agents");
  return { title: "Agents", color: settings.groupColors[named] ?? "grey" };
}
function snapshot(tab) {
  if (tab.id === undefined)
    return null;
  return {
    tabId: tab.id,
    url: tab.url ?? tab.pendingUrl ?? "",
    title: tab.title ?? "",
    active: tab.active,
    windowId: tab.windowId,
    pinned: tab.pinned,
    groupId: tab.groupId,
    incognito: tab.incognito === true,
    sleeping: tab.discarded === true || tab.frozen === true
  };
}
// Chrome's own target id per tab, so the relay can use real ids (Playwright
// needs page target id == main frame id). Read without attaching a debugger.
var targetIds = new Map();
async function withTargetId(snap) {
  if (!snap)
    return snap;
  if (!targetIds.has(snap.tabId)) {
    for (const t of await chrome.debugger.getTargets().catch(() => [])) {
      if (t.tabId !== undefined && t.type === "page")
        targetIds.set(t.tabId, t.id);
    }
  }
  const targetId = targetIds.get(snap.tabId);
  return targetId ? { ...snap, targetId } : snap;
}
function post(lane, msg) {
  if (lane?.open)
    hubSend({ t: "lane", port: lane.port, msg });
}
function broadcast(msg) {
  for (const lane of lanes.values())
    post(lane, msg);
}
function postToOwners(tabId, msg) {
  for (const port of owners.get(tabId) ?? [])
    post(lanes.get(port), msg);
}
// Private by default: an agent sees only tabs it opened. With "shareTabs" on,
// it also sees the user's own (unclaimed) normal tabs, never another agent's.
// Incognito workers never expose the user's own private tabs to agents: only tabs
// an Incognito lane opened itself are visible.
function visibleTo(lane, tabId) {
  const owner = claims.get(tabId);
  if (owner !== undefined)
    return owner === lane.port;
  return IS_INCOGNITO ? false : !!settings.shareTabs;
}
function postVisible(tabId, msg) {
  for (const lane of lanes.values()) {
    if (visibleTo(lane, tabId))
      post(lane, msg);
  }
}
function claimedBy(port) {
  return [...claims].filter(([, owner]) => owner === port).map(([tabId]) => tabId);
}
function claim(lane, tabId) {
  const owner = claims.get(tabId);
  if (owner !== undefined)
    return owner === lane.port;
  claims.set(tabId, lane.port);
  saveTabState();
  // Memory Saver would put an agent's background tab to sleep mid-task.
  chrome.tabs.update(tabId, { autoDiscardable: false }).catch(() => {});
  for (const other of lanes.values()) {
    if (other !== lane)
      post(other, { t: "tabRemoved", tabId });
  }
  refreshStatus();
  return true;
}
async function release(tabId) {
  const owner = claims.get(tabId);
  if (owner === undefined)
    return;
  claims.delete(tabId);
  saveTabState();
  chrome.tabs.update(tabId, { autoDiscardable: true }).catch(() => {});
  refreshStatus();
  // The old owner's relay must forget it too, or its port keeps listing the tab to whoever holds the port next.
  const ownerLane = lanes.get(owner);
  if (ownerLane && !visibleTo(ownerLane, tabId))
    post(ownerLane, { t: "tabRemoved", tabId });
  const snap = await chrome.tabs.get(tabId).then(snapshot, () => null).then(withTargetId);
  if (!snap)
    return;
  for (const lane of lanes.values()) {
    if (lane.port !== owner && visibleTo(lane, tabId))
      post(lane, { t: "tabCreated", tab: snap });
    else if (lane.port === owner && visibleTo(lane, tabId))
      post(lane, { t: "tabUpdated", tab: { ...snap, claimed: false } });
  }
}
async function refreshStatus() {
  const laneStatus = [...lanes.values()].map((lane) => ({
    port: lane.port,
    open: lane.open,
    tabs: claimedBy(lane.port).length
  }));
  const live = laneStatus.filter((lane) => lane.open).length;
  try {
    await chrome.storage.session.set({ laneStatus });
    await chrome.action.setBadgeText({ text: live ? String(live) : "" });
    await chrome.action.setBadgeBackgroundColor({ color: "#1f9d55" });
  } catch {}
}
var groupOps = Promise.resolve();
function enqueueGroupOp(fn) {
  const result = groupOps.then(fn, fn);
  groupOps = result.catch(() => {});
  return result;
}
async function groupTabs(tabIds, title, color) {
  const winIds = await ownContextWindowIdSet();
  const byWindow = new Map;
  for (const tabId of tabIds) {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab.pinned || tab.id === undefined)
        continue;
      if (!isContextTab(tab, winIds)) {
        logGuard(`refused to group a tab outside the ${CONTEXT} context`, { op: "group", tabId: tab.id, windowId: tab.windowId, context: CONTEXT });
        continue;
      }
      const bucket = byWindow.get(tab.windowId) ?? [];
      bucket.push(tab.id);
      byWindow.set(tab.windowId, bucket);
    } catch {}
  }
  const grouped = {};
  for (const [windowId, ids] of byWindow) {
    const existing = await groupsTitled(title, windowId);
    const groupId = existing[0] ? await chrome.tabs.group({ tabIds: ids, groupId: existing[0].id }) : await chrome.tabs.group({ tabIds: ids });
    await chrome.tabGroups.update(groupId, { title, color });
    await mergeInto(groupId, existing.slice(1));
    for (const id of ids)
      grouped[String(id)] = groupId;
  }
  return { grouped };
}
// Groups with exactly this title in a window, oldest (lowest id) first. tabGroups.query's
// title is a pattern, so compare exactly here.
async function groupsTitled(title, windowId) {
  const all = await chrome.tabGroups.query({ windowId }).catch(() => []);
  return all.filter((g) => g.title === title).sort((a, b) => a.id - b.id);
}
// Folds duplicate groups (same title, same window) into one: one group per agent.
async function mergeInto(groupId, duplicates) {
  for (const dup of duplicates) {
    if (dup.id === groupId)
      continue;
    const tabs = await chrome.tabs.query({ groupId: dup.id }).catch(() => []);
    const ids = tabs.map((t) => t.id).filter((id) => id !== undefined);
    if (ids.length)
      await chrome.tabs.group({ tabIds: ids, groupId }).catch(() => {});
  }
}
async function dedupeGroups() {
  const winIds = await ownContextWindowIdSet();
  const all = (await chrome.tabGroups.query({}).catch(() => [])).filter((g) => isContextWindowId(g.windowId, winIds));
  const byKey = new Map();
  for (const g of all.sort((a, b) => a.id - b.id)) {
    if (!g.title)
      continue;
    const key = `${g.windowId}\u0000${g.title}`;
    byKey.set(key, [...byKey.get(key) ?? [], g]);
  }
  for (const list of byKey.values()) {
    if (list.length > 1)
      await mergeInto(list[0].id, list.slice(1));
  }
}
// Renaming/recoloring updates the Chrome group in place. Moving tabs to a new
// group would change their groupId, which the relay reads as the user dragging
// them out (permanent opt-out).
async function restyleGroups() {
  for (const lane of lanes.values()) {
    const look = laneLook(lane.port);
    const groupIds = new Set();
    for (const tabId of claimedBy(lane.port)) {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (tab && tab.groupId >= 0)
        groupIds.add(tab.groupId);
    }
    for (const groupId of groupIds)
      await chrome.tabGroups.update(groupId, look).catch(() => {});
  }
  // A rename can leave two groups with one title (a port's lease changed hands): fold them.
  await dedupeGroups();
}
async function buildHello(lane) {
  const [tabs, targets, winIds] = await Promise.all([chrome.tabs.query({}), chrome.debugger.getTargets(), ownContextWindowIdSet()]);
  for (const t of targets) {
    if (t.tabId !== undefined && t.type === "page")
      targetIds.set(t.tabId, t.id);
  }
  const contextTabs = tabs.filter((tab) => isContextTab(tab, winIds));
  const contextTabIds = new Set(contextTabs.map((tab) => tab.id));
  // "claimed" lets a restarted app restore which tabs this port drives.
  const snapshots = contextTabs.map(snapshot).filter((snap) => snap && visibleTo(lane, snap.tabId)).map((snap) => ({
    ...snap,
    ...targetIds.has(snap.tabId) ? { targetId: targetIds.get(snap.tabId) } : {},
    ...claims.get(snap.tabId) === lane.port ? { claimed: true } : {}
  }));
  const attachedTabIds = targets.filter((target) => target.attached && target.tabId !== undefined && contextTabIds.has(target.tabId) && owners.get(target.tabId)?.has(lane.port)).map((target) => target.tabId);
  const versionMatch = /Chrome\/[\d.]+/.exec(navigator.userAgent);
  return {
    t: "hello",
    userAgent: navigator.userAgent,
    browserVersion: versionMatch?.[0] ?? "Chrome/unknown",
    tabs: snapshots,
    attachedTabIds
  };
}
// A tab Memory Saver discarded has no page to debug; reload it first.
async function wake(tabId) {
  if (!(await chrome.tabs.get(tabId)).discarded)
    return;
  await chrome.tabs.reload(tabId);
  for (let i = 0; i < 50 && (await chrome.tabs.get(tabId)).status !== "complete"; i++)
    await new Promise((resolve) => setTimeout(resolve, 200));
}
// Chrome refuses (and drops) a debugger on any page holding another extension's frame:
// Bitwarden's autofill menu, coupon finders. In agent tabs only, mark form fields with the
// password managers' "skip this field" attributes so their menus never open (Bitwarden
// honors data-bwignore once "Allow websites to exclude fields to autofill" is on), and
// remove any such frame that still gets inserted. The user's tabs are untouched.
// ponytail: re-injected per navigation, so a frame an extension adds at document_start
// can win the race; and a shadow root attached after its host is in the page is missed.
// Removing a frame races Chrome's own check, so the relay reattaches after a drop anyway.
function guardForeignFrames(tabId, frameId) {
  return chrome.scripting.executeScript({
    target: frameId === undefined ? { tabId, allFrames: true } : { tabId, frameIds: [frameId] },
    injectImmediately: true,
    args: [`chrome-extension://${chrome.runtime.id}/`],
    func: (own) => {
      if (globalThis.__amtuFrameGuard)
        return;
      globalThis.__amtuFrameGuard = true;
      const seen = new WeakSet();
      const foreign = (el) => {
        const url = el.src || el.data || "";
        return /^(IFRAME|FRAME|EMBED|OBJECT)$/.test(el.tagName) && url.startsWith("chrome-extension://") && !url.startsWith(own);
      };
      const check = (node) => {
        if (node.nodeType !== 1)
          return;
        for (const el of [node, ...node.querySelectorAll("*")]) {
          if (foreign(el)) {
            el.remove();
            continue;
          }
          if (/^(INPUT|TEXTAREA|SELECT|FORM)$/.test(el.tagName)) {
            el.setAttribute("data-bwignore", "");
            el.setAttribute("data-lpignore", "true");
            el.setAttribute("data-1p-ignore", "");
          }
          const root = chrome.dom.openOrClosedShadowRoot(el);
          if (root && !seen.has(root)) {
            seen.add(root);
            watch(root);
            [...root.children].forEach(check);
          }
        }
      };
      const watch = (root) => new MutationObserver((records) => {
        for (const r of records)
          r.type === "attributes" ? check(r.target) : r.addedNodes.forEach(check);
      }).observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["src", "data"] });
      watch(document);
      check(document.documentElement);
    }
  }).catch(() => {});
}
chrome.webNavigation.onCommitted.addListener(({ tabId, frameId }) => {
  if (claims.has(tabId))
    void guardForeignFrames(tabId, frameId);
});
async function attachFor(lane, tabId) {
  const set = owners.get(tabId);
  if (set?.size) {
    set.add(lane.port);
    return;
  }
  await wake(tabId);
  await guardForeignFrames(tabId);
  // A frame the guard just removed can take a moment to be torn down: retry once.
  const attach = () => chrome.debugger.attach({ tabId }, "1.3").catch(async (err) => {
    if (!String(err?.message ?? err).includes("different extension"))
      throw err;
    await new Promise((resolve) => setTimeout(resolve, 300));
    return chrome.debugger.attach({ tabId }, "1.3");
  });
  try {
    await attach();
  } catch (err) {
    // ponytail: after a service-worker restart owners is empty but Chrome may still
    // hold our attachment; adopt it. Ceiling: also adopts a DevTools/other-extension
    // attach, whose commands then fail on send instead of here.
    if (!String(err?.message ?? err).includes("already attached"))
      throw err;
  }
  owners.set(tabId, new Set([lane.port]));
}
async function detachFor(port, tabId) {
  const set = owners.get(tabId);
  if (!set?.delete(port) || set.size > 0)
    return;
  owners.delete(tabId);
  await chrome.debugger.detach({ tabId }).catch(() => {});
}
async function runRpc(lane, msg) {
  // The Incognito worker refuses every tab/drive operation unless the user's toggle
  // is ON and Chrome allows incognito access; OFF is the default and stays blocked.
  if (IS_INCOGNITO && msg.op !== "detach") {
    if (!(await incognitoUsable())) {
      logGuard(`refused ${msg.op} in Incognito: incognito use is off or Chrome has not allowed it`, { op: msg.op, context: "incognito" });
      throw new Error("Refused: Incognito use is turned off or Chrome has not allowed Agent Multi Tab Use in Incognito. Nothing was done in any Incognito window.");
    }
  }
  switch (msg.op) {
    case "attach":
      await contextTabOrRefuse(msg.tabId, "attach");
      await attachFor(lane, msg.tabId);
      return {};
    case "detach":
      // Detaching is cleanup only (never exposes or drives a tab); allow it so a
      // private tab can always be let go.
      await detachFor(lane.port, msg.tabId);
      return {};
    case "send":
      // Refuse a command aimed at a tab outside this worker's context before anything is attached or sent.
      await contextTabOrRefuse(msg.tabId, "send");
      // Agents work in the background: never let one pull the user's view to its tab.
      if (msg.method === "Page.bringToFront")
        return {};
      // Chrome can drop the debugger on its own (renderer swap, worker restart); attach again instead of failing.
      if (!owners.get(msg.tabId)?.has(lane.port))
        await attachFor(lane, msg.tabId);
      return await chrome.debugger.sendCommand(msg.sessionId ? { tabId: msg.tabId, sessionId: msg.sessionId } : { tabId: msg.tabId }, msg.method, msg.params);
    case "createTab": {
      const creating = (async () => {
        const tab = await createContextTab(msg.url);
        const snap = await withTargetId(snapshot(tab));
        if (!snap)
          throw new Error("created tab has no id");
        claim(lane, snap.tabId);
        createdTabs.set(snap.tabId, lane.port);
        saveTabState();
        return { tab: snap };
      })();
      inflightCreates.add(creating);
      try {
        return await creating;
      } finally {
        inflightCreates.delete(creating);
      }
    }
    case "removeTab":
      await contextTabOrRefuse(msg.tabId, "removeTab");
      if (claims.has(msg.tabId) && claims.get(msg.tabId) !== lane.port) {
        throw new Error(`Refused: tab ${msg.tabId} is owned by another agent`);
      }
      if (!visibleTo(lane, msg.tabId)) {
        throw new Error(`Refused: tab ${msg.tabId} is not visible to port ${lane.port}`);
      }
      await ungroupThenClose(msg.tabId);
      await closeMarkedIncognitoWindowIfIdle().catch(() => {});
      return {};
    case "activateTab":
      await contextTabOrRefuse(msg.tabId, "activateTab");
      // ponytail: agents never switch the user's active tab or window focus. If a
      // "let agents bring tabs to front" option is ever wanted, gate this on a setting.
      return {};
    case "group": {
      // Check every tab first so a mixed request can't claim tabs before being refused.
      for (const tabId of msg.tabIds)
        await contextTabOrRefuse(tabId, "group");
      const mine = msg.tabIds.filter((tabId) => claim(lane, tabId));
      const look = laneLook(lane.port);
      return await enqueueGroupOp(() => groupTabs(mine, look.title, look.color));
    }
    case "ungroup": {
      const mine = [];
      for (const tabId of msg.tabIds) {
        if (claims.get(tabId) !== lane.port)
          continue;
        await contextTabOrRefuse(tabId, "ungroup");
        mine.push(tabId);
      }
      await enqueueGroupOp(() => chrome.tabs.ungroup(mine).catch(() => {}));
      await Promise.all(mine.map(release));
      return {};
    }
  }
}
// Agents' new tabs fire tabs.onCreated before createTab has claimed them; other
// lanes must not see them in that gap.
var inflightCreates = new Set();
function handleRelayMessage(lane, msg) {
  if (!lane || !msg || msg.t !== "rpc")
    return;
  runRpc(lane, msg).then((result) => post(lane, { t: "rpcResult", id: msg.id, ok: true, result })).catch((err) => {
    post(lane, { t: "rpcResult", id: msg.id, ok: false, error: err instanceof Error ? err.message : String(err) });
  });
}
// The app opened this port's relay: say hello (the tabs this port may see).
function laneOpened(port) {
  // A port claimed a moment ago can open before storage.onChanged has added its lane.
  if (!lanes.has(port))
    lanes.set(port, { port, open: false });
  const lane = lanes.get(port);
  lane.open = true;
  refreshStatus();
  sendHello(lane);
}
function sendHello(lane) {
  buildHello(lane).then((hello) => post(lane, hello)).catch(() => {
    setTimeout(() => lane.open && sendHello(lane), 1000);
  });
}
function lanesClosed() {
  for (const lane of lanes.values())
    lane.open = false;
  refreshStatus();
}
// Hands a port's tabs back to the user: out of its group, unclaimed, debugger off.
async function releasePortTabs(port) {
  const mine = claimedBy(port);
  if (mine.length)
    await enqueueGroupOp(() => chrome.tabs.ungroup(mine).catch(() => {}));
  await Promise.all(mine.map(release));
  for (const tabId of [...owners.keys()])
    await detachFor(port, tabId);
}
async function dropLane(lane) {
  lanes.delete(lane.port);
  await releasePortTabs(lane.port);
}
// Claims left on ports nobody leases (from before release handed tabs back) would go to the port's next agent.
async function releaseUnleasedTabs() {
  for (const port of new Set(claims.values())) {
    if (!settings.leases[port])
      await releasePortTabs(port);
  }
}
async function applySettings() {
  const next = await loadSettings();
  // A visibility change only needs a fresh tab list per relay, never a disconnect.
  const visibilityChanged = next.shareTabs !== settings.shareTabs;
  settings = next;
  for (const lane of [...lanes.values()]) {
    if (!settings.ports.includes(lane.port))
      await dropLane(lane);
    else if (visibilityChanged && lane.open)
      sendHello(lane);
  }
  for (const port of settings.ports) {
    if (!lanes.has(port))
      lanes.set(port, { port, open: false });
  }
  refreshStatus();
  enqueueGroupOp(restyleGroups).catch(() => {});
  pushPortsToHub();
}
importScripts("hub-client.js");
var ready = null;
function start() {
  ready ??= loadTabState().then(applySettings).then(releaseUnleasedTabs);
  return ready.then(connectHub);
}
chrome.debugger.onEvent.addListener((source, method, params) => {
  if (source.tabId !== undefined)
    postToOwners(source.tabId, { t: "cdpEvent", tabId: source.tabId, sessionId: source.sessionId, method, params });
});
chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId === undefined)
    return;
  postToOwners(source.tabId, { t: "detached", tabId: source.tabId, reason });
  owners.delete(source.tabId);
});
// A tab an agent's page opened (target=_blank link, window.open) is that agent's: it
// stays in the agent's group, hidden from others, and closes with its other tabs.
// webNavigation names the source tab reliably; a tab's openerTabId can point at a
// tab id that no longer exists, and the new tab isn't always placed next to it.
async function adoptSpawned(tabId, sourceTabId) {
  const owner = claims.get(sourceTabId);
  if (owner === undefined || claims.has(tabId) || !lanes.has(owner))
    return;
  const spawned = await chrome.tabs.get(tabId).catch(() => null);
  const winIds = await ownContextWindowIdSet();
  if (!spawned || !isContextTab(spawned, winIds))
    return;
  verifiedContextTabs.add(tabId);
  claim(lanes.get(owner), tabId);
  createdTabs.set(tabId, owner);
  saveTabState();
  const snap = await withTargetId(snapshot(spawned));
  if (snap)
    postTab("tabUpdated", snap);
}
function postTab(t, snap) {
  if (!snap || (snap.incognito === true) !== IS_INCOGNITO)
    return;
  postVisible(snap.tabId, { t, tab: claims.has(snap.tabId) ? { ...snap, claimed: true } : snap });
}
chrome.webNavigation.onCreatedNavigationTarget.addListener(({ sourceTabId, tabId }) => void adoptSpawned(tabId, sourceTabId));
chrome.tabs.onCreated.addListener(async (tab) => {
  await Promise.allSettled([...inflightCreates]);
  if ((tab.incognito === true) !== IS_INCOGNITO)
    return;
  if (tab.id !== undefined && tab.openerTabId !== undefined)
    await adoptSpawned(tab.id, tab.openerTabId);
  const winIds = await ownContextWindowIdSet();
  if (!isContextTab(tab, winIds))
    return;
  const snap = await withTargetId(snapshot(tab));
  if (snap)
    postTab("tabCreated", snap);
});
chrome.tabs.onActivated.addListener(({ tabId }) => {
  if (createdTabs.has(tabId) && !seenTabs.has(tabId)) {
    seenTabs.add(tabId);
    saveTabState();
  }
});
chrome.tabs.onUpdated.addListener(async (_tabId, _changeInfo, tab) => {
  if ((tab.incognito === true) !== IS_INCOGNITO)
    return;
  const snap = await withTargetId(snapshot(tab));
  if (snap)
    postTab("tabUpdated", snap);
});
chrome.tabs.onRemoved.addListener((tabId) => {
  broadcast({ t: "tabRemoved", tabId });
  owners.delete(tabId);
  targetIds.delete(tabId);
  createdTabs.delete(tabId);
  seenTabs.delete(tabId);
  verifiedContextTabs.delete(tabId);
  if (claims.delete(tabId))
    refreshStatus();
  saveTabState();
});
if (chrome.windows?.onFocusChanged?.addListener) {
  chrome.windows.onFocusChanged.addListener((windowId) => {
    if (windowId === chrome.windows.WINDOW_ID_NONE)
      return;
    chrome.windows.get(windowId).then((win) => rememberMainWindow(win)).catch(() => {});
  });
}
chrome.alarms.create("amtu-keepalive", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "amtu-keepalive")
    start();
});
chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local")
    return;
  ready = applySettings();
  if (IS_INCOGNITO && changes.allowIncognito) {
    if (changes.allowIncognito.newValue === true) {
      connectHub();
    } else {
      disconnectHub();
      // Stop controlling any Incognito tabs immediately and loop back to the user.
      Promise.all([...new Set(claims.values())].map((port) => releasePortTabs(port))).catch(() => {});
    }
  }
});
chrome.action.onClicked.addListener(() => void chrome.runtime.openOptionsPage());
chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === "install" && !IS_INCOGNITO)
    createContextTab("welcome.html").catch(() => {});
  start();
});
chrome.runtime.onStartup.addListener(() => void start());
start();
