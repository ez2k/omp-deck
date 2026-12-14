/**
 * omp extension, the dashboard's live link to a session:
 * - Reports background work (async subagents, background bash jobs, results still waiting to be
 *   delivered) and the thinking level. `omp collab list` only says whether a turn is in flight, so
 *   without this a session whose subagents keep working after its turn looks idle, and an update
 *   restart would cut them off.
 * - Applies the dashboard's model / thinking-level changes (`/model <id>` in the TUI only opens a
 *   picker, and collab guests cannot run it), long-polling omp-web for them.
 *
 * Talks only to omp-web on loopback, authenticated with the token omp-web writes to data/internal-token.
 */
import fs from "node:fs";
import path from "node:path";

const DATA_DIR = path.resolve(import.meta.dir, "..", "data");
const CHECK_MS = 3_000;
/** Unchanged state is re-sent this often, so omp-web can tell a live report from a stale one. */
const HEARTBEAT_MS = 15_000;
const CONTROL_POLL_MS = 25_000;
const RETRY_MS = 3_000;
/** Bumped when the dashboard gains a control this extension can carry out. */
const CONTROL_VERSION = 4; // 1: model/thinking, 2: + account choice, 3: + prompts from the dashboard bot, 4: + settings, compact
/** This omp process (subagents included) as one screen user. */
const SCREEN_KEY = crypto.randomUUID();
/** How long a computer-tool call waits for another session to finish with the screen, and how often it asks. */
const SCREEN_WAIT_MS = 30 * 60_000;
const SCREEN_POLL_MS = 2_000;

function readConfig(): { base: string; token: string } | null {
	try {
		const token = fs.readFileSync(path.join(DATA_DIR, "internal-token"), "utf8").trim();
		const env = fs.readFileSync(path.join(DATA_DIR, "env"), "utf8");
		const port = /^PORT=(\d+)/m.exec(env)?.[1] ?? "7470";
		return token ? { base: `http://127.0.0.1:${port}`, token } : null;
	} catch {
		return null;
	}
}

async function call(pathname: string, init: RequestInit = {}, timeoutMs = 5_000): Promise<Response | null> {
	const cfg = readConfig();
	if (!cfg) return null;
	try {
		return await fetch(cfg.base + pathname, {
			...init,
			headers: { "Content-Type": "application/json", "X-Omp-Web-Token": cfg.token, ...init.headers },
			signal: AbortSignal.timeout(timeoutMs),
		});
	} catch {
		return null;
	}
}

interface JobItem {
	id?: string;
	type?: string;
	label?: string;
	startTime?: number;
}

interface ModelLike {
	provider: string;
	id: string;
}

/** One stored OAuth account as omp's auth storage lists it (`authStorage.oauth.accounts`). */
interface AccountSummary {
	credentialId: number;
	email?: string;
	orgId?: string;
	accountId?: string;
	active: boolean;
}

interface AuthStorage {
	oauth: { accounts(provider: string, sessionId?: string): AccountSummary[] };
	sessions: {
		pin(provider: string, sessionId: string, credentialId: number): boolean;
		release(provider: string, sessionId: string): boolean;
	};
}

interface Ctx {
	agent?: { kind: string };
	cwd?: string;
	ui?: { setWorkingMessage?(message?: string): void };
	isIdle?(): boolean;
	compact?(): Promise<void>;
	/** Built-in modes (interactive sessions only). */
	sessionModes?: {
		getState(): { plan: { status: string } };
		set(request: { mode: "plan"; action: "enter" | "exit" }): Promise<{ ok: boolean; code?: string; message?: string }>;
	};
	model?: ModelLike;
	sessionManager?: { getSessionId(): string; getSessionName?(): string | undefined };
	modelRegistry?: { find(provider: string, id: string): ModelLike | undefined; authStorage?: AuthStorage };
	getAsyncJobSnapshot?(): { running?: JobItem[]; delivery?: { queued?: number } } | null;
}

interface Pi {
	on<E>(event: string, handler: (event: E, ctx: Ctx) => unknown): void;
	setModel(model: ModelLike): Promise<boolean>;
	getThinkingLevel(): string | undefined;
	setThinkingLevel(level: string): void;
	sendUserMessage(content: string, options?: { deliverAs?: "steer" | "followUp" }): Promise<void>;
	getServiceTiers?(): Record<string, string | undefined>;
	setServiceTier?(family: string, tier: string | undefined): void;
	/** omp's own module, for its settings (runtime overrides last as long as this process). */
	pi?: {
		Settings?: { instance?: unknown };
		/** Any exported setting handle: its class makes handles for the settings omp does not export. */
		cfgExtensionTranscriptPresenters?: { constructor: new (definition: Record<string, unknown>) => SettingHandle };
	};
}

interface SettingHandle {
	get(settings: unknown): unknown;
	override(settings: unknown, value: unknown): void;
}

/** omp's setting definitions the dashboard changes (a handle reads and writes by id). */
const SETTING_DEFS = {
	approval: { id: "tools.approvalMode", type: "enum", values: ["always-ask", "write", "yolo"], default: "yolo" },
	compaction: { id: "compaction.enabled", type: "boolean", default: true },
} as const;

/** Per-session settings the dashboard sets (omp-web saves them and hands them back at every start). */
interface SessionSettings {
	fast?: boolean;
	approval?: string;
	compaction?: boolean;
}
/** Families that take a priority tier; "fast" turns it on for each, so a model switch keeps it. */
const FAST_FAMILIES = ["anthropic", "openai"];

interface Control {
	id: string;
	model?: string;
	thinking?: string;
	/** provider -> account identity key to pin, or "" to let omp choose again. */
	accounts?: Record<string, string>;
	/** A message for the session, as if typed (queued after the current work when busy). */
	prompt?: string;
	settings?: SessionSettings;
	/** Compact the context now. */
	compact?: boolean;
	/** Enter or leave plan mode. */
	plan?: boolean;
}

/** The identity key `omp usage accounts` prints and the dashboard stores: `email:<address>|org:<id>`. */
function accountKey(a: AccountSummary): string | null {
	if (!a.email) return null;
	return a.orgId ? `email:${a.email}|org:${a.orgId}` : `email:${a.email}`;
}

export default function sessionBridge(pi: Pi): void {
	let timer: Timer | null = null;
	let last = "";
	let lastSentAt = 0;
	/** Bumped on every session start/shutdown; a control loop from an older generation stops. */
	let generation = 0;
	/** provider -> account key the dashboard chose for this session (re-pinned before every run). */
	let chosen: Record<string, string> = {};

	/**
	 * Pins the chosen accounts as explicit session pins: omp never moves an explicit pin for ranking
	 * or reserve, only past an account that is blocked (hit its limit), so work does not stop. An
	 * Anthropic pin goes cold after an idle hour, hence re-pinning before each run.
	 */
	const pinChosen = (ctx: Ctx): string | null => {
		const auth = ctx.modelRegistry?.authStorage;
		const sessionId = ctx.sessionManager?.getSessionId?.();
		if (!auth || !sessionId) return "이 omp 버전에서는 계정을 고를 수 없습니다";
		for (const [provider, key] of Object.entries(chosen)) {
			const account = auth.oauth.accounts(provider, sessionId).find(a => accountKey(a) === key);
			if (!account) return `로그인된 계정이 아닙니다: ${key.replace(/^email:|\|org:.*$/g, "")}`;
			auth.sessions.pin(provider, sessionId, account.credentialId);
		}
		return null;
	};

	/** The account now serving `provider` in this session. */
	const activeAccount = (ctx: Ctx, provider: string): string | null => {
		const auth = ctx.modelRegistry?.authStorage;
		const sessionId = ctx.sessionManager?.getSessionId?.();
		const active = auth && sessionId ? auth.oauth.accounts(provider, sessionId).find(a => a.active) : undefined;
		return active ? accountKey(active) : null;
	};

	/** provider -> the account now serving it (the model's provider, plus any with a choice). */
	const activeAccounts = (ctx: Ctx) => {
		const out: Record<string, string> = {};
		for (const provider of new Set([ctx.model?.provider, ...Object.keys(chosen)].filter((p): p is string => !!p))) {
			const key = activeAccount(ctx, provider);
			if (key) out[provider] = key;
		}
		return out;
	};

	/** The settings instance and a handle per setting; null when this omp has neither. */
	let handles: { settings: unknown; approval: SettingHandle; compaction: SettingHandle } | null | undefined;
	const settingHandles = () => {
		if (handles !== undefined) return handles;
		try {
			const settings = pi.pi?.Settings?.instance;
			const Setting = pi.pi?.cfgExtensionTranscriptPresenters?.constructor;
			handles = settings && Setting
				? { settings, approval: new Setting({ ...SETTING_DEFS.approval }), compaction: new Setting({ ...SETTING_DEFS.compaction }) }
				: null;
		} catch {
			handles = null;
		}
		return handles;
	};

	/** What the session runs with now, as the dashboard shows it. */
	const currentSettings = (ctx: Ctx) => {
		const h = settingHandles();
		if (!h || !pi.getServiceTiers) return null;
		const modes = ctx.sessionModes?.getState();
		return {
			fast: Object.values(pi.getServiceTiers()).includes("priority"),
			approval: String(h.approval.get(h.settings) ?? "yolo"),
			compaction: h.compaction.get(h.settings) !== false,
			plan: modes ? modes.plan.status === "active" : null,
		};
	};

	const applySettings = (v: SessionSettings): string | null => {
		const h = settingHandles();
		if (!h || !pi.setServiceTier) return "이 omp 버전에서는 세션 설정을 바꿀 수 없습니다";
		if (v.fast !== undefined) for (const family of FAST_FAMILIES) pi.setServiceTier(family, v.fast ? "priority" : undefined);
		if (v.approval !== undefined) h.approval.override(h.settings, v.approval);
		if (v.compaction !== undefined) h.compaction.override(h.settings, v.compaction);
		return null;
	};

	const report = async (ctx: Ctx) => {
		const sessionId = ctx.sessionManager?.getSessionId?.();
		if (!sessionId) return;
		const snap = ctx.getAsyncJobSnapshot?.() ?? null;
		const running = (snap?.running ?? []).map(j => ({
			type: String(j.type ?? "job"),
			label: String(j.label ?? "").slice(0, 120),
			startTime: typeof j.startTime === "number" ? j.startTime : 0,
		}));
		const body = JSON.stringify({
			sessionId,
			pid: process.pid,
			running,
			queued: snap?.delivery?.queued ?? 0,
			thinking: pi.getThinkingLevel() ?? null,
			accounts: activeAccounts(ctx),
			chosen,
			settings: currentSettings(ctx),
			control: CONTROL_VERSION,
		});
		if (body === last && Date.now() - lastSentAt < HEARTBEAT_MS) return;
		const res = await call("/internal/session-activity", { method: "POST", body });
		if (res?.ok) {
			last = body;
			lastSentAt = Date.now();
		}
	};

	const apply = async (c: Control, ctx: Ctx): Promise<{ ok: boolean; error?: string }> => {
		if (c.model) {
			const slash = c.model.indexOf("/");
			const model = slash > 0 ? ctx.modelRegistry?.find(c.model.slice(0, slash), c.model.slice(slash + 1)) : undefined;
			if (!model) return { ok: false, error: `이 세션에서 쓸 수 없는 모델입니다: ${c.model}` };
			if (!(await pi.setModel(model))) return { ok: false, error: `${c.model}에 로그인된 계정이 없습니다` };
		}
		// After the model: a level the new model lacks is clamped by omp itself.
		if (c.thinking) pi.setThinkingLevel(c.thinking);
		if (c.accounts) {
			const auth = ctx.modelRegistry?.authStorage;
			const sessionId = ctx.sessionManager?.getSessionId?.();
			if (!auth || !sessionId) return { ok: false, error: "이 omp 버전에서는 계정을 고를 수 없습니다" };
			const next = { ...chosen };
			for (const [provider, key] of Object.entries(c.accounts)) {
				if (key) next[provider] = key;
				else {
					delete next[provider];
					auth.sessions.release(provider, sessionId); // "자동": omp ranks the accounts again
				}
			}
			const previous = chosen;
			chosen = next;
			const error = pinChosen(ctx);
			if (error) {
				chosen = previous;
				return { ok: false, error };
			}
		}
		if (c.settings) {
			const error = applySettings(c.settings);
			if (error) return { ok: false, error };
		}
		if (c.plan !== undefined) {
			if (!ctx.sessionModes) return { ok: false, error: "이 세션에서는 플랜 모드를 바꿀 수 없습니다" };
			const r = await ctx.sessionModes.set({ mode: "plan", action: c.plan ? "enter" : "exit" });
			if (!r.ok) {
				return { ok: false, error: r.code === "busy" ? "작업 중에는 플랜 모드를 바꿀 수 없습니다. 쉬고 있을 때 다시 시도하세요" : r.message ?? "플랜 모드를 바꾸지 못했습니다" };
			}
		}
		if (c.compact) {
			if (!ctx.compact) return { ok: false, error: "이 omp 버전에서는 압축할 수 없습니다" };
			// Compaction takes a while: answer now, the dashboard sees the session busy meanwhile.
			void ctx.compact().catch(() => {});
		}
		if (c.prompt) await pi.sendUserMessage(c.prompt, { deliverAs: "followUp" });
		return { ok: true };
	};

	const controlLoop = async (ctx: Ctx, gen: number) => {
		const sessionId = ctx.sessionManager?.getSessionId?.();
		if (!sessionId) return;
		while (gen === generation) {
			const res = await call(`/internal/session-control/${sessionId}?pid=${process.pid}`, {}, CONTROL_POLL_MS + 5_000);
			if (gen !== generation) return;
			if (!res || (!res.ok && res.status !== 204)) {
				await Bun.sleep(RETRY_MS); // omp-web down or restarting
				continue;
			}
			if (res.status === 204) continue;
			const c = (await res.json().catch(() => null)) as Control | null;
			if (!c?.id) continue;
			let result: { ok: boolean; error?: string };
			try {
				result = await apply(c, ctx);
			} catch (err) {
				result = { ok: false, error: err instanceof Error ? err.message : String(err) };
			}
			await call(`/internal/session-control/${sessionId}/result`, { method: "POST", body: JSON.stringify({ id: c.id, ...result }) });
			last = ""; // report the new thinking level now
			void report(ctx);
		}
	};

	pi.on("session_start", (_event, ctx) => {
		if (ctx.agent?.kind === "sub") return;
		clearInterval(timer ?? undefined);
		const gen = ++generation;
		last = "";
		chosen = {};
		timer = setInterval(() => void report(ctx), CHECK_MS);
		void (async () => {
			// The account chosen for this session, or else for its project folder.
			const sessionId = ctx.sessionManager?.getSessionId?.() ?? "";
			const q = new URLSearchParams({ sessionId, cwd: ctx.cwd ?? process.cwd() });
			const res = await call(`/internal/session-accounts?${q}`);
			const body = res?.ok ? ((await res.json().catch(() => null)) as { accounts?: Record<string, string> } | null) : null;
			if (gen !== generation) return;
			chosen = body?.accounts ?? {};
			pinChosen(ctx);
			// Settings chosen on the dashboard, again after a restart (overrides end with the process).
			const saved = await call(`/internal/session-settings?${q}`);
			const settings = saved?.ok ? ((await saved.json().catch(() => null)) as { settings?: SessionSettings } | null)?.settings : null;
			if (gen !== generation) return;
			if (settings && Object.keys(settings).length) applySettings(settings);
			void report(ctx);
		})();
		void controlLoop(ctx, gen);
	});
	pi.on("agent_start", (_event, ctx) => {
		if (ctx.agent?.kind === "sub" || !Object.keys(chosen).length) return;
		pinChosen(ctx);
	});
	// A provider that answers "model not found" for the account in use (e.g. a model only some plans
	// get): the dashboard remembers the pair and stops offering it. A reply from the pair (the plan
	// gained the model) clears that again; once per pair and process is enough.
	const answered = new Set<string>();
	pi.on<{ message?: { role?: string; provider?: string; model?: string; errorMessage?: string; stopReason?: string } }>(
		"message_end",
		(event, ctx) => {
			const m = event.message;
			if (m?.role !== "assistant" || !m.provider || !m.model) return;
			const model = `${m.provider}/${m.model}`;
			if (m.errorMessage) {
				if (!/not_found_error/.test(m.errorMessage) || !/\bmodel\b/i.test(m.errorMessage)) return;
				const account = activeAccount(ctx, m.provider);
				if (!account) return;
				answered.delete(`${model} ${account}`);
				void call("/internal/model-unavailable", { method: "POST", body: JSON.stringify({ model, account }) });
				return;
			}
			if (ctx.agent?.kind === "sub" || m.stopReason === "error" || m.stopReason === "aborted") return;
			const account = activeAccount(ctx, m.provider);
			if (!account || answered.has(`${model} ${account}`)) return;
			answered.add(`${model} ${account}`);
			void call("/internal/model-unavailable", { method: "POST", body: JSON.stringify({ model, account, available: true }) });
		},
	);
	// One screen, one driver: on a remote computer the agent's relay leases the screen to one session
	// (or remote task) at a time, in order. Another one using it makes this call wait its turn (the
	// session shows that it waits) and then go ahead. Elsewhere `/internal/screen` does not exist.
	let screenClaimed = false;
	const releaseScreen = () => {
		if (!screenClaimed) return;
		screenClaimed = false;
		void call(`/internal/screen?key=${SCREEN_KEY}`, { method: "DELETE" });
	};
	pi.on<{ toolName?: string }>("tool_call", async (event, ctx) => {
		if (event.toolName !== "computer") return;
		const label = ctx.sessionManager?.getSessionName?.() || path.basename(ctx.cwd ?? process.cwd());
		const gen = generation;
		const deadline = Date.now() + SCREEN_WAIT_MS;
		let waited = false;
		try {
			for (;;) {
				const res = await call("/internal/screen", { method: "POST", body: JSON.stringify({ key: SCREEN_KEY, label }) });
				if (res?.ok) screenClaimed = true;
				if (res?.status !== 409) return;
				const body = (await res.json().catch(() => null)) as { error?: string; holder?: string; position?: number } | null;
				// The turn was stopped (or the session ended) while waiting: leave the line.
				if (gen !== generation || ctx.isIdle?.()) {
					void call(`/internal/screen?key=${SCREEN_KEY}`, { method: "DELETE" });
					return { block: true, reason: "화면을 기다리던 중에 중단되었습니다" };
				}
				if (Date.now() > deadline) {
					return { block: true, reason: `${body?.error ?? "다른 세션이 이 컴퓨터의 화면을 쓰는 중입니다"}. ${SCREEN_WAIT_MS / 60_000}분을 기다려도 비지 않았습니다` };
				}
				ctx.ui?.setWorkingMessage?.(`화면 대기 중: ${body?.holder ?? "다른 세션"}이(가) 쓰는 중 (${body?.position ?? 1}번째)`);
				waited = true;
				await Bun.sleep(SCREEN_POLL_MS);
			}
		} finally {
			if (waited) ctx.ui?.setWorkingMessage?.();
		}
	});
	pi.on("agent_end", (_event, ctx) => {
		if (ctx.agent?.kind !== "sub") releaseScreen();
	});
	pi.on("session_shutdown", () => {
		generation++;
		clearInterval(timer ?? undefined);
		timer = null;
		releaseScreen();
	});
}
