// Link to the companion app. Agents call the app's HTTP API; the app forwards
// each call here so ports and leases live in the same storage the extension
// page reads. Ops run one at a time so two agents can't grab the same port.
// The same socket carries every port's relay traffic ({t:"lane", port, msg}).
//
// Model: ports are one shared pool. A lease ({agent, group, since}) says who
// holds a port and which Chrome tab group its tabs go in; a released port goes
// back to the pool. Groups aren't configured anywhere: the name an agent claims
// with is the group, and groupColors only remembers each name's color.
var HUB_URL = "ws://127.0.0.1:9223/ext";
var hub = { ws: null, delay: 1000 };
var hubQueue = Promise.resolve();
var DEFAULT_GROUP = "Agents";
var POOL_FLOOR = 10;
var POOL_SPARE = 3;
// Sub groups: Chrome can't nest tab groups, so a sub group is its own group titled "Parent › Name".
var SUB_SEPARATOR = " › ";
var OP_TIMEOUT_MS = 9000;

// Chrome's "split" incognito mode runs this script in two separate service
// workers: the normal context (IS_INCOGNITO false) and, only when Chrome allows
// incognito access, the Incognito context (IS_INCOGNITO true). Each context only
// sees its own windows/tabs. AMTU keeps them apart: a lane/port is either normal
// or Incognito, never both, and the incognito context only runs when the user
// turned the extension toggle ON and Chrome allowed incognito access.
var IS_INCOGNITO = (() => {
  try { return chrome.extension?.inIncognitoContext === true; } catch { return false; }
})();
var CONTEXT = IS_INCOGNITO ? "incognito" : "normal";
function leaseContext(lease) {
  return lease?.context === "incognito" ? "incognito" : "normal";
}
async function incognitoStatus(toggleOverride) {
  const manifest = chrome.runtime?.getManifest?.() ?? {};
  // split mode is required: the incognito process must be separate so tabs/groups can never mix.
  const modeOk = manifest.incognito === "split" || (IS_INCOGNITO && manifest.incognito === undefined);
  let allowed = false;
  try {
    if (typeof chrome.extension?.isAllowedIncognitoAccess === "function")
      allowed = !!(await chrome.extension.isAllowedIncognitoAccess());
  } catch {}
  const toggle = typeof toggleOverride === "boolean" ? toggleOverride : settings?.allowIncognito === true;
  return { incognitoToggle: toggle, incognitoAllowed: allowed, incognitoEnabled: toggle && allowed && modeOk };
}
function incognitoExtensionsUrl() {
  return `chrome://extensions/?id=${chrome.runtime?.id ?? "<extension id>"}`;
}

// Tabs in this worker's own context only: normal windows for the normal worker,
// Incognito windows for the Incognito worker.
async function ownContextWindowIdSet() {
  try {
    if (!chrome.windows?.getAll)
      return null;
    const wins = await chrome.windows.getAll({ windowTypes: ["normal"] });
    if (!Array.isArray(wins))
      return null;
    return new Set(wins.filter((w) => w && w.type === "normal" && (w.incognito === true) === IS_INCOGNITO).map((w) => w.id));
  } catch {
    return null;
  }
}
function isContextTab(tab, windowIds) {
  if (!tab || tab.id === undefined)
    return false;
  if ((tab.incognito === true) !== IS_INCOGNITO)
    return false;
  if (windowIds && !windowIds.has(tab.windowId))
    return false;
  return true;
}
function isContextWindowId(windowId, windowIds) {
  return !windowIds || windowIds.has(windowId);
}

// Chrome APIs that can wait on the user (a "Leave site?" prompt holds tabs.remove) must
// never hold up everything queued behind them.
function withTimeout(promise, ms, what) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms / 1000}s`)), ms))
  ]).finally(() => clearTimeout(timer));
}
function hubSend(msg) {
  if (hub.ws?.readyState === WebSocket.OPEN)
    hub.ws.send(JSON.stringify(msg));
}
function pushPortsToHub() {
  if (IS_INCOGNITO)
    return; // the normal worker owns ports/leases; the Incognito worker only serves Incognito lanes
  const contexts = Object.fromEntries(settings.ports.map((p) => [p, leaseContext(settings.leases[p])]));
  hubSend({ t: "ports", ports: settings.ports, contexts, extVersion: chrome.runtime?.getManifest?.().version });
}
function readAll() {
  return loadSettings();
}
function save(s) {
  return chrome.storage.local.set({ ports: s.ports, leases: s.leases, groupColors: s.groupColors });
}
function findGroupName(s, name) {
  const key = String(name ?? "").trim().toLowerCase();
  return Object.keys(s.groupColors).find((n) => n.toLowerCase() === key);
}
function nextColor(s) {
  const used = new Set(Object.values(s.groupColors));
  return COLORS.find((c) => !used.has(c)) ?? COLORS[Object.keys(s.groupColors).length % COLORS.length];
}
// The tab-group title for a claim, remembering its color (sub groups start in their parent's).
function groupTitle(s, group, parent, color) {
  let short = String(group ?? "").trim();
  if (!short)
    throw new Error("group name required");
  const parentName = String(parent ?? "").trim() ? findGroupName(s, parent) ?? String(parent).trim() : null;
  if (parentName?.includes(SUB_SEPARATOR))
    throw new Error(`"${parentName}" is already a sub group; sub groups can't have their own sub groups`);
  if (parentName && short.toLowerCase().startsWith((parentName + SUB_SEPARATOR).toLowerCase()))
    short = short.slice(parentName.length + SUB_SEPARATOR.length);
  const full = parentName ? parentName + SUB_SEPARATOR + short : short;
  const name = findGroupName(s, full) ?? full;
  if (COLORS.includes(color))
    s.groupColors[name] = color;
  else if (!s.groupColors[name])
    s.groupColors[name] = (parentName && s.groupColors[findGroupName(s, parentName) ?? ""]) || nextColor(s);
  return name;
}
function nextPort(s, avoid) {
  let port = Math.max(9223, ...s.ports) + 1;
  // Fill gaps first so port numbers stay low and familiar (9224, 9225, ...).
  for (let p = s.ports.length ? Math.min(...s.ports) : 9224; p < port; p++) {
    if (!avoid.includes(p) && !s.ports.includes(p) && validPort(p)) {
      port = p;
      break;
    }
  }
  while (avoid.includes(port) || s.ports.includes(port) || !validPort(port))
    port++;
  if (port > 65535 || s.ports.length >= MAX_PORTS)
    throw new Error(`port limit (${MAX_PORTS}) reached`);
  s.ports.push(port);
  return port;
}
// Ports that still own tabs. Such a port isn't free even without a lease: an agent
// whose lease expired may still be using it, and the next holder's release would
// close that agent's tabs.
function ownedPorts() {
  return new Set(typeof claims === "undefined" ? [] : claims.values());
}
// Port -> the agent that held it last, so an agent whose lease expired gets its
// port (and the tabs it kept opening there) back when it claims again.
// ponytail: in memory only; a worker restart also hands unleased tabs back (releaseUnleasedTabs).
var lastHolder = new Map();
// Free ports beyond a small spare pool are removed again, highest first, so the
// list shrinks back after a busy spell instead of only ever growing.
function trimPool(s) {
  const owned = ownedPorts();
  const free = s.ports.filter((p) => !s.leases[p] && !owned.has(p)).sort((a, b) => b - a);
  let removable = Math.min(free.length - POOL_SPARE, s.ports.length - POOL_FLOOR);
  for (const port of free) {
    if (removable-- <= 0)
      break;
    s.ports = s.ports.filter((p) => p !== port);
  }
}

var hubOps = {
  async status() {
    const s = await readAll();
    const { laneStatus = [] } = await chrome.storage.session.get("laneStatus").catch(() => ({}));
    const live = new Map(laneStatus.map((l) => [l.port, l]));
    const ports = s.ports.map((port) => ({
      port,
      cdpUrl: `http://127.0.0.1:${port}`,
      group: s.leases[port]?.group ?? null,
      agent: s.leases[port]?.agent ?? null,
      since: s.leases[port]?.since ?? null,
      context: leaseContext(s.leases[port]),
      live: !!live.get(port)?.open,
      tabs: typeof claims === "undefined" ? live.get(port)?.tabs ?? 0 : [...claims.values()].filter((p) => p === port).length
    }));
    const groups = [...new Set(ports.map((p) => p.group).filter(Boolean))].map((name) => ({
      name,
      color: s.groupColors[name] ?? null,
      ports: ports.filter((p) => p.group === name).map((p) => p.port)
    }));
    const inc = await incognitoStatus(s.allowIncognito === true);
    return { ports, groups, shareTabs: s.shareTabs === true, ...inc };
  },
  // Picks, in order: ports this agent already holds (so an agent that comes back
  // gets the same ports), the lowest free port, then a new port. count > 1 claims several.
  // "busy" (from the app) lists ports with an agent connected right now.
  // "incognito": true asks for a lane in the separate Incognito context; only allowed
  // when the user's extension toggle is ON and Chrome granted incognito access.
  async claim({ agent = "agent", group, parent, color, port, count = 1, avoid = [], busy = [], incognito = false } = {}) {
    const wantIncognito = incognito === true;
    const wantCtx = wantIncognito ? "incognito" : "normal";
    const s = await readAll();
    if (wantIncognito) {
      const st = await incognitoStatus(s.allowIncognito === true);
      if (!st.incognitoToggle)
        throw new Error("Incognito use is off. The user must turn on \"Allow agents to use Incognito windows\" in the Agent Multi Tab Use extension options first.");
      if (!st.incognitoAllowed)
        throw new Error(`Chrome has not allowed Agent Multi Tab Use in Incognito yet. Ask the user to open ${incognitoExtensionsUrl()} and turn on "Allow in Incognito" for Agent Multi Tab Use, then try again. Incognito stays blocked until Chrome allows it.`);
      if (!st.incognitoEnabled)
        throw new Error("This extension build does not support separate Incognito windows (manifest incognito mode is not split). Incognito stays blocked.");
    }
    if (!IS_INCOGNITO)
      trimPool(s);
    agent = String(agent).slice(0, 60);
    const sameCtxLease = (l) => leaseContext(l) === wantCtx;
    // The same agent claiming again (a new session, a retry) without a group keeps its own group
    // from the same context (normal and Incognito lanes never share leases).
    if (!group && !parent) {
      const mine = Object.values(s.leases).find((l) => l?.agent === agent && l.group && sameCtxLease(l));
      if (mine)
        group = mine.group;
    }
    const n = Math.max(1, Math.min(Math.floor(Number(count)) || 1, MAX_PORTS));
    const title = group || parent ? groupTitle(s, group || parent, group ? parent : null, color) : null;
    const owned = ownedPorts();
    const inUse = (p) => owned.has(p) || busy.includes(p);
    const free = (p) => !s.leases[p] && !inUse(p) && !avoid.includes(p);
    const picks = [];
    if (port !== undefined) {
      const want = Number(port);
      if (!validPort(want) || want === 9223 || avoid.includes(want))
        throw new Error(`port ${port} can't be used (invalid, reserved for Chrome's own debugging, the hub's own port, or used by another app); claim without "port" to get a free one`);
      if (s.leases[want] && (s.leases[want].agent !== agent || !sameCtxLease(s.leases[want])))
        throw new Error(s.leases[want].agent === agent
          ? `port ${want} is held by ${agent} as a ${leaseContext(s.leases[want])} lane; use another port or claim without "port" for an ${wantCtx} lane`
          : `port ${want} is held by ${s.leases[want].agent}`);
      const last = lastHolder.get(want);
      if (!s.leases[want] && inUse(want) && !(last?.agent === agent && last?.context === wantCtx))
        throw new Error(`port ${want} still has another agent's tabs or connection on it; claim without "port" to get a free one`);
      if (!s.ports.includes(want))
        s.ports.push(want);
      picks.push(want);
    } else {
      const pool = [...s.ports].sort((a, b) => a - b);
      while (picks.length < n) {
        const held = pool.find((p) => {
          const lease = s.leases[p];
          const last = lastHolder.get(p);
          const sameAgent = lease ? lease.agent === agent && sameCtxLease(lease) : last?.agent === agent && last?.context === wantCtx;
          return sameAgent && !picks.includes(p) && !avoid.includes(p);
        });
        picks.push(held ?? pool.find((p) => free(p) && !picks.includes(p)) ?? nextPort(s, avoid));
      }
    }
    for (const p of picks) {
      const group2 = title ?? (sameCtxLease(s.leases[p]) ? s.leases[p]?.group : null) ?? groupTitle(s, DEFAULT_GROUP);
      const keepSince = s.leases[p]?.agent === agent && sameCtxLease(s.leases[p]);
      s.leases[p] = { agent, group: group2, since: keepSince ? s.leases[p].since : Date.now(), context: wantCtx };
    }
    await save(s);
    const claimed = picks.map((p) => ({ port: p, cdpUrl: `http://127.0.0.1:${p}`, context: wantCtx, incognito: wantIncognito }));
    if (n === 1 || port !== undefined)
      return { ...claimed[0], group: s.leases[picks[0]].group, agent, context: wantCtx, incognito: wantIncognito };
    return { agent, group: s.leases[picks[0]].group, claimed, context: wantCtx, incognito: wantIncognito };
  },
  // Release tidies up: tabs the agent opened close, except ones the user has
  // looked at (those, and tabs it adopted, are handed back open). "keepTabs":true
  // keeps them all; "closeTabs":true closes them even if the user looked.
  // Optional "incognito": true/false limits release to that context.
  async release({ port, ports, agent, all, keepTabs, closeTabs, incognito } = {}) {
    const s = await readAll();
    if (all && !agent)
      throw new Error('"all" needs "agent" (whose ports to release)');
    const matchesCtx = (p) => incognito === undefined || (leaseContext(s.leases[p]) === "incognito") === (incognito === true);
    let list = all
      ? Object.keys(s.leases).map(Number).filter((p) => s.leases[p].agent === agent && matchesCtx(p))
      : (Array.isArray(ports) ? ports : [port]).map(Number);
    if (incognito !== undefined)
      list = list.filter(matchesCtx);
    for (const p of list) {
      const holder = s.leases[p]?.agent;
      if (holder && holder !== agent)
        throw new Error(agent ? `port ${p} is held by ${holder}, not ${agent}` : `port ${p} is held by ${holder}; send "agent":"${holder}" to release it`);
    }
    for (const p of list) {
      if (s.leases[p])
        lastHolder.set(p, { agent: s.leases[p].agent, context: leaseContext(s.leases[p]) });
      else
        lastHolder.delete(p);
      delete s.leases[p];
    }
    if (!IS_INCOGNITO)
      trimPool(s);
    await save(s);
    const closing = keepTabs === true || typeof claims === "undefined"
      ? []
      : [...claims].filter(([tabId, owner]) => list.includes(owner) && createdTabs.get(tabId) === owner && (closeTabs === true || !seenTabs.has(tabId))).map(([tabId]) => tabId);
    // One at a time: chrome.tabs.remove([...]) closes nothing if any id is already gone.
    const closedTabs = (await Promise.all(closing.map((id) => closeTab(id)))).reduce((a, b) => a + b, 0);
    // Tabs left open go back to the user; still claimed, they'd show up for the port's next agent.
    for (const p of list)
      await releasePortTabs(p);
    if (typeof closeMarkedIncognitoWindowIfIdle === "function")
      await closeMarkedIncognitoWindowIfIdle().catch(() => {});
    return { released: list, closedTabs };
  },
  // Opens one background Incognito window from the normal worker when an agent
  // deliberately claims an Incognito lane. Chrome only permits this when the
  // extension is allowed in Incognito; the Incognito worker then connects itself.
  async openIncognitoWindow() {
    if (IS_INCOGNITO)
      throw new Error("openIncognitoWindow must be called from the normal extension context");
    const s = await readAll();
    const st = await incognitoStatus(s.allowIncognito === true);
    if (!st.incognitoEnabled)
      throw new Error(st.incognitoToggle
        ? `Chrome has not allowed Agent Multi Tab Use in Incognito yet. Open ${incognitoExtensionsUrl()} and turn on "Allow in Incognito" for Agent Multi Tab Use, then try again.`
        : "Incognito use is off. Turn on \"Allow agents to use Incognito windows\" in the Agent Multi Tab Use extension options first.");
    if (typeof chrome.windows?.create !== "function")
      throw new Error("Chrome windows API is not available to open an Incognito window.");
    const win = await chrome.windows.create({ incognito: true, focused: false, url: "about:blank" });
    if (!win || win.incognito !== true)
      throw new Error("Chrome did not open an Incognito window. Make sure Chrome's own \"Allow in Incognito\" is on for Agent Multi Tab Use.");
    await chrome.storage.local.set({ amtuIncognitoWindowId: win.id });
    return { opened: true, windowId: win.id, context: "incognito" };
  },
  // Turning sharing off is always allowed at once; turning it on exposes the
  // user's own tabs, so it needs their confirmation.
  async settings({ shareTabs, closeTabsOnRelease, confirm } = {}) {
    if (typeof shareTabs !== "boolean") {
      if (typeof closeTabsOnRelease === "boolean")
        return { message: 'Nothing to set: release now always closes the tabs you opened unless the user looked at them. Pass "keepTabs":true or "closeTabs":true on /release to override.' };
      throw new Error('send "shareTabs": true/false');
    }
    if (!shareTabs) {
      await chrome.storage.local.set({ shareTabs: false });
      return { shareTabs: false, message: "Done: agents now only see tabs they opened." };
    }
    const key = JSON.stringify(["shareTabs", true]);
    if (!redeemConfirm(confirm, key)) {
      const token = issueConfirm(key);
      return {
        confirmRequired: true,
        message: `Confirm you want to let every agent see and use the tabs you opened yourself (your email, accounts, anything you have open). Ask the user. Only if they say yes, repeat this exact request with "confirm":"${token}" (valid 5 minutes).`,
        confirmToken: token
      };
    }
    await chrome.storage.local.set({ shareTabs: true });
    return { shareTabs: true, message: "Done: agents can now see your own tabs. Turn it off anytime with shareTabs:false or in the extension." };
  },
  // Chrome tab groups visible to this worker's own context (normal or Incognito),
  // with which tabs agents opened. Tabs/groups from the other context are ignored.
  async groups() {
    const windowIds = await ownContextWindowIdSet();
    const [allGroups, allTabs] = await Promise.all([chrome.tabGroups.query({}), chrome.tabs.query({})]);
    const groups = allGroups.filter((g) => isContextWindowId(g.windowId, windowIds));
    const tabs = allTabs.filter((t) => isContextTab(t, windowIds));
    return {
      groups: groups.map((g) => {
        const mine = tabs.filter((t) => t.groupId === g.id);
        return {
          id: g.id,
          title: g.title ?? "",
          color: g.color,
          windowId: g.windowId,
          agentGroup: isAgentGroupTitle(g.title),
          tabs: mine.map((t) => ({ tabId: t.id, title: t.title ?? "", url: t.url ?? t.pendingUrl ?? "", agentOpened: createdTabs.has(t.id), seen: seenTabs.has(t.id) || t.active === true, port: claims.get(t.id) ?? null }))
        };
      })
    };
  },
  // Removes leftover agent tab groups. Tabs an agent opened that the user never looked at
  // close; every other tab (the user's, or one they looked at) is only ungrouped.
  async cleanupGroups({ titles = [], dryRun = false, includeActiveAgents = false } = {}) {
    const extra = (Array.isArray(titles) ? titles : [titles]).map((t) => String(t).trim().toLowerCase()).filter(Boolean);
    const s = await readAll();
    const { groups } = await hubOps.groups();
    const before = groups.length;
    const activePorts = new Set(Object.keys(s.leases).map(Number));
    const removed = [];
    const releasedPorts = new Set();
    let closedTabs = 0;
    let ungroupedTabs = 0;
    for (const g of groups) {
      const title = g.title.trim();
      if (!(isAgentGroupTitle(title) || extra.includes(title.toLowerCase())))
        continue;
      // A group an agent is using right now stays, unless asked.
      const busy = g.tabs.some((t) => t.port !== null && activePorts.has(t.port));
      if (busy && !includeActiveAgents)
        continue;
      const close = g.tabs.filter((t) => t.agentOpened && !t.seen).map((t) => t.tabId);
      const keep = g.tabs.filter((t) => !close.includes(t.tabId)).map((t) => t.tabId);
      removed.push({ title, windowId: g.windowId, close: close.length, ungroup: keep.length });
      if (dryRun)
        continue;
      for (const t of g.tabs)
        if (t.port !== null)
          releasedPorts.add(t.port);
      if (keep.length)
        await withTimeout(chrome.tabs.ungroup(keep), 5000, "ungrouping").then(() => ungroupedTabs += keep.length, () => {});
      for (const id of close)
        closedTabs += await closeTab(id);
    }
    if (!dryRun) {
      for (const port of releasedPorts) {
        if (!s.leases[port] || includeActiveAgents)
          await releasePortTabs(port);
      }
    }
    const after = dryRun ? before : (await hubOps.groups()).groups.length;
    return { dryRun, groupsBefore: before, groupsAfter: after, removed, closedTabs, ungroupedTabs, releasedPorts: [...releasedPorts] };
  },
  async group({ name, parent, color } = {}) {
    const s = await readAll();
    const title = groupTitle(s, name, parent, color);
    await save(s);
    return { name: title, color: s.groupColors[title] };
  },
  async deleteGroup({ name } = {}) {
    const s = await readAll();
    const title = findGroupName(s, name);
    if (!title)
      throw new Error(`no group named ${name}`);
    for (const key of Object.keys(s.groupColors)) {
      if (key === title || key.startsWith(title + SUB_SEPARATOR))
        delete s.groupColors[key];
    }
    await save(s);
    return { deleted: title };
  },
  async addPorts({ add = 1, avoid = [] } = {}) {
    const s = await readAll();
    const n = Math.max(1, Math.min(Math.floor(Number(add)) || 1, MAX_PORTS - s.ports.length));
    const added = [];
    while (added.length < n)
      added.push(nextPort(s, avoid));
    await save(s);
    return { added };
  }
};

// Titles agents' tab groups get: claimed group names (and their sub groups), the
// default "Agents", and "Port <n>" from versions before 1.7.
function isAgentGroupTitle(title) {
  const t = String(title ?? "").trim();
  if (!t)
    return false;
  if (/^port \d+$/i.test(t) || t.toLowerCase() === DEFAULT_GROUP.toLowerCase())
    return true;
  const base = t.split(SUB_SEPARATOR)[0].toLowerCase();
  return Object.keys(settings.groupColors ?? {}).some((n) => n.toLowerCase() === t.toLowerCase() || n.toLowerCase() === base) || Object.values(settings.leases ?? {}).some((l) => l?.group?.toLowerCase() === t.toLowerCase());
}
// Chrome (126+) saves every tab group: closing a group's last tab leaves a saved-group
// chip in the tab strip / bookmarks bar for good, and extensions can't delete those.
// Ungrouping first lets the group empty out and disappear instead, so agents leave no chips.
async function ungroupThenClose(id) {
  await withTimeout(Promise.resolve().then(() => chrome.tabs.ungroup(id)), 3000, "ungrouping a tab").catch(() => {});
  await withTimeout(chrome.tabs.remove(id), 5000, "closing a tab");
}
function closeTab(id) {
  return ungroupThenClose(id).then(() => 1, () => 0);
}

// Two-step confirmation for anything that reduces the user's privacy: the first
// call returns a token; the agent must show the user the message and only repeat
// the call with the token after they say yes.
var CONFIRM_MS = 5 * 60 * 1000;
var pendingConfirms = new Map();
function issueConfirm(key) {
  const token = crypto.randomUUID().slice(0, 8);
  pendingConfirms.set(token, { key, expires: Date.now() + CONFIRM_MS });
  return token;
}
function redeemConfirm(confirm, key) {
  const entry = confirm && pendingConfirms.get(confirm);
  if (!entry || entry.key !== key || entry.expires < Date.now()) {
    if (confirm)
      throw new Error("confirmation token is invalid or expired; send the request again without it and ask the user");
    return false;
  }
  pendingConfirms.delete(confirm);
  return true;
}

// One random id per Chrome profile (chrome.storage.local is per profile): lets
// the hub refuse a second Chrome profile replacing the connected one.
function getProfileId() {
  return chrome.storage.local.get({ profileId: "" }).then(async (stored) => {
    if (typeof stored?.profileId === "string" && stored.profileId)
      return stored.profileId;
    const id = crypto.randomUUID();
    await chrome.storage.local.set({ profileId: id });
    return id;
  }).catch(() => "");
}
var hubConnecting = null;
async function incognitoWorkerAllowed() {
  if (!IS_INCOGNITO)
    return true;
  const stored = await chrome.storage.local.get({ allowIncognito: false }).catch(() => ({ allowIncognito: false }));
  if (settings)
    settings.allowIncognito = stored?.allowIncognito === true;
  return (await incognitoStatus()).incognitoEnabled;
}
// Drop the hub socket for this context without reconnecting (used when the user
// turns the Incognito toggle OFF; the Incognito worker then stays disconnected).
function disconnectHub() {
  const socket = hub.ws;
  hub.ws = null;
  clearInterval(hub.ping ?? undefined);
  if (socket) {
    try { socket.close(); } catch {}
  }
  try { lanesClosed(); } catch {}
}
function connectHub() {
  if (hub.ws && (hub.ws.readyState === WebSocket.OPEN || hub.ws.readyState === WebSocket.CONNECTING))
    return;
  if (hubConnecting)
    return;
  hubConnecting = incognitoWorkerAllowed().then(async (allowed) => {
    if (!allowed) {
      hubConnecting = null;
      return;
    }
    const profileId = await getProfileId();
    hubConnecting = null;
    if (hub.ws && (hub.ws.readyState === WebSocket.OPEN || hub.ws.readyState === WebSocket.CONNECTING))
      return;
    const query = [];
    if (profileId)
      query.push(`profile=${encodeURIComponent(profileId)}`);
    query.push(`context=${CONTEXT}`);
    const socket = new WebSocket(HUB_URL + "?" + query.join("&"));
    hub.ws = socket;
    socket.onopen = () => {
      hub.delay = 1000;
      clearInterval(hub.ping ?? undefined);
      hub.ping = setInterval(() => hubSend({ t: "ping" }), 20000);
      pushPortsToHub();
      if (!IS_INCOGNITO)
        chrome.storage.session.set({ hubOnline: true }).catch(() => {});
    };
    socket.onmessage = (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (msg.t) {
        if (msg.t === "lane")
          handleRelayMessage(lanes.get(msg.port), msg.msg);
        if (msg.t === "laneOpen")
          laneOpened(msg.port);
        if (msg.t === "foreign")
          chrome.storage.session.set({ foreignPorts: msg.ports }).catch(() => {});
        if (msg.t === "hello")
          chrome.storage.session.set({ appVersion: msg.version }).catch(() => {});
        // The app was updated along with the extension's files: load the new files.
        if (msg.t === "reload")
          chrome.runtime.reload();
        return;
      }
      const op = hubOps[msg.op];
      // Ops run one at a time, and one that hangs (Chrome waiting on a dialog) gives up after
      // OP_TIMEOUT_MS so the queue moves on. In 1.6 a single stuck release left every later
      // claim, status and idle sweep unanswered until Chrome restarted.
      hubQueue = hubQueue.then(async () => {
        const started = Date.now();
        try {
          if (!op)
            throw new Error(`unknown op ${msg.op}`);
          hubSend({ id: msg.id, ok: true, result: await withTimeout(op(msg.args), OP_TIMEOUT_MS, msg.op) });
        } catch (err) {
          hubSend({ id: msg.id, ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        if (Date.now() - started > 3000)
          hubSend({ t: "log", message: `slow op ${msg.op}`, data: { ms: Date.now() - started } });
      });
    };
    socket.onclose = () => {
      if (hub.ws !== socket)
        return;
      hub.ws = null;
      clearInterval(hub.ping ?? undefined);
      lanesClosed();
      if (!IS_INCOGNITO)
        chrome.storage.session.set({ hubOnline: false }).catch(() => {});
      // ponytail: while the app is down this is the only connection retrying; a 5s cap
      // means Chrome links up within seconds of the app starting (one log line per retry).
      const delay = hub.delay;
      hub.delay = Math.min(hub.delay * 2, 5000);
      if (IS_INCOGNITO)
        incognitoWorkerAllowed().then((ok) => { if (ok) setTimeout(connectHub, delay); }).catch(() => {});
      else
        setTimeout(connectHub, delay);
    };
    socket.onerror = () => socket.close();
  }).catch(() => {
    hubConnecting = null;
    if (!IS_INCOGNITO)
      setTimeout(connectHub, hub.delay);
  });
}
