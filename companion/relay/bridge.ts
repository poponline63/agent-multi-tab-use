/**
 * CDP façade over `chrome.debugger`.
 *
 * Puppeteer clients (the omp browser tool: one supervisor connection plus one
 * per tab worker) connect to this bridge as if it were Chrome's browser
 * debugging endpoint. Chrome only allows a single debugger attachment per tab,
 * so the bridge owns ONE `chrome.debugger` attachment per tab (via the
 * extension) and multiplexes every downstream connection over it with minted
 * per-connection session ids.
 *
 * Emulated surface (everything else is forwarded to `chrome.debugger`):
 * - the browser target (`/json/version` handshake, `Browser.getVersion`)
 * - the `Target.*` domain, including puppeteer's tab → page auto-attach
 *   hierarchy (see puppeteer-core `cdp/ExtensionTransport.ts`, the reference
 *   implementation for this emulation)
 *
 * Session id namespaces seen by a downstream connection:
 * - minted tab pseudo-sessions (`ST<tab>.<conn>.<n>`) — Target emulation only
 * - minted page pseudo-sessions (`SP<tab>.<conn>.<n>`) — forwarded to the
 *   tab's root debugger session
 * - real child session ids (OOPIFs, workers) — created by Chrome under the
 *   shared root session and passed through verbatim
 */
import type { ExtToRelayMessage, RelayRpcRequest, RelayToExtMessage, TabSnapshot } from "./protocol";

/** Transport-agnostic websocket surface the bridge writes to. */
export interface RelaySocket {
	send(text: string): void;
	close(): void;
}

interface CdpCommand {
	id: number;
	method: string;
	params?: Record<string, unknown>;
	sessionId?: string;
}

interface SessionRef {
	kind: "tab" | "page";
	tabId: number;
}

// Playwright asserts every attached target carries a browserContextId; Agent
// Multi Tab Use exposes each lane's one real Chrome context as a single id:
// the user's normal profile for normal lanes, and the separate Incognito
// context for Incognito lanes. A request naming the other context is refused.
const DEFAULT_CONTEXT_ID = "agent-multi-tab-use-default";
const INCOGNITO_CONTEXT_ID = "agent-multi-tab-use-incognito";

interface TargetInfo {
	targetId: string;
	type: "tab" | "page" | "browser";
	title: string;
	url: string;
	attached: boolean;
	canAccessOpener: boolean;
	browserContextId?: string;
}

class CdpConnection {
	discover = false;
	autoAttach = false;
	/**
	 * Puppeteer asks for "tab" targets (its setAutoAttach filter excludes "page");
	 * Playwright and raw clients send no filter and, like real Chrome, get "page"
	 * targets directly.
	 */
	tabTargets = true;
	/** Minted pseudo-sessions owned by this connection. */
	readonly sessions = new Map<string, SessionRef>();
	/** Tabs this connection claimed as drive targets (`OMP.claimTarget` / `Target.createTarget`). */
	readonly claims = new Set<number>();

	constructor(
		readonly id: number,
		readonly socket: RelaySocket,
	) {}

	sessionsForTab(tabId: number, kind?: "tab" | "page"): string[] {
		const out: string[] = [];
		for (const [sessionId, ref] of this.sessions) {
			if (ref.tabId === tabId && (!kind || ref.kind === kind)) out.push(sessionId);
		}
		return out;
	}
}

class TabState {
	url: string;
	title: string;
	active: boolean;
	windowId: number;
	pinned: boolean;
	/** Chrome tab group id from the last snapshot; -1 when ungrouped. */
	groupId: number;
	/** Chrome put the tab to sleep (Memory Saver); it can't answer CDP until the user wakes it. */
	sleeping = false;
	/** True when Chrome put this tab in an Incognito/private window. Never exposed or driven. */
	incognito = false;
	/** Whether `chrome.debugger` is currently attached to this tab. */
	attached = false;
	/** Set when Chrome refuses the tab outright or the user cancelled the debugger; cleared on navigation. */
	banned = false;
	/** Chrome's message from the last failed attach, passed on to the agent. */
	attachError = "";
	/** The agent's root-session setup calls (`Page.enable`, `Target.setAutoAttach`, ...), replayed after a silent reattach. */
	readonly setup = new Map<string, Record<string, unknown> | undefined>();
	/** Times Chrome dropped the debugger in the last 10s; more than 10 and the relay stops reattaching. */
	drops: number[] = [];
	/** A reattach in progress; agent commands wait for it instead of failing. */
	reattaching: Promise<void> | null = null;
	/** Whether targets for this tab were announced to discovering connections. */
	announced = false;
	attaching: Promise<boolean> | null = null;
	/** True after the relay put this tab in the omp group; `ompGroupId` holds that group. */
	grouped = false;
	/** Group RPC in flight — suppresses duplicate requests from load-time tabUpdated bursts. */
	grouping = false;
	ompGroupId: number | undefined;
	/** User pulled the tab out of the omp group — never re-group it. */
	groupOptOut = false;
	/** Real Chrome session ids (OOPIF/worker children) living under this tab's root session. */
	readonly realSessions = new Set<string>();

	constructor(
		readonly tabId: number,
		snap: TabSnapshot,
	) {
		this.url = snap.url;
		this.title = snap.title;
		this.active = snap.active;
		this.windowId = snap.windowId;
		this.pinned = snap.pinned;
		this.groupId = snap.groupId;
		this.sleeping = snap.sleeping === true;
		this.incognito = snap.incognito === true;
	}

	update(snap: TabSnapshot): void {
		this.url = snap.url;
		this.title = snap.title;
		this.active = snap.active;
		this.windowId = snap.windowId;
		this.pinned = snap.pinned;
		this.groupId = snap.groupId;
		this.sleeping = snap.sleeping === true;
		if (snap.incognito === true) this.incognito = true;
	}
}

/** URLs `chrome.debugger` cannot attach to; hidden from downstream discovery entirely. */
const INELIGIBLE_URL = /^(chrome|devtools|edge|view-source|chrome-extension|chrome-untrusted|chrome-search):/i;

const RPC_TIMEOUT_MS = Number(process.env.AMTU_RPC_TIMEOUT_MS || 20_000);
/**
 * Commands that legitimately outlive a UI round-trip: a screenshot or a PDF of a
 * heavy page can take longer than 20s on a slow machine, and the old blanket
 * timeout failed the call while Chrome was still working. They get their own
 * ceiling instead of being cancelled mid-flight.
 */
const SLOW_CDP_METHODS = new Set([
	"Page.captureScreenshot",
	"Page.captureSnapshot",
	"Page.printToPDF",
	"DOM.getSnapshot",
]);
const SLOW_RPC_TIMEOUT_MS = Number(process.env.AMTU_SLOW_RPC_MS || 120_000);
/** How long a command waits for the extension to (re)connect before failing; a service-worker restart takes ~1s. */
const EXT_WAIT_MS = Number(process.env.AMTU_EXT_WAIT_MS || 10_000);
/** Attach errors that won't go away by retrying (the page itself can't be debugged). */
export const PERMANENT_ATTACH_ERROR = /Cannot access(?! a chrome-extension:\/\/ URL of different extension)|Cannot attach to this target/i;
/** Another extension (captcha solver, password manager, coupon finder) put a frame in the page; it can go away, so retry. */
const FOREIGN_EXTENSION_FRAME = /URL of different extension/i;
/** Root-session calls that set up state the agent relies on; a fresh debugger attach loses them. */
const SETUP_METHOD = /\.enable$|^Target\.setAutoAttach$|^Page\.setLifecycleEventsEnabled$|^Network\.setExtraHTTPHeaders$|^Emulation\.set/;
/** Setup calls an agent makes many times (one per script, binding, world): kept per params, not per method. */
// ponytail: a replayed script gets a new identifier, so removing it by the old one fails quietly.
const SETUP_MANY = /^Page\.addScriptToEvaluateOnNewDocument$|^Runtime\.addBinding$|^Page\.createIsolatedWorld$/;
const CDP_ERROR_METHOD_NOT_FOUND = -32601;
const CDP_ERROR_SERVER = -32000;

function tabTargetId(tabId: number): string {
	return `TAB${tabId}`;
}

// Page targets use Chrome's real target id when the extension reports it.
// Playwright requires it: it finds a page's main frame by the page's target id,
// and in Chrome those are the same id. Shared across bridges because tab ids and
// target ids are global to the one Chrome instance.
const realPageIds = new Map<number, string>();
const tabIdByRealPageId = new Map<string, number>();

function rememberRealPageId(tabId: number, targetId: string | undefined): void {
	if (!targetId || realPageIds.get(tabId) === targetId) return;
	const old = realPageIds.get(tabId);
	if (old) tabIdByRealPageId.delete(old);
	realPageIds.set(tabId, targetId);
	tabIdByRealPageId.set(targetId, tabId);
}

// ponytail: never forgotten. A tab "removed" from one port may only be hidden
// from it (private mode) while other ports still use it. Ceiling: two small map
// entries per tab ever opened while the app runs; trivial even over weeks.

function pageTargetId(tabId: number): string {
	return realPageIds.get(tabId) ?? `PAGE${tabId}`;
}

/** Reverse of {@link tabTargetId}/{@link pageTargetId}; null for foreign ids. */
function parseTargetId(targetId: string): { kind: "tab" | "page"; tabId: number } | null {
	const real = tabIdByRealPageId.get(targetId);
	if (real !== undefined) return { kind: "page", tabId: real };
	const match = /^(TAB|PAGE)(\d+)$/.exec(targetId);
	if (!match) return null;
	return { kind: match[1] === "TAB" ? "tab" : "page", tabId: Number(match[2]) };
}

/**
 * Multiplexing CDP bridge between downstream puppeteer connections and the
 * relay extension. One instance per relay server; all state lives here so an
 * extension service-worker restart only has to re-handshake.
 */
export class RelayBridge {
	#tabs = new Map<number, TabState>();
	/** Tabs this port drives, kept after the CDP connection that opened them closes (many agents use one short connection per command). Cleared when the tab closes or the port is released. */
	#laneClaims = new Set<number>();
	#conns = new Map<number, CdpConnection>();
	#connSeq = 0;
	#sessionSeq = 0;
	#rpcSeq = 0;
	#ext: RelaySocket | null = null;
	#extInfo: { userAgent: string; browserVersion: string } | null = null;
	#pendingRpc = new Map<
		number,
		{ resolve: (value: unknown) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
	>();
	/** Real child session id → owning tab, learned from `Target.attachedToTarget` events. */
	#realSessionTabs = new Map<string, number>();
	#log: (message: string, data?: Record<string, unknown>) => void;
	/** Browser context this lane serves; tabs from the other context are never exposed or driven. */
	#context: "normal" | "incognito";
	/** The single browserContextId this lane exposes/accepts. */
	#contextId: string;
	/** Tab-group appearance for driven tabs; null disables grouping. */
	#group: { title: string; color: string } | null;
	/** Tabs awaiting the next group RPC; drained one batch at a time. */
	#groupQueue: TabState[] = [];
	/** True while {@link #drainGroupQueue} runs — group RPCs must never overlap. */
	#groupDraining = false;

	constructor(
		opts: {
			log?: (message: string, data?: Record<string, unknown>) => void;
			/** Group tabs the agent actively drives under one per-window Chrome tab group. */
			group?: { title: string; color: string } | null;
			/** Browser context this lane serves: "normal" (default) or "incognito". */
			context?: "normal" | "incognito";
		} = {},
	) {
		this.#log = opts.log ?? (() => {});
		this.#group = opts.group ?? null;
		this.#context = opts.context === "incognito" ? "incognito" : "normal";
		this.#contextId = this.#context === "incognito" ? INCOGNITO_CONTEXT_ID : DEFAULT_CONTEXT_ID;
	}

	/** True when a snapshot belongs to this lane's browser context. */
	#matchesContext(snap: TabSnapshot): boolean {
		return (snap.incognito === true) === (this.#context === "incognito");
	}

	/** True once the extension has completed its hello handshake. */
	get ready(): boolean {
		return this.#ext !== null && this.#extInfo !== null;
	}

	/** Waits up to `ms` for the extension; true if it is ready. */
	async waitReady(ms = EXT_WAIT_MS): Promise<boolean> {
		const until = Date.now() + ms;
		while (!this.ready && Date.now() < until) await Bun.sleep(100);
		return this.ready;
	}

	/** Downstream CDP connections currently open on this port. */
	get connections(): number {
		return this.#conns.size;
	}

	/** Payload for `GET /json/version`. */
	versionInfo(wsUrl: string): Record<string, string> {
		const ua = this.#extInfo?.userAgent ?? "";
		return {
			Browser: this.#extInfo?.browserVersion ?? "Chrome/unknown",
			"Protocol-Version": "1.3",
			"User-Agent": ua,
			"V8-Version": "",
			"WebKit-Version": "",
			webSocketDebuggerUrl: wsUrl,
		};
	}

	/** Payload for `GET /json/list` (debugging aid; per-target endpoints are not served). */
	listTargets(wsBase?: string): Array<Record<string, string | number | boolean>> {
		const out: Array<Record<string, string | number | boolean>> = [];
		for (const tab of this.#tabs.values()) {
			if (!this.#eligible(tab)) continue;
			out.push({
				id: pageTargetId(tab.tabId),
				type: "page",
				title: tab.title,
				url: tab.url,
				windowId: tab.windowId,
				groupId: tab.groupId,
				// true for this port's own tabs; false for the user's tabs it can see because sharing is on.
				owned: this.#claimed(tab.tabId),
				...(wsBase ? { webSocketDebuggerUrl: wsBase } : {}),
			});
		}
		return out;
	}

	/** `PUT /json/new`: open a tab with no CDP connection involved. It counts as driven (grouped) until closed. */
	async createTabForHttp(url: string): Promise<Record<string, string | number>> {
		const result = (await this.#rpc({ op: "createTab", url })) as { tab: TabSnapshot };
		if (!result?.tab || !this.#matchesContext(result.tab)) {
			if (result?.tab?.tabId !== undefined) await this.#rpc({ op: "removeTab", tabId: result.tab.tabId }).catch(() => {});
			this.#log("refused /json/new: created tab was outside this lane's browser context", { context: this.#context });
			throw new Error(this.#context === "incognito"
				? "Refused: the new tab did not open in this lane's Incognito context. Nothing was opened in a normal Chrome window."
				: "Refused: the new tab would be in an Incognito/private or non-normal window. Agent Multi Tab Use only opens tabs in the user's main normal Chrome window.");
		}
		this.#onTabUpsert(result.tab);
		this.#laneClaims.add(result.tab.tabId);
		const tab = this.#tabs.get(result.tab.tabId);
		if (tab) this.#syncTabGrouping(tab);
		// Grouping lands a moment later; wait briefly so the reply carries the real group.
		for (let i = 0; i < 15 && tab && !(tab.groupId >= 0); i++) await Bun.sleep(100);
		return { id: pageTargetId(result.tab.tabId), type: "page", title: result.tab.title, url: result.tab.url || url, windowId: result.tab.windowId, groupId: tab?.groupId ?? -1 };
	}

	// ---- extension lifecycle -------------------------------------------------

	/** A new extension socket connected; replaces any previous one. */
	extConnected(socket: RelaySocket): void {
		if (this.#ext && this.#ext !== socket) {
			this.#log("replacing extension socket");
			this.#ext.close();
		}
		this.#ext = socket;
	}

	extClosed(socket: RelaySocket): void {
		if (this.#ext !== socket) return;
		this.#ext = null;
		this.#extInfo = null;
		for (const pending of this.#pendingRpc.values()) {
			clearTimeout(pending.timer);
			pending.reject(new Error("relay extension disconnected"));
		}
		this.#pendingRpc.clear();
		for (const tab of this.#tabs.values()) {
			tab.attached = false;
			tab.attaching = null;
			// The extension dissolves omp groups on disconnect (or died along
			// with them); grouping state is unknowable until the next hello.
			// Without this reset, the next hello's groupId=-1 snapshots would
			// read as the user dragging every tab out (permanent opt-out).
			tab.grouped = false;
			tab.grouping = false;
			tab.ompGroupId = undefined;
		}
		this.#groupQueue.length = 0;
	}

	extMessage(socket: RelaySocket, raw: string | ExtToRelayMessage): void {
		if (socket !== this.#ext) return;
		let msg: ExtToRelayMessage;
		try {
			msg = typeof raw === "string" ? (JSON.parse(raw) as ExtToRelayMessage) : raw;
		} catch {
			this.#log("dropping malformed extension message");
			return;
		}
		switch (msg.t) {
			case "hello":
				this.#onHello(msg);
				return;
			case "rpcResult": {
				const pending = this.#pendingRpc.get(msg.id);
				if (!pending) return;
				this.#pendingRpc.delete(msg.id);
				clearTimeout(pending.timer);
				if (msg.ok) pending.resolve(msg.result);
				else pending.reject(new Error(msg.error ?? "extension rpc failed"));
				return;
			}
			case "cdpEvent":
				this.#onCdpEvent(msg.tabId, msg.sessionId, msg.method, msg.params);
				return;
			case "detached":
				this.#onTabDetached(msg.tabId, msg.reason);
				return;
			case "tabCreated":
				this.#onTabUpsert(msg.tab);
				return;
			case "tabUpdated":
				this.#onTabUpsert(msg.tab);
				return;
			case "tabRemoved":
				this.#onTabRemoved(msg.tabId);
				return;
			case "ping":
				socket.send(JSON.stringify({ t: "pong" } satisfies RelayToExtMessage));
				return;
		}
	}

	#onHello(msg: Extract<ExtToRelayMessage, { t: "hello" }>): void {
		this.#extInfo = { userAgent: msg.userAgent, browserVersion: msg.browserVersion };
		const seen = new Set<number>();
		const attachedNow = new Set(msg.attachedTabIds);
		for (const snap of msg.tabs) {
			if (!this.#matchesContext(snap)) {
				this.#onTabRemoved(snap.tabId);
				this.#log("ignored a tab from the other browser context", { tabId: snap.tabId, context: this.#context });
				continue;
			}
			seen.add(snap.tabId);
			this.#onTabUpsert(snap, { silent: true });
			// The extension remembers which tabs this port drives; after an app
			// restart that is the only record, so take it back (with its group).
			if (snap.claimed) {
				this.#laneClaims.add(snap.tabId);
				const tab = this.#tabs.get(snap.tabId);
				if (tab && snap.groupId >= 0) {
					tab.grouped = true;
					tab.ompGroupId = snap.groupId;
				}
			}
		}
		for (const tabId of [...this.#tabs.keys()]) {
			if (!seen.has(tabId)) this.#onTabRemoved(tabId);
		}
		for (const tab of this.#tabs.values()) {
			const wasAttached = tab.attached;
			tab.attached = attachedNow.has(tab.tabId);
			tab.attaching = null;
			// A service-worker restart can drop attachments while downstream
			// connections still hold sessions: restore them best-effort.
			const holders = this.#sessionHolders(tab.tabId).length;
			if (wasAttached && !tab.attached && holders > 0) {
				void this.#ensureAttached(tab).then(ok => {
					if (!ok) this.#onTabDetached(tab.tabId, "reattach_failed");
				});
			}
			// Attached for agents that are gone (the app restarted): drop the debugger and its infobar.
			if (tab.attached && holders === 0) {
				tab.attached = false;
				void this.#rpc({ op: "detach", tabId: tab.tabId }).catch(() => {});
			}
		}
		this.#syncGrouping();
		this.#log("extension connected", { tabs: this.#tabs.size, version: msg.browserVersion });
	}

	// ---- downstream (puppeteer) lifecycle -------------------------------------

	/** Register a downstream CDP websocket; returns the connection id. */
	cdpConnected(socket: RelaySocket): number {
		const conn = new CdpConnection(++this.#connSeq, socket);
		this.#conns.set(conn.id, conn);
		this.#log("cdp client connected", { conn: conn.id });
		return conn.id;
	}

	cdpClosed(connId: number): void {
		const conn = this.#conns.get(connId);
		if (!conn) return;
		this.#conns.delete(connId);
		const touched = new Set<number>();
		for (const ref of conn.sessions.values()) touched.add(ref.tabId);
		conn.sessions.clear();
		// Tabs this client claimed leave the omp group unless another claimant
		// remains — session holders don't count: the long-lived registry
		// connection holds sessions on every tab without driving any of them.
		for (const tabId of conn.claims) {
			const tab = this.#tabs.get(tabId);
			if (tab) this.#syncTabGrouping(tab);
		}
		conn.claims.clear();
		// Drop the debugger (and its infobar) from tabs nobody drives anymore.
		for (const tabId of touched) {
			if (this.#sessionHolders(tabId).length > 0) continue;
			const tab = this.#tabs.get(tabId);
			if (tab?.attached) {
				tab.attached = false;
				void this.#rpc({ op: "detach", tabId }).catch(() => {});
			}
		}
		this.#log("cdp client closed", { conn: connId });
	}

	cdpMessage(connId: number, raw: string): void {
		const conn = this.#conns.get(connId);
		if (!conn) return;
		let msg: CdpCommand;
		try {
			msg = JSON.parse(raw) as CdpCommand;
		} catch {
			return;
		}
		if (typeof msg.id !== "number" || typeof msg.method !== "string") return;
		void this.#handleCdpCommand(conn, msg).catch(err => {
			this.#replyError(conn, msg, err instanceof Error ? err.message : String(err));
		});
	}

	// ---- command routing -------------------------------------------------------

	async #handleCdpCommand(conn: CdpConnection, msg: CdpCommand): Promise<void> {
		// Guard: only the user's one normal Chrome profile/context is allowed. Refuse any
		// request naming another browser context (an Incognito/private context or a
		// separate profile) instead of silently falling back to the default one.
		const ctx = msg.params?.browserContextId;
		if (ctx !== undefined && ctx !== null && ctx !== "" && ctx !== this.#contextId) {
			this.#log("refused a request for another browser context", { conn: conn.id, method: msg.method, context: this.#context });
			this.#replyError(
				conn,
				msg,
				this.#context === "incognito"
					? "Refused: this lane only works in its own Incognito context. Normal Chrome contexts and other browser contexts are not allowed here."
					: "Refused: Agent Multi Tab Use only works in the user's main normal Chrome window/profile. Incognito/private contexts and other browser profiles are not allowed.",
			);
			return;
		}
		const sessionId = msg.sessionId;
		if (!sessionId) {
			await this.#handleBrowserCommand(conn, msg);
			return;
		}
		const ref = conn.sessions.get(sessionId);
		if (ref?.kind === "tab") {
			this.#handleTabSessionCommand(conn, msg, ref);
			return;
		}
		if (ref?.kind === "page") {
			await this.#forwardToTab(conn, msg, ref.tabId, undefined);
			return;
		}
		const realTab = this.#realSessionTabs.get(sessionId);
		if (realTab !== undefined) {
			await this.#forwardToTab(conn, msg, realTab, sessionId);
			return;
		}
		this.#replyError(conn, msg, `Unknown session id ${sessionId}`);
	}

	async #forwardToTab(
		conn: CdpConnection,
		msg: CdpCommand,
		tabId: number,
		realSessionId: string | undefined,
	): Promise<void> {
		// Guard rail: a page session must never take the whole browser down.
		if (msg.method === "Browser.close") {
			this.#reply(conn, msg, {});
			return;
		}
		// Browser-scoped questions sent on a page session: real Chrome answers them
		// there too, but the extension's per-tab debugger can't, so answer here.
		if (msg.method === "Target.getTargets" || msg.method === "Browser.getVersion" || msg.method === "Browser.getWindowBounds") {
			await this.#handleBrowserCommand(conn, msg);
			return;
		}
		// The relay answers for its own target ids; Chrome's ids (frames, workers) go through to the tab.
		const asked = msg.params?.targetId;
		const relayTarget = !asked || (typeof asked === "string" && parseTargetId(asked) !== null);
		if (msg.method === "Browser.getWindowForTarget" || (msg.method === "Target.getTargetInfo" && relayTarget)) {
			await this.#handleBrowserCommand(conn, { ...msg, params: { ...msg.params, targetId: msg.params?.targetId ?? pageTargetId(tabId) } });
			return;
		}
		// Relay-private claim: the omp tab worker marks the page it was spawned
		// to drive. Never forwarded — real Chrome rejects the unknown method.
		if (msg.method === "OMP.claimTarget") {
			this.#claimTab(conn, tabId);
			this.#reply(conn, msg, {});
			return;
		}
		const tab = this.#tabs.get(tabId);
		if (tab?.reattaching) await tab.reattaching;
		if (tab && !(await this.#ensureAttached(tab))) {
			this.#replyError(conn, msg, this.#attachFailure(tab));
			return;
		}
		try {
			const result = await this.#rpc(
				{
					op: "send",
					tabId,
					sessionId: realSessionId,
					method: msg.method,
					params: msg.params,
				},
				SLOW_CDP_METHODS.has(msg.method) ? SLOW_RPC_TIMEOUT_MS : RPC_TIMEOUT_MS,
			);
			if (tab && !realSessionId) {
				if (SETUP_METHOD.test(msg.method)) tab.setup.set(msg.method, msg.params);
				else if (SETUP_MANY.test(msg.method)) tab.setup.set(`${msg.method} ${JSON.stringify(msg.params ?? {})}`, msg.params);
				else if (msg.method.endsWith(".disable")) tab.setup.delete(msg.method.replace(/disable$/, "enable"));
			}
			this.#reply(conn, msg, (result as Record<string, unknown> | undefined) ?? {});
		} catch (err) {
			this.#replyError(conn, msg, err instanceof Error ? err.message : String(err));
		}
	}

	/**
	 * Record `conn` as a driver of the tab and reconcile grouping. Claims are
	 * explicit (worker adoption or tab creation) rather than inferred from
	 * command traffic: target discovery scans every page with the same
	 * commands a driver sends, so inference would sweep all tabs.
	 */
	#claimTab(conn: CdpConnection, tabId: number): void {
		const tab = this.#tabs.get(tabId);
		if (!tab || tab.incognito !== (this.#context === "incognito")) return;
		if (!conn.claims.has(tabId)) {
			conn.claims.add(tabId);
			this.#log("tab claimed", { conn: conn.id, tabId });
		}
		this.#laneClaims.add(tabId);
		this.#syncTabGrouping(tab);
	}

	/** An agent adopts a tab the user opened: it becomes this port's tab and joins its tab group. */
	adoptTab(targetId: string): boolean {
		const parsed = parseTargetId(targetId);
		const tab = parsed ? this.#tabs.get(parsed.tabId) : undefined;
		if (!tab || !this.#eligible(tab)) return false;
		this.#laneClaims.add(tab.tabId);
		this.#syncTabGrouping(tab);
		return true;
	}

	/** The agent released this port: its tabs stop counting as driven and leave its tab group. */
	releaseLaneClaims(): void {
		const tabIds = [...this.#laneClaims];
		this.#laneClaims.clear();
		for (const tabId of tabIds) {
			const tab = this.#tabs.get(tabId);
			if (tab) this.#syncTabGrouping(tab);
		}
	}

	/** True while any downstream connection claims the tab as its drive target. */
	#claimed(tabId: number): boolean {
		if (this.#laneClaims.has(tabId)) return true;
		for (const conn of this.#conns.values()) {
			if (conn.claims.has(tabId)) return true;
		}
		return false;
	}

	/** Tab pseudo-sessions only exist to satisfy puppeteer's Target hierarchy. */
	#handleTabSessionCommand(conn: CdpConnection, msg: CdpCommand, ref: SessionRef): void {
		switch (msg.method) {
			case "Target.setAutoAttach": {
				const tab = this.#tabs.get(ref.tabId);
				if (!tab) {
					this.#replyError(conn, msg, `Tab ${ref.tabId} is gone`);
					return;
				}
				if (conn.sessionsForTab(ref.tabId, "page").length === 0) {
					// Emit before replying: puppeteer's TargetManager counts page
					// children attached before the setAutoAttach response resolves.
					const pageSession = this.#mintSession(conn, "page", tab.tabId);
					this.#emit(
						conn,
						"Target.attachedToTarget",
						{
							sessionId: pageSession,
							targetInfo: this.#pageInfo(tab, true),
							waitingForDebugger: false,
						},
						msg.sessionId,
					);
				}
				this.#reply(conn, msg, {});
				return;
			}
			case "Runtime.runIfWaitingForDebugger":
				this.#reply(conn, msg, {});
				return;
			case "Target.detachFromTarget": {
				const child = typeof msg.params?.sessionId === "string" ? msg.params.sessionId : undefined;
				if (child) this.#releaseSession(conn, child, msg.sessionId);
				this.#reply(conn, msg, {});
				return;
			}
			default:
				this.#replyError(conn, msg, `'${msg.method}' is not supported on a tab target`, CDP_ERROR_METHOD_NOT_FOUND);
		}
	}

	async #handleBrowserCommand(conn: CdpConnection, msg: CdpCommand): Promise<void> {
		switch (msg.method) {
			case "Browser.getVersion": {
				this.#reply(conn, msg, {
					protocolVersion: "1.3",
					product: this.#extInfo?.browserVersion ?? "Chrome/unknown",
					revision: "",
					userAgent: this.#extInfo?.userAgent ?? "",
					jsVersion: "",
				});
				return;
			}
			case "Target.getBrowserContexts":
				this.#reply(conn, msg, { browserContextIds: [] });
				return;
			case "Target.getTargets": {
				// Like real Chrome, "tab" targets are listed only when the filter asks for them.
				const filter = Array.isArray(msg.params?.filter) ? (msg.params.filter as Array<Record<string, unknown>>) : [];
				const wantTabs = filter.some((f) => f?.type === "tab" && f?.exclude !== true);
				const targetInfos: TargetInfo[] = [];
				for (const tab of this.#tabs.values()) {
					if (!this.#eligible(tab)) continue;
					if (wantTabs) targetInfos.push(this.#tabInfo(tab, tab.attached));
					targetInfos.push(this.#pageInfo(tab, tab.attached));
				}
				this.#reply(conn, msg, { targetInfos });
				return;
			}
			case "Browser.getWindowBounds":
				this.#reply(conn, msg, { bounds: { windowState: "normal" } });
				return;
			case "Browser.getWindowForTarget": {
				const parsed = typeof msg.params?.targetId === "string" ? parseTargetId(msg.params.targetId) : null;
				const tab = parsed ? this.#tabs.get(parsed.tabId) : [...this.#tabs.values()][0];
				this.#reply(conn, msg, {
					windowId: tab?.windowId ?? 1,
					bounds: { windowState: "normal" },
				});
				return;
			}
			case "Target.setDiscoverTargets": {
				conn.discover = msg.params?.discover !== false;
				if (conn.discover) {
					for (const tab of this.#tabs.values()) {
						if (!this.#eligible(tab)) continue;
						tab.announced = true;
						this.#emit(conn, "Target.targetCreated", { targetInfo: this.#tabInfo(tab, tab.attached) });
						this.#emit(conn, "Target.targetCreated", { targetInfo: this.#pageInfo(tab, tab.attached) });
					}
				}
				this.#reply(conn, msg, {});
				return;
			}
			case "Target.setAutoAttach": {
				conn.autoAttach = msg.params?.autoAttach !== false;
				if (!conn.autoAttach) {
					this.#reply(conn, msg, {});
					return;
				}
				const filter = Array.isArray(msg.params?.filter) ? (msg.params.filter as Array<Record<string, unknown>>) : [];
				conn.tabTargets = filter.some((f) => f?.type === "page" && f?.exclude === true);
				const tabs = [...this.#tabs.values()].filter(tab => this.#eligible(tab));
				await Promise.all(tabs.map(tab => this.#ensureAttached(tab)));
				for (const tab of tabs) {
					if (!tab.attached) {
						// Attach failed (DevTools open, another debugger, …): retract
						// the target so puppeteer's init never waits on it.
						this.#retractTab(tab);
						continue;
					}
					this.#emitTabAttached(conn, tab);
				}
				this.#reply(conn, msg, {});
				return;
			}
			case "Target.attachToTarget": {
				const parsed = typeof msg.params?.targetId === "string" ? parseTargetId(msg.params.targetId) : null;
				const tab = parsed ? this.#tabs.get(parsed.tabId) : undefined;
				if (!parsed || !tab) {
					this.#replyError(conn, msg, `No target with id ${String(msg.params?.targetId)}`);
					return;
				}
				if (!(await this.#ensureAttached(tab))) {
					this.#replyError(conn, msg, this.#attachFailure(tab));
					return;
				}
				const sessionId = this.#mintSession(conn, parsed.kind, tab.tabId);
				const info = parsed.kind === "tab" ? this.#tabInfo(tab, true) : this.#pageInfo(tab, true);
				this.#emit(conn, "Target.attachedToTarget", { sessionId, targetInfo: info, waitingForDebugger: false });
				this.#reply(conn, msg, { sessionId });
				return;
			}
			case "Target.detachFromTarget": {
				const sessionId = typeof msg.params?.sessionId === "string" ? msg.params.sessionId : undefined;
				if (sessionId) this.#releaseSession(conn, sessionId, undefined);
				this.#reply(conn, msg, {});
				return;
			}
			case "Target.createTarget": {
				const url =
					typeof msg.params?.url === "string" && msg.params.url.length > 0 ? msg.params.url : "about:blank";
				const result = (await this.#rpc({ op: "createTab", url })) as { tab: TabSnapshot };
				if (!result?.tab || !this.#matchesContext(result.tab)) {
					if (result?.tab?.tabId !== undefined) await this.#rpc({ op: "removeTab", tabId: result.tab.tabId }).catch(() => {});
					this.#log("refused Target.createTarget: created tab was outside this lane's browser context", { conn: conn.id, context: this.#context });
					this.#replyError(
						conn,
						msg,
						this.#context === "incognito"
							? "Refused: the new tab did not open in this lane's Incognito context. Nothing was opened in a normal Chrome window."
							: "Refused: the new tab would be in an Incognito/private or non-normal window. Agent Multi Tab Use only opens tabs in the user's main normal Chrome window.",
					);
					return;
				}
				this.#onTabUpsert(result.tab);
				// Creating a tab is an explicit act of driving it.
				this.#claimTab(conn, result.tab.tabId);
				// Like real Chrome, announce the new target to an auto-attaching client
				// before answering: Playwright looks the page up right after the reply.
				const created = this.#tabs.get(result.tab.tabId);
				if (created && conn.autoAttach && (await this.#ensureAttached(created))) this.#emitTabAttached(conn, created);
				this.#reply(conn, msg, { targetId: pageTargetId(result.tab.tabId) });
				return;
			}
			case "Target.closeTarget": {
				const parsed = typeof msg.params?.targetId === "string" ? parseTargetId(msg.params.targetId) : null;
				const tab = parsed ? this.#tabs.get(parsed.tabId) : undefined;
				if (!parsed || !tab) {
					this.#replyError(conn, msg, `No target with id ${String(msg.params?.targetId)}`);
					return;
				}
				await this.#rpc({ op: "removeTab", tabId: parsed.tabId });
				this.#reply(conn, msg, { success: true });
				return;
			}
			case "Target.activateTarget": {
				const parsed = typeof msg.params?.targetId === "string" ? parseTargetId(msg.params.targetId) : null;
				if (parsed) await this.#rpc({ op: "activateTab", tabId: parsed.tabId });
				this.#reply(conn, msg, {});
				return;
			}
			case "Target.getTargetInfo": {
				const raw = typeof msg.params?.targetId === "string" ? msg.params.targetId : undefined;
				const parsed = raw ? parseTargetId(raw) : null;
				const tab = parsed ? this.#tabs.get(parsed.tabId) : undefined;
				if (parsed && tab) {
					const info =
						parsed.kind === "tab" ? this.#tabInfo(tab, tab.attached) : this.#pageInfo(tab, tab.attached);
					this.#reply(conn, msg, { targetInfo: info });
					return;
				}
				if (raw) {
					this.#replyError(conn, msg, `No target with id ${raw}`);
					return;
				}
				this.#reply(conn, msg, {
					targetInfo: {
						targetId: "relay-browser",
						type: "browser",
						title: "",
						url: "",
						attached: true,
						canAccessOpener: false,
					} satisfies TargetInfo,
				});
				return;
			}
			case "Browser.close":
				// Never close the user's browser; acknowledge and ignore.
				this.#log("refusing Browser.close from downstream client", { conn: conn.id });
				this.#reply(conn, msg, {});
				return;
			case "Browser.setDownloadBehavior":
				this.#reply(conn, msg, {});
				return;
			// Agents don't get to change site permissions in the user's real browser;
			// acknowledge so frameworks (Browser Use asks on start) carry on without them.
			case "Browser.grantPermissions":
			case "Browser.resetPermissions":
				this.#reply(conn, msg, {});
				return;
			case "Target.createBrowserContext":
				this.#log("refused Target.createBrowserContext (creating extra Incognito/private contexts is not allowed)", { conn: conn.id });
				this.#replyError(
					conn,
					msg,
					"Refused: Agent Multi Tab Use does not allow creating extra Incognito/private or separate browser contexts. Agents can only use their lane's own Chrome context.",
				);
				return;
			default:
				this.#replyError(conn, msg, `'${msg.method}' wasn't found`, CDP_ERROR_METHOD_NOT_FOUND);
		}
	}

	// ---- extension events -------------------------------------------------------

	#onCdpEvent(
		tabId: number,
		sourceSessionId: string | undefined,
		method: string,
		params?: Record<string, unknown>,
	): void {
		const tab = this.#tabs.get(tabId);
		if (!tab) return;
		// Track real child sessions so downstream commands can route back.
		if (method === "Target.attachedToTarget") {
			const child = params?.sessionId;
			if (typeof child === "string") {
				tab.realSessions.add(child);
				this.#realSessionTabs.set(child, tabId);
			}
		} else if (method === "Target.detachedFromTarget") {
			const child = params?.sessionId;
			if (typeof child === "string") {
				tab.realSessions.delete(child);
				this.#realSessionTabs.delete(child);
			}
		}
		if (sourceSessionId) {
			// Event from a real child session: pass through verbatim to every
			// connection that observes this tab.
			const payload = JSON.stringify({ sessionId: sourceSessionId, method, params });
			for (const conn of this.#conns.values()) {
				if (conn.sessionsForTab(tabId, "page").length > 0) conn.socket.send(payload);
			}
			return;
		}
		// Root-session event: fan out once per minted page session.
		for (const conn of this.#conns.values()) {
			for (const pageSession of conn.sessionsForTab(tabId, "page")) {
				conn.socket.send(JSON.stringify({ sessionId: pageSession, method, params }));
			}
		}
	}

	#onTabDetached(tabId: number, reason: string): void {
		const tab = this.#tabs.get(tabId);
		if (!tab) return;
		this.#log("tab detached", { tabId, reason });
		tab.attached = false;
		tab.attaching = null;
		// Only the user dismissing the debugging bar means hands off; anything else may attach again.
		if (reason === "canceled_by_user") tab.banned = true;
		// Chrome also drops the debugger when another extension's frame lands in the page
		// (the extension strips those frames in agent tabs): reattach so the agent keeps going.
		if (reason === "target_closed" && this.#sessionHolders(tabId).length > 0) {
			const now = Date.now();
			tab.drops = tab.drops.filter(t => now - t < 10_000).concat(now);
			if (tab.reattaching) return; // the running reattach sees the drop and goes again
			if (tab.drops.length <= 10) {
				tab.reattaching = this.#reattach(tab).finally(() => (tab.reattaching = null));
				return;
			}
		}
		// The user dismissed the debugger infobar (or the attach was torn
		// down): release the tab's omp-group membership too.
		this.#syncTabGrouping(tab);
		this.#retractTab(tab);
	}

	/** Reattach after an unasked drop and replay the agent's setup; child frame sessions and execution contexts start over. */
	async #reattach(tab: TabState): Promise<void> {
		// A password manager adds its frames in a burst, so a drop can land mid-replay: go again.
		while (tab.drops.length <= 10) {
			for (const child of tab.realSessions) {
				this.#realSessionTabs.delete(child);
				this.#onCdpEvent(tab.tabId, undefined, "Target.detachedFromTarget", { sessionId: child });
			}
			tab.realSessions.clear();
			if (!this.#tabs.has(tab.tabId) || !(await this.#ensureAttached(tab))) break;
			if (tab.setup.has("Runtime.enable")) this.#onCdpEvent(tab.tabId, undefined, "Runtime.executionContextsCleared", {});
			for (const [key, params] of tab.setup) {
				const method = key.split(" ")[0];
				await this.#rpc({ op: "send", tabId: tab.tabId, method, params }).catch(() => {});
			}
			if (tab.attached) {
				this.#log("tab reattached", { tabId: tab.tabId, replayed: tab.setup.size, drops: tab.drops.length });
				return;
			}
			await new Promise(resolve => setTimeout(resolve, 200));
		}
		this.#log("reattach gave up", { tabId: tab.tabId, drops: tab.drops.length });
		this.#syncTabGrouping(tab);
		this.#retractTab(tab);
	}

	#onTabRemoved(tabId: number): void {
		const tab = this.#tabs.get(tabId);
		if (!tab) return;
		this.#retractTab(tab);
		this.#tabs.delete(tabId);
		this.#laneClaims.delete(tabId);
		for (const conn of this.#conns.values()) conn.claims.delete(tabId);
	}

	#onTabUpsert(snap: TabSnapshot, opts: { silent?: boolean } = {}): void {
		if (!this.#matchesContext(snap)) {
			this.#onTabRemoved(snap.tabId);
			this.#log("ignored a tab from the other browser context", { tabId: snap.tabId, context: this.#context });
			return;
		}
		rememberRealPageId(snap.tabId, snap.targetId);
		let tab = this.#tabs.get(snap.tabId);
		if (!tab) {
			tab = new TabState(snap.tabId, snap);
			this.#tabs.set(snap.tabId, tab);
		} else {
			if (tab.url !== snap.url) tab.banned = false;
			// The user dragging a tab out of the omp group is an opt-out; the
			// relay never fights the user over grouping.
			if (tab.grouped && tab.ompGroupId !== undefined && snap.groupId !== tab.ompGroupId) {
				tab.grouped = false;
				tab.groupOptOut = true;
			}
			tab.update(snap);
		}
		if (opts.silent) return;
		// A tab the extension says this port owns (e.g. a popup an agent's page opened) is driven by it.
		if (snap.claimed) this.#laneClaims.add(snap.tabId);
		else if (snap.claimed === false) this.#laneClaims.delete(snap.tabId);
		const eligible = this.#eligible(tab);
		this.#syncTabGrouping(tab);
		if (eligible && !tab.announced) {
			tab.announced = true;
			for (const conn of this.#conns.values()) {
				if (!conn.discover) continue;
				this.#emit(conn, "Target.targetCreated", { targetInfo: this.#tabInfo(tab, tab.attached) });
				this.#emit(conn, "Target.targetCreated", { targetInfo: this.#pageInfo(tab, tab.attached) });
			}
			for (const conn of this.#conns.values()) {
				if (!conn.autoAttach) continue;
				void this.#ensureAttached(tab).then(ok => {
					if (ok) this.#emitTabAttached(conn, tab);
				});
			}
			return;
		}
		if (!eligible && tab.announced) {
			this.#retractTab(tab);
			return;
		}
		if (eligible && tab.announced) {
			for (const conn of this.#conns.values()) {
				if (!conn.discover) continue;
				this.#emit(conn, "Target.targetInfoChanged", { targetInfo: this.#tabInfo(tab, tab.attached) });
				this.#emit(conn, "Target.targetInfoChanged", { targetInfo: this.#pageInfo(tab, tab.attached) });
			}
		}
	}

	// ---- tab grouping -----------------------------------------------------------

	/** A tab belongs in the omp group when claimed by a client, controllable, unpinned, not user-opted-out, and not already in a user group. */
	#groupWorthy(tab: TabState): boolean {
		if (!this.#claimed(tab.tabId) || !this.#eligible(tab) || tab.pinned || tab.groupOptOut) return false;
		return tab.grouped || tab.groupId === -1;
	}

	/** Re-group every claimed tab (extension hello / reconnect). */
	#syncGrouping(): void {
		if (!this.#group) return;
		const worthy = [...this.#tabs.values()].filter(tab => this.#groupWorthy(tab) && !tab.grouped && !tab.grouping);
		if (worthy.length > 0) this.#requestGroup(worthy);
	}

	/** Reconcile one tab's group membership after a lifecycle event. */
	#syncTabGrouping(tab: TabState): void {
		if (!this.#group) return;
		if (this.#groupWorthy(tab)) {
			if (!tab.grouped && !tab.grouping) this.#requestGroup([tab]);
			return;
		}
		if (tab.grouped) {
			tab.grouped = false;
			tab.ompGroupId = undefined;
			tab.groupId = -1;
			void this.#rpc({ op: "ungroup", tabIds: [tab.tabId] }).catch(() => {});
		}
	}

	/**
	 * Queue tabs for grouping and drain serially. Overlapping group RPCs race
	 * the extension's non-atomic query→create→set-title sequence and mint
	 * duplicate omp groups, so at most one group RPC is ever in flight.
	 */
	#requestGroup(tabs: TabState[]): void {
		if (!this.#group) return;
		for (const tab of tabs) {
			tab.grouping = true;
			this.#groupQueue.push(tab);
		}
		if (!this.#groupDraining) void this.#drainGroupQueue();
	}

	async #drainGroupQueue(): Promise<void> {
		const group = this.#group;
		if (!group) return;
		this.#groupDraining = true;
		try {
			while (this.#groupQueue.length > 0) {
				const batch = this.#groupQueue.splice(0);
				const tabIds = batch.map(tab => tab.tabId);
				try {
					const result = await this.#rpc({ op: "group", tabIds, title: group.title, color: group.color });
					// Extension replies { grouped: { [tabId]: groupId } }; validate per entry.
					const grouped: Record<string, unknown> =
						result &&
						typeof result === "object" &&
						"grouped" in result &&
						result.grouped &&
						typeof result.grouped === "object"
							? (result.grouped as Record<string, unknown>)
							: {};
					for (const tab of batch) {
						const groupId = grouped[String(tab.tabId)];
						if (typeof groupId !== "number") continue;
						tab.grouped = true;
						tab.ompGroupId = groupId;
						tab.groupId = groupId;
					}
					this.#log("grouped tabs", { tabIds, grouped });
				} catch (err) {
					this.#log("tab grouping failed", { error: err instanceof Error ? err.message : String(err) });
				} finally {
					for (const tab of batch) tab.grouping = false;
				}
			}
		} finally {
			this.#groupDraining = false;
		}
	}

	/** Tear a tab out of every downstream connection (closed, detached, or now ineligible). */
	#retractTab(tab: TabState): void {
		for (const realSession of tab.realSessions) this.#realSessionTabs.delete(realSession);
		tab.realSessions.clear();
		for (const conn of this.#conns.values()) {
			const tabSessions = conn.sessionsForTab(tab.tabId, "tab");
			for (const pageSession of conn.sessionsForTab(tab.tabId, "page")) {
				conn.sessions.delete(pageSession);
				this.#emit(
					conn,
					"Target.detachedFromTarget",
					{ sessionId: pageSession, targetId: pageTargetId(tab.tabId) },
					tabSessions[0],
				);
			}
			for (const tabSession of tabSessions) {
				conn.sessions.delete(tabSession);
				this.#emit(conn, "Target.detachedFromTarget", { sessionId: tabSession, targetId: tabTargetId(tab.tabId) });
			}
			if (conn.discover && tab.announced) {
				this.#emit(conn, "Target.targetDestroyed", { targetId: pageTargetId(tab.tabId) });
				this.#emit(conn, "Target.targetDestroyed", { targetId: tabTargetId(tab.tabId) });
			}
		}
		tab.announced = false;
	}

	// ---- session + attach bookkeeping --------------------------------------------

	#mintSession(conn: CdpConnection, kind: "tab" | "page", tabId: number): string {
		const sessionId = `S${kind === "tab" ? "T" : "P"}${tabId}.${conn.id}.${++this.#sessionSeq}`;
		conn.sessions.set(sessionId, { kind, tabId });
		return sessionId;
	}

	#releaseSession(conn: CdpConnection, sessionId: string, parentSessionId: string | undefined): void {
		const ref = conn.sessions.get(sessionId);
		if (!ref) return;
		conn.sessions.delete(sessionId);
		const targetId = ref.kind === "tab" ? tabTargetId(ref.tabId) : pageTargetId(ref.tabId);
		this.#emit(conn, "Target.detachedFromTarget", { sessionId, targetId }, parentSessionId);
		if (ref.kind === "tab") {
			for (const pageSession of conn.sessionsForTab(ref.tabId, "page")) {
				conn.sessions.delete(pageSession);
				this.#emit(
					conn,
					"Target.detachedFromTarget",
					{ sessionId: pageSession, targetId: pageTargetId(ref.tabId) },
					sessionId,
				);
			}
		}
	}

	/** Connections currently holding any session on a tab. */
	#sessionHolders(tabId: number): CdpConnection[] {
		const out: CdpConnection[] = [];
		for (const conn of this.#conns.values()) {
			if (conn.sessionsForTab(tabId).length > 0) out.push(conn);
		}
		return out;
	}

	#emitTabAttached(conn: CdpConnection, tab: TabState): void {
		const kind = conn.tabTargets ? "tab" : "page";
		if (conn.sessionsForTab(tab.tabId, kind).length > 0) return;
		const sessionId = this.#mintSession(conn, kind, tab.tabId);
		this.#emit(conn, "Target.attachedToTarget", {
			sessionId,
			targetInfo: kind === "tab" ? this.#tabInfo(tab, true) : this.#pageInfo(tab, true),
			waitingForDebugger: false,
		});
	}

	async #ensureAttached(tab: TabState): Promise<boolean> {
		if (tab.attached) return true;
		if (tab.banned) return false;
		if (tab.attaching) return await tab.attaching;
		const attempt = this.#rpc({ op: "attach", tabId: tab.tabId })
			.then(() => {
				tab.attached = true;
				tab.attachError = "";
				return true;
			})
			.catch(err => {
				tab.attachError = err instanceof Error ? err.message : String(err);
				this.#log("attach failed", { tabId: tab.tabId, url: tab.url, error: tab.attachError });
				if (PERMANENT_ATTACH_ERROR.test(tab.attachError)) tab.banned = true;
				return false;
			})
			.finally(() => {
				tab.attaching = null;
			});
		tab.attaching = attempt;
		return await attempt;
	}

	#attachFailure(tab: TabState): string {
		const why = tab.banned && !tab.attachError ? "the user closed the debugging bar on it" : tab.attachError || "unknown error";
		const hint = FOREIGN_EXTENSION_FRAME.test(why)
			? " (another Chrome extension has a frame in this page; Chrome blocks debugging until it is gone. Retry, or ask the user to set that extension's site access to 'On click')"
			: "";
		return `Cannot attach to tab ${tab.tabId} (${tab.url}): ${why}${hint}`;
	}

	#eligible(tab: TabState): boolean {
		if (tab.incognito !== (this.#context === "incognito")) return false;
		if (tab.banned) return false;
		// A sleeping tab an agent owns is woken on attach; other sleeping tabs stay hidden.
		if (tab.sleeping && !this.#claimed(tab.tabId)) return false;
		if (!tab.url) return true;
		return !INELIGIBLE_URL.test(tab.url);
	}

	#tabInfo(tab: TabState, attached: boolean): TargetInfo {
		return {
			targetId: tabTargetId(tab.tabId),
			type: "tab",
			title: tab.title,
			url: tab.url || "about:blank",
			attached,
			canAccessOpener: false,
			browserContextId: this.#contextId,
		};
	}

	#pageInfo(tab: TabState, attached: boolean): TargetInfo {
		return {
			targetId: pageTargetId(tab.tabId),
			type: "page",
			title: tab.title,
			url: tab.url || "about:blank",
			attached,
			canAccessOpener: false,
			browserContextId: this.#contextId,
		};
	}

	// ---- plumbing ---------------------------------------------------------------

	#reply(conn: CdpConnection, msg: CdpCommand, result: Record<string, unknown>): void {
		conn.socket.send(JSON.stringify({ id: msg.id, sessionId: msg.sessionId, result }));
	}

	#replyError(conn: CdpConnection, msg: CdpCommand, message: string, code = CDP_ERROR_SERVER): void {
		conn.socket.send(JSON.stringify({ id: msg.id, sessionId: msg.sessionId, error: { code, message } }));
	}

	#emit(conn: CdpConnection, method: string, params: Record<string, unknown>, sessionId?: string): void {
		conn.socket.send(JSON.stringify({ sessionId, method, params }));
	}

	async #rpc(req: RelayRpcRequest, timeoutMs = RPC_TIMEOUT_MS): Promise<unknown> {
		if (!this.#ext && !(await this.waitReady())) {
			throw new Error("Chrome isn't connected to Agent Multi Tab Use right now (waited 10s). Check Chrome is open and the companion app is running, then retry.");
		}
		const ext = this.#ext!;
		const id = ++this.#rpcSeq;
		const { promise, resolve, reject } = Promise.withResolvers<unknown>();
		const timer = setTimeout(() => {
			this.#pendingRpc.delete(id);
			reject(new Error(`extension rpc '${req.op}' timed out after ${timeoutMs}ms`));
		}, timeoutMs);
		this.#pendingRpc.set(id, { resolve, reject, timer });
		ext.send(JSON.stringify({ t: "rpc", id, ...req } satisfies RelayToExtMessage));
		return promise;
	}
}
