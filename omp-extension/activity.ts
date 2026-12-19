/**
 * omp extension, the dashboard's live link to a session:
 * - Reports background work (async subagents, background bash jobs, results still waiting to be
 *   delivered) and the thinking level. `omp collab list` only says whether a turn is in flight, so
 *   without this a session whose subagents keep working after its turn looks idle, and an update
 *   restart would cut them off.
 * - Applies the dashboard's model / thinking-level changes (`/model <id>` in the TUI only opens a
 *   picker, and collab guests cannot run it), long-polling omp-web for them.
 * - Runs the dashboard's autonomous jobs one at a time through omp's native goal mode: starts,
 *   resumes, pauses and drops the goal, holds commands to approval meanwhile, enforces the job's
 *   token, time and cost limits itself and reports the run's progress with the activity.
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
const CONTROL_VERSION = 5; // 1: model/thinking, 2: + account choice, 3: + prompts from the dashboard bot, 4: + settings, compact, 5: + autonomy
/** This omp process (subagents included) as one screen user. */
const SCREEN_KEY = crypto.randomUUID();
/** How long a computer-tool call waits for another session to finish with the screen, and how often it asks. */
const SCREEN_WAIT_MS = 30 * 60_000;
const SCREEN_POLL_MS = 2_000;
/** How long stopping managed work (abort, then the goal transition) may take: omp-web waits ~15 s for a result. */
const AUTONOMY_SETTLE_MS = 10_000;
/** A run idle this long with its goal still active made no progress (omp's continuation gave up). */
const AUTONOMY_STALL_MS = 30_000;
/** A turn that ended in an error fails the run once the session stays idle this long (omp may retry first). */
const AUTONOMY_ERROR_GRACE_MS = 5_000;
/** How long a spent token budget leaves the turn to wrap up before it is stopped. */
const AUTONOMY_WRAPUP_MS = 120_000;
const AUTONOMY_TEXT_MAX = 1_500;
/** What a resumed goal's first turn is told (the goal's own prompt carries the objective and budget). */
const RESUME_PROMPT = "Resume the paused goal and keep working until it is complete.";
/** Approval modes from most permissive; an unknown mode counts as strict. Commands ask from `write` on. */
const APPROVAL_RANK: Record<string, number> = { yolo: 0, write: 1, "always-ask-cached": 2, "always-ask": 3 };
const COMMANDS_ASK = 1;
const approvalRank = (mode: string) => APPROVAL_RANK[mode] ?? 3;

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

const clip = (text: string, max = AUTONOMY_TEXT_MAX) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/**
 * Spend of every agent in this process (the main session and its subagents, each with its own
 * instance of this extension), from assistant usage. `unpriced` counts replies whose tokens had no price.
 */
const spend = { cost: 0, unpriced: 0 };

/** A tool call waiting for approval, in any agent of this process. */
interface PendingApproval {
	id: string;
	tool: string;
	prompt: string;
	/** Whether the extension may answer it (`ctx.resolveToolApproval`); otherwise only the session's own dialog can. */
	remote: boolean;
	resolve(answer: "once" | "deny"): boolean;
}
const approvals = new Map<string, PendingApproval>();
/** The main session's instance, told when an approval opens or closes so it reports at once. */
let approvalsChanged: (() => void) | null = null;

interface JobItem {
	id?: string;
	type?: string;
	label?: string;
	startTime?: number;
}

interface ModelLike {
	provider: string;
	id: string;
	/** USD per million tokens. */
	cost?: { input?: number; output?: number };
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

interface ModeState {
	plan: { status: string };
	goal: { status: "inactive" | "active" | "paused"; objective?: string; tokenBudget?: number };
}
type ModeRequest =
	| { mode: "plan"; action: "enter" | "exit" }
	| { mode: "goal"; action: "enter"; objective: string; tokenBudget?: number }
	| { mode: "goal"; action: "pause" | "resume" | "drop" };
interface ModeResult {
	ok: boolean;
	code?: "busy" | "conflict" | "disabled" | "invalid_request";
	message?: string;
}

/** omp's goal record, as `goal_updated` carries it. */
interface GoalLike {
	objective: string;
	status: "active" | "paused" | "budget-limited" | "complete" | "dropped";
	tokenBudget?: number;
	tokensUsed: number;
}

interface Ctx {
	agent?: { kind: string };
	cwd?: string;
	ui?: { setWorkingMessage?(message?: string): void };
	isIdle?(): boolean;
	abort?(): void;
	compact?(): Promise<void>;
	/** Answer a pending tool approval as if picked in its dialog; false when it no longer takes that answer. */
	resolveToolApproval?(approvalId: string, answer: "once" | "deny"): boolean;
	/** Built-in modes (interactive sessions only). */
	sessionModes?: {
		getState(): ModeState;
		set(request: ModeRequest): Promise<ModeResult>;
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
	approval: { id: "tools.approvalMode", type: "enum", values: ["always-ask", "always-ask-cached", "write", "yolo"], default: "yolo" },
	compaction: { id: "compaction.enabled", type: "boolean", default: true },
	/** Per-tool policies (`allow` / `prompt` / `deny`), honoured in every approval mode. */
	policies: { id: "tools.approval", type: "record", default: {} },
	patterns: { id: "bash.patterns", type: "array", default: [] },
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
	autonomy?: AutonomyControl;
}

/**
 * One step of a dashboard job. `seconds` and `maxCost` (USD, 0 = none) are what remains of the job's
 * limits; `tokenBudget` is the native goal's absolute cap.
 */
interface AutonomyControl {
	action: "start" | "resume" | "pause" | "cancel" | "approve" | "deny";
	runId: string;
	objective: string;
	tokenBudget: number;
	seconds: number;
	maxCost: number;
	approvalId?: string;
	/** The omp process the step is for; another one refuses it. */
	pid?: number;
}

type RunStatus = "idle" | "running" | "paused" | "completed" | "failed" | "limited" | "cancelled";
const TERMINAL: Partial<Record<RunStatus, true>> = { completed: true, failed: true, limited: true, cancelled: true };

/** The managed run: one dashboard job's goal in this process. */
interface Run {
	runId: string;
	objective: string;
	status: RunStatus;
	/** Native goal tokens used. */
	used: number;
	/** Cost of the run's earlier running stretches; while running, plus `spend.cost - mark`. */
	carried: number;
	mark: number;
	unpricedMark: number;
	/** Absolute limits of the current running stretch (costCap 0 = none). */
	deadline: number;
	costCap: number;
	tokenBudget: number;
	/** Last sign of work: start, resume, a turn starting or ending, background jobs. */
	activeAt: number;
	/** The newest turn ended in this error. */
	error: string;
	/** When the token budget ran out; the turn gets to wrap up. */
	budgetAt: number;
	/** The goal reported itself complete; the run ends with its turn. */
	completing: boolean;
	/** Cancelled while the user worked in the session: its goal is dropped once idle. */
	dropPending: boolean;
	/** Why the run stopped, before the agent's own words. */
	note: string;
	/** The agent's newest reply text. */
	text: string;
}

const runCost = (run: Run) => (run.status === "running" ? run.carried + spend.cost - run.mark : run.carried);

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
	let handles: ({ settings: unknown } & Record<keyof typeof SETTING_DEFS, SettingHandle>) | null | undefined;
	const settingHandles = () => {
		if (handles !== undefined) return handles;
		try {
			const settings = pi.pi?.Settings?.instance;
			const Setting = pi.pi?.cfgExtensionTranscriptPresenters?.constructor;
			handles = settings && Setting
				? {
						settings,
						approval: new Setting({ ...SETTING_DEFS.approval }),
						compaction: new Setting({ ...SETTING_DEFS.compaction }),
						policies: new Setting({ ...SETTING_DEFS.policies }),
						patterns: new Setting({ ...SETTING_DEFS.patterns }),
					}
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

	/** The dashboard job running through this session's goal, kept with its outcome until the next job. */
	let run: Run | null = null;
	/** Approval mode to put back once the running job stops (it held commands to approval meanwhile). */
	let approvalRestore: string | null = null;
	/** Per-tool policies to put back: a running job sets aside every `allow`, which outranks the mode. */
	let policiesRestore: Record<string, unknown> | null = null;
	/** One of our own goal transitions is under way: its `goal_updated` events are not the user's doing. */
	let transitioning = false;
	/** Orders activity reports and control results, so omp-web can drop one that arrives late. */
	let seq = 0;
	let chain: Promise<unknown> = Promise.resolve();
	/** Runs job steps one at a time: controls, limit checks and stops never interleave. */
	const serial = <T>(fn: () => Promise<T>): Promise<T> => {
		const next = chain.then(fn, fn);
		chain = next.catch(() => {});
		return next;
	};

	/**
	 * Holds commands to approval for a running job: at least `write` (asks before commands), and no
	 * per-tool `allow`. Setting layers merge per key, so an `allow` is overridden with "", which names
	 * no policy and leaves the call to the mode. Returns why that failed, or null.
	 */
	const enforceApproval = (): string | null => {
		const h = settingHandles();
		if (!h) return "이 omp 버전에서는 명령 승인을 강제할 수 없습니다";
		// A shell allow rule outranks both the mode and per-tool prompts. Never replace the
		// user's ordered rules with a wildcard prompt: that could override an existing deny.
		const patterns = h.patterns.get(h.settings) as { approval?: string }[] | undefined;
		if (patterns?.some(rule => rule?.approval?.toLowerCase() === "allow")) {
			return "bash.patterns에 자동 허용 규칙이 있어 시작할 수 없습니다. / Remove shell allow rules before running goals.";
		}
		const current = String(h.approval.get(h.settings) ?? "yolo");
		if (approvalRank(current) < COMMANDS_ASK) {
			approvalRestore ??= current;
			h.approval.override(h.settings, "write");
		}
		const isAllow = (value: unknown) => String(value).trim().toLowerCase() === "allow";
		const policies = (h.policies.get(h.settings) ?? {}) as Record<string, unknown>;
		const allowed = Object.keys(policies).filter(tool => isAllow(policies[tool]));
		if (!allowed.length) return null;
		policiesRestore ??= policies;
		h.policies.override(h.settings, { ...policies, ...Object.fromEntries(allowed.map(tool => [tool, ""])) });
		const after = (h.policies.get(h.settings) ?? {}) as Record<string, unknown>;
		return allowed.some(tool => isAllow(after[tool])) ? `도구별 자동 허용(tools.approval: ${allowed.join(", ")})을 끌 수 없어 명령 승인을 지킬 수 없습니다` : null;
	};
	const restoreApproval = () => {
		const h = settingHandles();
		if (!h) return;
		if (approvalRestore !== null) h.approval.override(h.settings, approvalRestore);
		if (policiesRestore !== null) h.policies.override(h.settings, policiesRestore);
		approvalRestore = null;
		policiesRestore = null;
	};

	/**
	 * `saved`: the session's stored choice, re-applied at start. A running job keeps commands asking:
	 * the dashboard cannot weaken that meanwhile, and a saved weaker mode waits until the job stops.
	 */
	const applySettings = (v: SessionSettings, source: "control" | "saved"): string | null => {
		const h = settingHandles();
		if (!h || !pi.setServiceTier) return "이 omp 버전에서는 세션 설정을 바꿀 수 없습니다";
		let approval = v.approval;
		if (approval !== undefined && run?.status === "running") {
			if (approvalRank(approval) >= COMMANDS_ASK) approvalRestore = null;
			else if (source === "control") return "자동 작업이 도는 동안에는 명령 승인을 끌 수 없습니다";
			else {
				approvalRestore = approval;
				approval = undefined;
			}
		}
		if (v.fast !== undefined) for (const family of FAST_FAMILIES) pi.setServiceTier(family, v.fast ? "priority" : undefined);
		if (approval !== undefined) h.approval.override(h.settings, approval);
		if (v.compaction !== undefined) h.compaction.override(h.settings, v.compaction);
		return null;
	};

	const nativeGoal = (ctx: Ctx): ModeState["goal"] => ctx.sessionModes?.getState().goal ?? { status: "inactive" };
	/** Whether the native goal is the job's: omp keeps no other link than its objective. */
	const ownsGoal = (goal: ModeState["goal"], objective: string) =>
		goal.status !== "inactive" && goal.objective?.trim() === objective;

	/** The job's state as the dashboard tracks it; null when this session has no goal mode (not the TUI). */
	const autonomySnapshot = (ctx: Ctx) => {
		if (!ctx.sessionModes) return null;
		const goal = nativeGoal(ctx);
		const pending = run?.status === "running" ? approvals.values().next().value : undefined;
		return {
			native: goal.status,
			runId: run?.runId ?? "",
			status: run?.status ?? "idle",
			used: run?.used ?? 0,
			cost: run ? Math.round(runCost(run) * 1e6) / 1e6 : 0,
			summary: run ? clip(run.note && run.text ? `${run.note}\n${run.text}` : run.note || run.text) : "",
			approval: pending ? { id: pending.id, tool: pending.tool, prompt: pending.prompt, remote: pending.remote } : null,
		};
	};

	let mainCtx: Ctx | null = null;
	const setStatus = (r: Run, status: RunStatus, note: string) => {
		if (r.status === "running" && status !== "running") {
			r.carried = runCost(r);
			restoreApproval();
		}
		r.status = status;
		r.note = note;
		last = "";
		if (mainCtx) void report(mainCtx);
	};

	const modeError = (r: ModeResult): string => {
		if (r.code === "disabled") return "목표 모드가 설정에서 꺼져 있습니다 (goal.enabled, extensionHandlers.modeControl)";
		if (r.code === "conflict") return `다른 모드가 켜져 있어 목표를 바꿀 수 없습니다: ${r.message ?? ""}`;
		if (r.code === "busy") return "세션이 바빠 목표 모드를 바꾸지 못했습니다";
		return r.message ?? "목표 모드를 바꾸지 못했습니다";
	};

	/** Resolves true once the session is idle, false when it is still busy after `ms`. */
	const waitIdle = (ctx: Ctx, ms: number): Promise<boolean> => {
		const { promise, resolve } = Promise.withResolvers<boolean>();
		let done = false;
		const finish = (idle: boolean) => {
			if (done) return;
			done = true;
			clearInterval(poll);
			clearTimeout(timeout);
			resolve(idle);
		};
		const poll = setInterval(() => ctx.isIdle?.() !== false && finish(true), 100);
		const timeout = setTimeout(() => finish(ctx.isIdle?.() !== false), ms);
		if (ctx.isIdle?.() !== false) finish(true);
		return promise;
	};

	/**
	 * Pauses or drops the job's goal. A running job's turn is aborted first (omp pauses an interrupted
	 * goal itself); a goal that is no longer the job's is left alone.
	 */
	const settle = async (ctx: Ctx, r: Run, action: "pause" | "drop"): Promise<string | null> => {
		const modes = ctx.sessionModes;
		if (!modes) return "이 세션에서는 목표 모드를 바꿀 수 없습니다";
		const end = Date.now() + AUTONOMY_SETTLE_MS;
		transitioning = true;
		try {
			if (r.status === "running" && ctx.isIdle?.() === false) {
				ctx.abort?.();
				if (!(await waitIdle(ctx, AUTONOMY_SETTLE_MS))) return "진행 중인 작업을 멈추지 못했습니다";
			}
			for (;;) {
				const goal = nativeGoal(ctx);
				if (!ownsGoal(goal, r.objective) || (action === "pause" && goal.status === "paused")) return null;
				const result = await modes.set({ mode: "goal", action });
				if (result.ok) return null;
				if (result.code !== "busy" || Date.now() > end) return modeError(result);
				await Bun.sleep(200);
			}
		} finally {
			transitioning = false;
		}
	};

	/** Ends a running stretch: failed and paused jobs keep their goal paused (to resume), the rest drop it. */
	const stopRun = async (ctx: Ctx, r: Run, status: RunStatus, note: string): Promise<string | null> => {
		const error = await settle(ctx, r, status === "limited" || status === "cancelled" ? "drop" : "pause");
		if (error) return error;
		setStatus(r, status, note);
		return null;
	};

	const newRun = (runId: string, objective: string): Run => ({
		runId,
		objective,
		status: "idle",
		used: 0,
		carried: 0,
		mark: 0,
		unpricedMark: 0,
		deadline: 0,
		costCap: 0,
		tokenBudget: 0,
		activeAt: 0,
		error: "",
		budgetAt: 0,
		completing: false,
		dropPending: false,
		note: "",
		text: "",
	});

	/** Starts a running stretch with the limits that remain of the job. */
	const beginStretch = (r: Run, a: AutonomyControl) => {
		const now = Date.now();
		r.costCap = a.maxCost > 0 ? runCost(r) + a.maxCost : 0;
		r.status = "running";
		r.mark = spend.cost;
		r.unpricedMark = spend.unpriced;
		r.deadline = now + a.seconds * 1000;
		r.tokenBudget = a.tokenBudget;
		r.activeAt = now;
		r.error = "";
		r.budgetAt = 0;
		r.completing = false;
		r.dropPending = false;
		r.note = "";
	};

	/** Why the session cannot run the job now, or null. */
	const preflight = (ctx: Ctx, a: AutonomyControl): string | null => {
		if (!(Number.isInteger(a.tokenBudget) && a.tokenBudget > 0)) return "토큰 한도는 양의 정수여야 합니다";
		if (!(a.seconds > 0)) return "남은 시간이 없습니다";
		if (!(a.maxCost >= 0)) return "비용 한도가 올바르지 않습니다";
		if (ctx.isIdle?.() === false) return "세션이 작업 중입니다. 쉬고 있을 때 다시 시도하세요";
		// These flags let every call through whatever the approval setting says.
		if (process.argv.some(arg => arg === "--auto-approve" || arg === "--yolo")) {
			return "--auto-approve로 실행된 세션이라 명령 승인을 지킬 수 없습니다";
		}
		const price = ctx.model?.cost;
		if (a.maxCost > 0 && !((price?.input ?? 0) > 0 || (price?.output ?? 0) > 0)) {
			return "가격 정보가 없는 모델이라 비용 한도를 지킬 수 없습니다";
		}
		return null;
	};

	/** Starts the goal's first turn: entering or resuming goal mode submits nothing by itself. */
	const kick = (r: Run, text: string) => {
		pi.sendUserMessage(text).catch((err: unknown) =>
			serial(async () => {
				if (run !== r || r.status !== "running" || !mainCtx) return;
				const reason = `작업을 보내지 못했습니다: ${err instanceof Error ? err.message : String(err)}`;
				r.error = clip(reason);
				await stopRun(mainCtx, r, "failed", r.error);
			}),
		);
	};

	const applyAutonomy = (a: AutonomyControl, ctx: Ctx) =>
		serial(async (): Promise<string | null> => {
			if (a.pid !== undefined && a.pid !== process.pid) return "다른 omp 프로세스로 보낸 요청입니다";
			const modes = ctx.sessionModes;
			if (!modes || !ctx.abort || !ctx.isIdle || !ctx.resolveToolApproval) {
				return "이 세션은 자동 작업을 지원하지 않습니다. 세션을 다시 시작하세요";
			}
			const runId = String(a.runId ?? "");
			const objective = String(a.objective ?? "").trim();
			if (!runId || !objective) return "작업 식별자나 목표가 비었습니다";
			const mine = run?.runId === runId ? run : null;
			if (mine && mine.objective !== objective) return "작업의 목표가 이 세션의 기록과 다릅니다";
			const goal = modes.getState().goal;
			switch (a.action) {
				case "start": {
					if (mine?.status === "running" && ownsGoal(goal, objective)) return null; // delivered twice
					if (goal.status !== "inactive") return "이 세션에 이미 목표가 있습니다. 재개하거나 버린 뒤 다시 시도하세요";
					const error = preflight(ctx, a);
					if (error) return error;
					const previous = run;
					const r = newRun(runId, objective);
					const held = enforceApproval();
					if (held) {
						restoreApproval();
						return held;
					}
					beginStretch(r, a);
					run = r;
					transitioning = true;
					const result = await modes
						.set({ mode: "goal", action: "enter", objective, tokenBudget: a.tokenBudget })
						.finally(() => (transitioning = false));
					if (!result.ok) {
						run = previous;
						restoreApproval();
						return modeError(result);
					}
					kick(r, objective);
					return null;
				}
				case "resume": {
					if (mine?.status === "running" && ownsGoal(goal, objective)) return null;
					// After a restart the goal comes back paused: only the same objective takes it up again.
					if (goal.status !== "paused" || goal.objective?.trim() !== objective) return "재개할 일시정지된 목표가 없습니다";
					const error = preflight(ctx, a);
					if (error) return error;
					const previous = run;
					const r = mine ?? newRun(runId, objective);
					const before = { ...r };
					const held = enforceApproval();
					if (held) {
						restoreApproval();
						return held;
					}
					beginStretch(r, a);
					run = r;
					transitioning = true;
					const result = await modes.set({ mode: "goal", action: "resume" }).finally(() => (transitioning = false));
					if (!result.ok) {
						Object.assign(r, before);
						run = previous;
						restoreApproval();
						return modeError(result);
					}
					kick(r, RESUME_PROMPT);
					return null;
				}
				case "pause": {
					if (!mine) return goal.status === "paused" && goal.objective?.trim() === objective ? null : "진행 중인 자동 작업이 아닙니다";
					return mine.status === "running" ? await stopRun(ctx, mine, "paused", "") : null;
				}
				case "cancel": {
					if (mine?.status === "running") return await stopRun(ctx, mine, "cancelled", "취소했습니다");
					// Another job running with the same objective owns that goal.
					if (!mine && run?.status === "running") return null;
					const r = mine ?? newRun(runId, objective);
					if (ownsGoal(goal, objective)) {
						if (ctx.isIdle()) {
							const error = await settle(ctx, r, "drop");
							if (error) return error;
						} else r.dropPending = true; // never abort the user's own turn
					}
					run = r;
					if (r.status !== "completed" && r.status !== "limited" && r.status !== "cancelled") setStatus(r, "cancelled", "취소했습니다");
					return null;
				}
				case "approve":
				case "deny": {
					if (mine?.status !== "running") return "진행 중인 자동 작업이 아닙니다";
					const pending = approvals.get(a.approvalId ?? "");
					if (!pending) return "이미 끝난 승인 요청입니다";
					if (!pending.remote) return "이 요청은 세션 화면에서만 답할 수 있습니다";
					if (!pending.resolve(a.action === "approve" ? "once" : "deny")) return "승인 요청에 답하지 못했습니다 (이미 답했거나 중단됨)";
					approvals.delete(pending.id);
					return null;
				}
			}
			return "알 수 없는 자동 작업 요청입니다";
		});

	/** Enforces the running job's limits and notices a turn that failed or stalled; also when omp-web is away. */
	const checkRun = async (ctx: Ctx) => {
		const r = run;
		if (!r) return;
		const idle = ctx.isIdle?.() !== false;
		if (r.dropPending && idle) {
			r.dropPending = false;
			if (await settle(ctx, r, "drop")) r.dropPending = true;
		}
		if (r.status !== "running") return;
		// Someone loosened approvals meanwhile: tighten again, or stop when that cannot hold.
		const held = enforceApproval();
		if (held) {
			await stopRun(ctx, r, "paused", held);
			return;
		}
		const now = Date.now();
		if (r.costCap > 0 && spend.unpriced > r.unpricedMark) {
			await stopRun(ctx, r, "limited", "가격을 알 수 없는 응답이 있어 비용 한도를 지킬 수 없습니다");
			return;
		}
		if (r.costCap > 0 && runCost(r) >= r.costCap) {
			await stopRun(ctx, r, "limited", "비용 한도에 도달했습니다");
			return;
		}
		if (now >= r.deadline) {
			await stopRun(ctx, r, "limited", "시간 한도에 도달했습니다");
			return;
		}
		if (r.completing) {
			if (idle && now - r.activeAt > 2_000) setStatus(r, "completed", "");
			return;
		}
		if (r.budgetAt || r.used >= r.tokenBudget) {
			r.budgetAt ||= now;
			// The spent budget's wrap-up turn gets to finish, within reason.
			if (idle || now - r.budgetAt > AUTONOMY_WRAPUP_MS) await stopRun(ctx, r, "limited", "토큰 한도에 도달했습니다");
			return;
		}
		if (!idle) return;
		const snap = ctx.getAsyncJobSnapshot?.();
		if (snap?.running?.length || snap?.delivery?.queued) {
			r.activeAt = now;
			return;
		}
		if (!ownsGoal(nativeGoal(ctx), r.objective)) {
			if (now - r.activeAt >= AUTONOMY_ERROR_GRACE_MS) setStatus(r, "failed", "목표가 세션에서 사라졌습니다");
			return;
		}
		if (r.error && now - r.activeAt >= AUTONOMY_ERROR_GRACE_MS) await stopRun(ctx, r, "failed", r.error);
		else if (now - r.activeAt >= AUTONOMY_STALL_MS) await stopRun(ctx, r, "failed", "진행 없이 멈췄습니다");
	};
	let checking = false;
	const autonomyTick = (ctx: Ctx) => {
		if (checking || !run || !ctx.sessionModes) return;
		checking = true;
		void serial(() => checkRun(ctx)).finally(() => (checking = false));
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
		const payload = {
			sessionId,
			pid: process.pid,
			running,
			queued: snap?.delivery?.queued ?? 0,
			thinking: pi.getThinkingLevel() ?? null,
			accounts: activeAccounts(ctx),
			chosen,
			settings: currentSettings(ctx),
			control: CONTROL_VERSION,
			autonomy: autonomySnapshot(ctx),
		};
		const body = JSON.stringify(payload);
		if (body === last && Date.now() - lastSentAt < HEARTBEAT_MS) return;
		const res = await call("/internal/session-activity", { method: "POST", body: JSON.stringify({ ...payload, seq: ++seq }) });
		if (res?.ok) {
			last = body;
			lastSentAt = Date.now();
		}
	};

	const apply = async (c: Control, ctx: Ctx): Promise<{ ok: boolean; error?: string }> => {
		if (c.autonomy) {
			const error = await applyAutonomy(c.autonomy, ctx);
			return error ? { ok: false, error } : { ok: true };
		}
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
			const error = applySettings(c.settings, "control");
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
			// A job step answers with the job's state, so omp-web need not wait for the next report.
			const autonomy = c.autonomy ? { autonomy: autonomySnapshot(ctx) } : {};
			await call(`/internal/session-control/${sessionId}/result`, {
				method: "POST",
				body: JSON.stringify({ id: c.id, ...result, ...autonomy, seq: ++seq }),
			});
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
		// A job belongs to the session it ran in.
		if (run?.status === "running") restoreApproval();
		run = null;
		mainCtx = ctx;
		approvalsChanged = () => {
			last = "";
			void report(ctx);
		};
		timer = setInterval(() => {
			autonomyTick(ctx);
			void report(ctx);
		}, CHECK_MS);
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
			if (settings && Object.keys(settings).length) applySettings(settings, "saved");
			void report(ctx);
			// Controls only after the saved settings: a job's approval hold is never undone by them.
			void controlLoop(ctx, gen);
		})();
	});
	pi.on("agent_start", (_event, ctx) => {
		if (ctx.agent?.kind === "sub") return;
		if (run?.status === "running") {
			run.activeAt = Date.now();
			run.error = "";
		}
		if (Object.keys(chosen).length) pinChosen(ctx);
	});
	// Job accounting: every agent's spend (subagents run their own instance), the main session's
	// newest reply text and error for the job's summary.
	pi.on<{
		message?: {
			role?: string;
			content?: { type?: string; text?: string }[];
			stopReason?: string;
			errorMessage?: string;
			usage?: { input?: number; output?: number; cacheWrite?: number; cost?: { total?: number } };
		};
	}>("message_end", (event, ctx) => {
		const m = event.message;
		if (m?.role !== "assistant") return;
		const u = m.usage;
		const cost = u?.cost?.total ?? 0;
		if (cost > 0) spend.cost += cost;
		else if ((u?.input ?? 0) + (u?.output ?? 0) + (u?.cacheWrite ?? 0) > 0) spend.unpriced++;
		const r = run;
		if (ctx.agent?.kind === "sub" || r?.status !== "running") return;
		const text = (Array.isArray(m.content) ? m.content : [])
			.filter(block => block.type === "text" && typeof block.text === "string")
			.map(block => block.text)
			.join("")
			.trim();
		if (text) r.text = clip(text);
		if (m.stopReason === "error") r.error = clip(m.errorMessage || "응답이 오류로 끝났습니다");
		autonomyTick(ctx); // a cost limit is checked at once
	});
	pi.on<{ goal?: GoalLike | null; state?: { goal?: GoalLike } }>("goal_updated", (event, ctx) => {
		const r = run;
		const goal = event.goal ?? event.state?.goal;
		if (ctx.agent?.kind === "sub" || !r || !goal || goal.objective.trim() !== r.objective) return;
		r.used = goal.tokensUsed;
		if (r.status === "running" && !transitioning) {
			if (goal.status === "complete") r.completing = true;
			else if (goal.status === "budget-limited") r.budgetAt ||= Date.now();
			// The user stopped the turn (an interrupted goal pauses) or used /goal in the session.
			else if (goal.status === "paused") setStatus(r, "paused", "세션에서 멈췄습니다");
			else if (goal.status === "dropped") setStatus(r, "cancelled", "세션에서 목표를 버렸습니다");
		}
		last = "";
		void report(ctx);
	});
	// Approvals of every agent in this process: a running job shows the oldest, and the dashboard may
	// answer it once (never automatically) when omp lets an extension answer it.
	pi.on<{
		approvalId: string;
		toolName?: string;
		prompt?: { full?: string; compact?: string; shellCommand?: string };
		answerable?: boolean;
		signal?: AbortSignal;
	}>("tool_approval_requested", (event, ctx) => {
		const id = event.approvalId;
		const p = event.prompt;
		const full = p?.full || p?.compact || "";
		// The dialog's text may shorten a command; `shellCommand` is all of it.
		const command = p?.shellCommand && !full.includes(p.shellCommand) ? `$ ${p.shellCommand}\n\n` : "";
		approvals.set(id, {
			id,
			tool: String(event.toolName ?? ""),
			prompt: command + full,
			remote: event.answerable === true && !!ctx.resolveToolApproval,
			resolve: answer => ctx.resolveToolApproval?.(id, answer) ?? false,
		});
		event.signal?.addEventListener("abort", () => approvals.delete(id) && approvalsChanged?.(), { once: true });
		approvalsChanged?.();
	});
	pi.on<{ approvalId: string }>("tool_approval_resolved", event => {
		if (approvals.delete(event.approvalId)) approvalsChanged?.();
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
		if (ctx.agent?.kind === "sub") return;
		releaseScreen();
		const r = run;
		if (r?.status !== "running") return;
		r.activeAt = Date.now();
		// A goal that completed ends with its turn (its final report is the summary).
		if (r.completing) void serial(async () => run === r && r.status === "running" && setStatus(r, "completed", ""));
		else autonomyTick(ctx);
	});
	pi.on("session_shutdown", (_event, ctx) => {
		generation++;
		clearInterval(timer ?? undefined);
		timer = null;
		releaseScreen();
		if (ctx.agent?.kind === "sub") return;
		approvalsChanged = null;
		mainCtx = null;
	});
}
