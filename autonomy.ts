import { readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

const intervals = { none: 0, hourly: 3_600_000, daily: 86_400_000, weekly: 604_800_000 };
type Repeat = keyof typeof intervals;
type Status = "queued" | "running" | "paused" | "retrying" | "completed" | "failed" | "limited" | "cancelled";
type Approval = { id: string; tool: string; prompt: string; remote: boolean };

export interface GoalReport {
	native: "active" | "paused" | "inactive";
	runId: string;
	status: Exclude<Status, "queued" | "retrying"> | "idle";
	used: number;
	cost: number;
	summary: string;
	approval: Approval | null;
}

export interface GoalControl {
	action: "start" | "resume" | "pause" | "cancel" | "approve" | "deny";
	pid: number;
	runId: string;
	objective: string;
	tokenBudget: number;
	seconds: number;
	maxCost: number;
	approvalId?: string;
}

export interface GoalHost {
	sessionId: string;
	pid: number;
	node?: { id: string };
	cwd: string;
}

interface Job {
	id: string;
	objective: string;
	criteria: string;
	tokenBudget: number;
	minutes: number;
	maxCost: number;
	retries: number;
	runAt: number;
	repeat: Repeat;
	status: Status;
	used: number;
	cost: number;
	elapsed: number;
	attempt: number;
	summary: string;
	// Each extension owns a fresh native goal and allowance. History can be removed independently.
	extended?: boolean;
	continuation?: {
		round: number;
		note: string;
		used: number;
		cost: number;
		elapsed: number;
		schedule?: Pick<Job, "runAt" | "tokenBudget" | "minutes" | "maxCost">;
	};
	// The native goal persists its token counter. USD estimates are process-local.
	pid: number;
	started: number;
	retryAt: number;
	priorCost: number;
	lastProgress: number;
	approvalId: string;
}

interface Queue { enabled: boolean; jobs: Job[]; cwd: string }
type Reply = { ok: boolean; error?: string; uncertain?: boolean };
type Event = Exclude<Status, "queued"> | "approval" | "progress";
interface Bridge<H extends GoalHost> {
	report(h: H): GoalReport | null;
	ready(h: H): boolean;
	control(h: H, command: GoalControl): Promise<Reply>;
	notify(h: H, event: Event, detail: string): void;
}

export class GoalError extends Error {
	constructor(message: string, readonly english: string, readonly status = 409) { super(message); }
}

function text(v: unknown, max: number) {
	return typeof v === "string" ? v.slice(0, max) : "";
}

export function parseGoalReport(raw: unknown): GoalReport | null {
	if (!raw || typeof raw !== "object") return null;
	const r = raw as GoalReport;
	if (!["active", "paused", "inactive"].includes(r.native) ||
		!["idle", "running", "paused", "completed", "failed", "limited", "cancelled"].includes(r.status) ||
		!Number.isSafeInteger(r.used) || r.used < 0 || !Number.isFinite(r.cost) || r.cost < 0) return null;
	const a = r.approval;
	const prompt = text(a?.prompt, 16_384);
	return { native: r.native, runId: text(r.runId, 64), status: r.status, used: r.used, cost: r.cost,
		summary: text(r.summary, 2000), approval: a && text(a.id, 200) && prompt ? {
			id: text(a.id, 200), tool: text(a.tool, 100), prompt, remote: a.remote === true && a.prompt === prompt && a.id.length <= 200,
		} : null };
}

function newJob(b: Record<string, unknown>): Job {
	const { tokenBudget = 100000, minutes = 60, maxCost = 0, retries = 1, runAt = 0, repeat = "none" } = b;
	const objective = typeof b.objective === "string" ? b.objective.trim() : "";
	const criteria = typeof b.criteria === "string" ? b.criteria.trim() : "";
	const int = (v: unknown, min: number, max: number): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;
	if (!objective || !criteria || objective.length > 3000 || criteria.length > 1500 ||
		!int(tokenBudget, 1000, 10_000_000) || !int(minutes, 1, 1440) || !int(retries, 0, 3) ||
		typeof maxCost !== "number" || !Number.isFinite(maxCost) || maxCost < 0 || maxCost > 10000 ||
		!int(runAt, 0, 8_640_000_000_000_000) || typeof repeat !== "string" || !Object.hasOwn(intervals, repeat)) {
		throw new GoalError("목표·완료 조건·한도·예약 시간을 확인하세요.", "Check the objective, criteria, limits and schedule.", 400);
	}
	return { id: crypto.randomUUID(), objective, criteria, tokenBudget, minutes, maxCost, retries, runAt, repeat: repeat as Repeat,
		status: "queued", used: 0, cost: 0, elapsed: 0, attempt: 0, summary: "", pid: 0, started: 0, retryAt: 0, priorCost: 0, lastProgress: 0, approvalId: "" };
}

function extendJob(previous: Job, body: Record<string, unknown>): Job {
	if (previous.extended || !["limited", "failed", "completed"].includes(previous.status)) {
		throw new GoalError("이미 연장했거나 연장할 수 없는 목표입니다.", "This goal was already extended or is not eligible.");
	}
	const { note = "", tokenBudget, minutes, maxCost } = body;
	if (typeof note !== "string" || note.length > 1000 || tokenBudget === undefined || minutes === undefined || maxCost === undefined) {
		throw new GoalError("추가 예산과 지시를 확인하세요.", "Check the additional budget and instructions.", 400);
	}
	// A completed occurrence already scheduled its successor. Never fork its series.
	const repeat = previous.status === "completed" ? "none" : previous.repeat;
	const job = newJob({ objective: previous.objective, criteria: previous.criteria, retries: previous.retries,
		tokenBudget, minutes, maxCost, repeat });
	const prior = previous.continuation;
	job.continuation = {
		round: (prior?.round ?? 0) + 1, note: note.trim(),
		used: (prior?.used ?? 0) + previous.used,
		cost: (prior?.cost ?? 0) + previous.cost,
		elapsed: (prior?.elapsed ?? 0) + previous.elapsed,
	};
	if (repeat !== "none") {
		job.continuation.schedule = prior?.schedule ?? {
			runAt: previous.runAt, tokenBudget: previous.tokenBudget, minutes: previous.minutes, maxCost: previous.maxCost,
		};
	}
	return job;
}

function current(j: Job) { return j.status === "running" || j.status === "paused" || j.status === "retrying"; }
function pending(j: Job) { return j.status === "queued" || current(j); }
function elapsed(j: Job, now: number) { return j.elapsed + (j.started ? Math.max(0, (now - j.started) / 1000) : 0); }
function limited(j: Job, now: number) { return j.used >= j.tokenBudget || elapsed(j, now) >= j.minutes * 60 || (j.maxCost > 0 && j.cost >= j.maxCost); }
function key(h: GoalHost) { return `${h.node?.id ?? "local"}-${h.sessionId}`; }
function validHost(h: GoalHost) { return /^(?:local|[a-f0-9]{16})-[a-f0-9-]{36}$/.test(key(h)); }

/** The server owns scheduling. The extension runs exactly one named native goal and enforces its limits even offline. */
export class GoalQueues<H extends GoalHost = GoalHost> {
	private queues = new Map<string, Queue>();
	private locks = new Set<string>();
	constructor(private dir: string, private bridge: Bridge<H>, private now = Date.now) {}

	private file(h: GoalHost) {
		const id = key(h);
		if (!validHost(h)) throw new GoalError("잘못된 세션입니다.", "Invalid session.", 400);
		return path.join(this.dir, `goals-${id}.json`);
	}

	private queue(h: GoalHost): Queue {
		const k = key(h);
		let q = this.queues.get(k);
		if (!q) {
			try { q = JSON.parse(readFileSync(this.file(h), "utf8")) as Queue; }
			catch (err) {
				if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
				q = { enabled: false, jobs: [], cwd: h.cwd };
			}
			this.queues.set(k, q);
		}
		return q;
	}

	private save(h: GoalHost, q: Queue) {
		const file = this.file(h);
		try {
			writeFileSync(`${file}.tmp`, JSON.stringify(q), { mode: 0o600 });
			renameSync(`${file}.tmp`, file);
		} catch (err) {
			this.queues.delete(key(h));
			throw err;
		}
	}

	busy(h: GoalHost) { return validHost(h) && (this.locks.has(key(h)) || this.queue(h).jobs.some(j => j.status === "running")); }

	info(h: H) {
		if (!validHost(h)) return { supported: false, enabled: false, count: 0, status: null, approval: false };
		const q = this.queue(h), report = this.bridge.report(h);
		const active = q.jobs.find(current);
		return { supported: !!report && q.cwd === h.cwd, enabled: q.enabled, count: q.jobs.filter(pending).length,
			status: active?.status ?? q.jobs.find(pending)?.status ?? q.jobs.at(-1)?.status ?? null,
			approval: !!(active && report?.runId === active.id && report.approval) };
	}

	snapshot(h: H) {
		const q = this.queue(h), report = this.bridge.report(h), info = this.info(h);
		const now = this.now();
		return { ...info, native: report?.native ?? "inactive", approval: info.approval ? report?.approval : null,
			jobs: q.jobs.map(j => {
				const { pid, started, retryAt, priorCost, lastProgress, approvalId, ...job } = j;
				job.elapsed = Math.floor(elapsed(j, now));
				return job;
			}) };
	}

	private async command(h: H, j: Job, action: GoalControl["action"], approvalId?: string) {
		const continuation = j.continuation
			? `\n\n목표 연장 ${j.continuation.round}회차: 이전 대화와 현재 작업 상태를 확인하고, 이미 끝낸 작업은 반복하지 말고 미달성한 조건부터 이어서 진행하세요.${j.continuation.note ? `\n추가 지시: ${j.continuation.note}` : ""}`
			: "";
		return this.bridge.control(h, { action, pid: h.pid, runId: j.id, approvalId,
			objective: `${j.objective}\n\n완료 조건 / Acceptance criteria:\n${j.criteria}${continuation}\n\n모든 조건을 검증한 뒤에만 완료하고 근거를 보고하세요. 배포·결제·삭제 등 되돌리기 어려운 작업은 사전 승인을 받으세요.`,
			tokenBudget: j.tokenBudget, seconds: Math.ceil(j.minutes * 60 - elapsed(j, this.now())),
			maxCost: j.maxCost > 0 ? Math.max(0, j.maxCost - j.cost) : 0 });
	}

	private usage(j: Job, report: GoalReport | null) {
		if (!report || report.runId !== j.id) return;
		j.used = Math.max(j.used, report.used);
		j.cost = Math.max(j.cost, j.priorCost + report.cost);
		if (report.summary) j.summary = report.summary;
	}

	private stop(h: H, q: Queue, j: Job, status: Exclude<Status, "queued" | "running">, reason?: string) {
		const now = this.now();
		j.elapsed = elapsed(j, now);
		j.started = 0;
		j.status = status;
		j.approvalId = "";
		if (reason) j.summary = reason;
		// Skip missed intervals, never replay a backlog or create overlapping copies.
		if (status === "completed" && j.repeat !== "none") {
			const step = intervals[j.repeat];
			const schedule = j.continuation?.schedule ?? j;
			const next = schedule.runAt + Math.max(1, Math.floor((now - schedule.runAt) / step) + 1) * step;
			q.jobs.push(newJob({ ...schedule, objective: j.objective, criteria: j.criteria, retries: j.retries, repeat: j.repeat, runAt: next }));
		}
		let kept = 0;
		for (let i = q.jobs.length - 1; i >= 0; i--) if (!pending(q.jobs[i]!) && ++kept > 30) q.jobs.splice(i, 1);
		this.save(h, q);
		this.bridge.notify(h, status, j.summary || `${j.used} / ${j.tokenBudget} tokens · $${j.cost.toFixed(2)}`);
	}

	private async launch(h: H, q: Queue, j: Job) {
		const now = this.now();
		if (limited(j, now)) return this.stop(h, q, j, "limited");
		const first = j.status === "queued";
		if (first && !j.runAt) j.runAt = now;
		if (first || j.status === "retrying") j.attempt++;
		if (j.pid !== h.pid) j.priorCost = j.cost;
		j.pid = h.pid;
		j.started = j.lastProgress = now;
		j.status = "running";
		j.summary = "";
		// Commit the intent BEFORE delivery. An uncertain acknowledgement must never start a duplicate goal.
		this.save(h, q);
		const result = await this.command(h, j, first ? "start" : "resume");
		if (!result.ok) {
			this.stop(h, q, j, result.uncertain || !first ? "paused" : "failed", result.error);
			return;
		}
		this.bridge.notify(h, "running", `#${j.attempt} · ${j.tokenBudget} tokens · ${j.minutes} min`);
	}

	/** Called with the existing host poll; never infer completion from an idle, missing or restarted process. */
	async tick(h: H) {
		const k = key(h);
		if (!validHost(h) || this.locks.has(k)) return;
		const q = this.queue(h);
		if (!q.jobs.length || q.cwd !== h.cwd) return;
		const report = this.bridge.report(h);
		if (!report) return;
		this.locks.add(k);
		try {
			const j = q.jobs.find(current), now = this.now();
			if (!j) {
				if (!q.enabled || report.native !== "inactive" || !this.bridge.ready(h)) return;
				const due = q.jobs.find(v => v.status === "queued" && v.runAt <= now);
				if (due) await this.launch(h, q, due);
				return;
			}
			if (j.status === "retrying") {
				if (j.pid !== h.pid || report.runId !== j.id) return this.stop(h, q, j, "paused");
				if (q.enabled && j.retryAt <= now && this.bridge.ready(h)) await this.launch(h, q, j);
				return;
			}
			if (j.pid !== h.pid || report.runId !== j.id) {
				if (j.status === "running") this.stop(h, q, j, "paused", "세션이 바뀌었습니다. 목표를 확인한 뒤 재개하세요. / Session changed. Review before resuming.");
				return;
			}
			if (j.status === "paused" && ["idle", "paused", "failed"].includes(report.status)) return;
			const previousUsed = j.used, previousCost = j.cost;
			this.usage(j, report);
			if (report.status === "completed" || report.status === "limited" || report.status === "cancelled") {
				return this.stop(h, q, j, report.status);
			}
			if (report.status === "paused" || report.status === "idle") return this.stop(h, q, j, "paused");
			if (q.enabled && report.status === "failed" && j.attempt <= j.retries && !limited(j, now) && report.native === "paused") {
				j.retryAt = now + 15_000 * 2 ** (j.attempt - 1);
				return this.stop(h, q, j, "retrying");
			}
			if (report.status === "failed" || limited(j, now) || !q.enabled || j.status === "paused") {
				const status = limited(j, now) ? "limited" : report.status === "failed" ? "failed" : "paused";
				if (report.native !== "inactive") {
					const r = await this.command(h, j, status === "paused" ? "pause" : "cancel");
					if (!r.ok) return this.stop(h, q, j, "paused", r.error);
				}
				return this.stop(h, q, j, status);
			}
			const approval = report.approval?.id ?? "";
			if (approval !== j.approvalId) {
				j.approvalId = approval;
				if (approval) this.bridge.notify(h, "approval", report.approval!.tool);
			} else if (now - j.lastProgress >= 600_000) {
				j.lastProgress = now;
				this.bridge.notify(h, "progress", `${j.used} / ${j.tokenBudget} tokens · $${j.cost.toFixed(2)} · ${Math.floor(elapsed(j, now) / 60)} min`);
			} else if (previousUsed === j.used && previousCost === j.cost) return;
			this.save(h, q);
		} finally { this.locks.delete(k); }
	}

	async action(h: H, body: Record<string, unknown>) {
		const k = key(h), q = this.queue(h);
		if (this.locks.has(k)) throw new GoalError("목표 제어 중입니다. 잠시 후 다시 시도하세요.", "Goal command in progress. Try again shortly.");
		if (q.cwd !== h.cwd) throw new GoalError("세션 작업 폴더가 변경되었습니다.", "The session directory changed.");
		const { action, id } = body;
		const active = q.jobs.find(current), report = this.bridge.report(h);
		const invalid = new GoalError("작업 상태가 바뀌었거나 잘못된 요청입니다.", "Invalid action or job state changed.");
		const requireControl = async (job: Job, op: GoalControl["action"], approvalId?: string) => {
			if (!report) throw new GoalError("세션 연결과 확장 버전을 확인하세요.", "Check the session connection and extension version.");
			const r = await this.command(h, job, op, approvalId);
			if (!r.ok) throw new GoalError(r.error ?? "목표 제어 실패", r.error ?? "Goal command failed.", 502);
			this.usage(job, this.bridge.report(h));
		};
		this.locks.add(k);
		try {
			if (action === "add" || action === "extend") {
				if (q.jobs.filter(pending).length >= 32) throw new GoalError("대기열이 가득 찼습니다.", "Queue full (32 goals).");
				if (action === "extend") {
					const previous = q.jobs.find(j => j.id === id);
					if (!previous) throw invalid;
					q.jobs.push(extendJob(previous, body));
					previous.extended = true;
				} else q.jobs.push(newJob(body));
			} else if (action === "enable") {
				if (!report) throw new GoalError("세션을 다시 시작해 자율 모드를 사용하세요.", "Restart the session to load goal controls.");
				q.enabled = true;
			} else if (action === "disable" || action === "pause") {
				if (action === "pause" && (!active || active.id !== id)) throw invalid;
				if (action === "disable") {
					q.enabled = false;
					this.save(h, q);
				}
				if (active && active.status !== "paused") {
					if (active.status === "running") await requireControl(active, "pause");
					return this.stop(h, q, active, "paused");
				}
				return;
			} else if (action === "approve" || action === "deny") {
				if (!active || active.status !== "running" || !report?.approval?.remote || report.runId !== active.id || report.approval.id !== id) throw invalid;
				await requireControl(active, action, report.approval.id);
				return;
			} else {
				const job = q.jobs.find(j => j.id === id);
				if (!job) throw invalid;
				if (action === "resume" && job.status === "paused") {
					if (!q.enabled || !report || !this.bridge.ready(h)) throw new GoalError("자율 모드를 켜고 세션이 쉴 때 재개하세요.", "Enable autonomy and wait for the session to be idle before resuming.");
					return await this.launch(h, q, job);
				}
				if (action === "cancel" && pending(job)) {
					if (current(job) && (!report || report.runId === job.id || report.native !== "inactive")) await requireControl(job, "cancel");
					return this.stop(h, q, job, "cancelled");
				}
				if (action !== "remove" || pending(job)) throw invalid;
				q.jobs.splice(q.jobs.indexOf(job), 1);
			}
			this.save(h, q);
		} finally { this.locks.delete(k); }
	}
}
