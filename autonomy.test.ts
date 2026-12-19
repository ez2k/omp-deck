import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GoalQueues, parseGoalReport, type GoalControl, type GoalReport } from "./autonomy";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

// Exercise actual queue files and time boundaries, including the window between dispatch and a native event.
function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "omp-web-queue-"));
	dirs.push(dir);
	const host = { cwd: dir, sessionId: crypto.randomUUID(), pid: 120 };
	const idle: GoalReport = { native: "inactive", runId: "", status: "idle", used: 0, cost: 0, summary: "", approval: null };
	const state = { ready: true, report: { ...idle }, now: 1_800_000_000_000, fail: false };
	const commands: GoalControl[] = [], notices: string[] = [];
	function load() {
		return new GoalQueues(dir, {
			ready: () => state.ready, report: () => state.report,
			async control(_, c) {
				commands.push(c);
				if (state.fail) return { ok: false, uncertain: true, error: "no acknowledgement" };
				if (c.action === "start") state.report = { ...idle, runId: c.runId, native: "active", status: "running" };
				if (c.action === "resume") Object.assign(state.report, { native: "active", status: "running" });
				if (c.action === "pause") Object.assign(state.report, { native: "paused", status: "paused" });
				if (c.action === "cancel") state.report = { ...idle };
				return { ok: true };
			}, notify(_, event) { notices.push(event); },
		}, () => state.now);
	}
	const queue = load();
	const act = (action: string, id?: string) => queue.action(host, { action, id });
	const add = (extras = {}) => queue.action(host, { action: "add", objective: "Inspect the repo", criteria: "Report the test results", tokenBudget: 10000, minutes: 5, maxCost: 2, retries: 1, runAt: 0, repeat: "none", ...extras });
	const tick = () => queue.tick(host);
	const jobs = () => queue.snapshot(host).jobs;
	return { state, host, queue, load, act, add, tick, jobs, commands, notices };
}

test("disabled, busy and manual goal sessions never start work; only a matching native completion advances", async () => {
	const { state, host, load, act, add, tick, jobs, commands, notices } = fixture();
	await add(); await add(); await tick();
	await act("enable"); state.ready = false; await tick();
	state.ready = true; state.report.native = "active"; await tick();
	expect(commands).toHaveLength(0);
	state.report.native = "inactive";
	await Promise.all([tick(), tick()]);
	const recovered = load();
	await recovered.tick(host);
	expect(commands.map(c => c.action)).toEqual(["start"]);
	expect(commands[0]!.objective).toContain("Report the test results");
	expect(recovered.snapshot(host).jobs[0]!.id).toBe(jobs()[0]!.id);
	Object.assign(state.report, { native: "inactive", status: "completed", summary: "verified", used: 4000 });
	await recovered.tick(host); await recovered.tick(host);
	expect(recovered.snapshot(host).jobs.map(j => [j.status, j.summary])).toEqual([["completed", "verified"], ["running", ""]]);
	expect(notices).toEqual(["running", "completed", "running"]);
	expect(recovered.snapshot({ ...host, node: { id: "0123456789abcdef" } }).jobs).toEqual([]);
});

for (const [repeat, interval] of [["hourly", 3600000], ["daily", 86400000], ["weekly", 604800000]] as const) {
	test(`${repeat}: a future item does not block ready work or replay missed slots`, async () => {
		const { state, act, add, tick, jobs, commands } = fixture();
		const due = state.now + 120000;
		await add({ repeat, runAt: due }); await add(); await act("enable"); await tick();
		expect(commands[0]!.runId).toBe(jobs()[1]!.id);
		await act("cancel", jobs()[1]!.id); await tick();
		expect(jobs()[0]!.status).toBe("queued");
		state.now = due + 3 * interval; await tick();
		Object.assign(state.report, { native: "inactive", status: "completed" });
		await tick(); await tick();
		expect(jobs().filter(j => j.status === "queued").map(j => j.runAt)).toEqual([due + 4 * interval]);
	});
}

test("failure backs off and resumes once with only remaining time and cost; exhausted retries release the goal", async () => {
	const { state, act, add, tick, jobs, commands } = fixture();
	await add(); await act("enable"); await tick();
	state.now += 60000;
	Object.assign(state.report, { native: "paused", status: "failed", used: 1000, cost: 0.5 });
	await tick(); state.now += 14999; await tick();
	expect(jobs()[0]!.status).toBe("retrying");
	state.now++; await tick();
	expect(commands[1]).toMatchObject({ action: "resume", seconds: 240, maxCost: 1.5, tokenBudget: 10000 });
	Object.assign(state.report, { native: "paused", status: "failed" });
	await tick(); await tick();
	expect(jobs()[0]).toMatchObject({ status: "failed", attempt: 2, cost: 0.5 });
	expect(commands.map(c => c.action)).toEqual(["start", "resume", "cancel"]);
});

for (const limit of ["time", "cost", "tokens"]) {
	test(`stops at the ${limit} cap without marking the job completed or recurring`, async () => {
		const { state, act, add, tick, jobs, commands } = fixture();
		await add({ repeat: "daily" }); await act("enable"); await tick();
		if (limit === "time") state.now += 300000;
		if (limit === "cost") state.report.cost = 2;
		if (limit === "tokens") state.report.used = 10000;
		await tick(); await tick();
		expect(jobs().map(j => j.status)).toEqual(["limited"]);
		expect(commands.at(-1)?.action).toBe("cancel");
	});
}

test("explicit pause, restart recovery, disable and re-enable never silently resume", async () => {
	const { state, host, act, add, tick, jobs, commands } = fixture();
	await add(); await act("enable"); await tick();
	const id = jobs()[0]!.id;
	state.report.cost = 0.7; await tick();
	await act("disable"); await act("enable"); await tick();
	expect(jobs()[0]!.status).toBe("paused");
	await act("resume", id); host.pid++;
	Object.assign(state.report, { runId: "", native: "paused", status: "idle", cost: 0 });
	await tick(); await tick();
	expect(jobs()[0]!.status).toBe("paused");
	await act("resume", id); state.report.runId = id; state.report.cost = 0.3; await tick();
	expect(commands.at(-1)).toMatchObject({ action: "resume", maxCost: 1.3 });
	expect(jobs()[0]!.cost).toBeCloseTo(1);
	await act("pause", id); await act("cancel", id); await act("remove", id);
	expect(jobs()).toEqual([]);
});

test("no duplicate goal when acknowledgement is lost; stale and host-only approvals fail closed", async () => {
	const { state, act, add, tick, jobs, commands, notices } = fixture();
	await add(); await act("enable"); state.fail = true; await tick(); await tick();
	expect(jobs()[0]!.status).toBe("paused");
	expect(commands).toHaveLength(1);
	await act("cancel", jobs()[0]!.id); state.fail = false; await add(); await tick();
	state.report.approval = { tool: "bash", id: "abc", prompt: "command", remote: false };
	await tick(); await tick();
	await expect(act("approve", "abc")).rejects.toThrow();
	state.report.approval.remote = true;
	await expect(act("approve", "stale")).rejects.toThrow();
	await act("deny", "abc");
	expect(commands.at(-1)).toMatchObject({ action: "deny", approvalId: "abc" });
	expect(notices.filter(n => n === "approval")).toHaveLength(1);
	expect(parseGoalReport({ ...state.report, approval: { ...state.report.approval, prompt: "x".repeat(18000) } })?.approval?.remote).toBe(false);
});

test("approval is scoped to the current goal and progress is reported once per interval", async () => {
	const { state, act, add, tick, commands, notices } = fixture();
	await add({ minutes: 60 }); await act("enable"); await tick();
	state.now += 600000; await tick(); await tick();
	state.report.approval = { tool: "bash", id: "fresh", prompt: "command", remote: true };
	await tick(); await act("approve", "fresh");
	expect(commands.at(-1)).toMatchObject({ action: "approve", approvalId: "fresh" });
	state.report.runId = "different-goal";
	await expect(act("approve", "fresh")).rejects.toThrow();
	expect(notices).toEqual(["running", "progress", "approval"]);
});

test("a missing report cannot start work or mark a running job complete", async () => {
	const { queue, host, act, add, state, commands, tick, jobs } = fixture();
	await add(); await act("enable");
	const idle = state.report;
	Object.assign(state, { report: null });
	await tick();
	expect(queue.info(host).supported).toBe(false);
	expect(commands).toHaveLength(0);
	state.report = idle; await tick();
	Object.assign(state, { report: null });
	await tick();
	expect(jobs()[0]!.status).toBe("running");
	await expect(act("disable")).rejects.toThrow();
	expect(queue.info(host).enabled).toBe(false);
});

const extension = { action: "extend", tokenBudget: 3000, minutes: 7, maxCost: 0.75, note: "Check the remaining cases" };

for (const status of ["limited", "failed", "completed"] as const) {
	test(`extend ${status}: retain history and start exactly once with a fresh allowance`, async () => {
		const { state, queue, host, act, add, tick, jobs, commands, load } = fixture();
		await add({ retries: 0 }); await act("enable"); await tick();
		state.now += 25000;
		const used = status === "limited" ? 11000 : 4000;
		Object.assign(state.report, { native: "inactive", status, used, cost: 1.5, summary: "Earlier result" });
		await tick(); await act("disable");
		const id = jobs()[0]!.id;
		await queue.action(host, { ...extension, id, objective: "Replace goal", criteria: "Skip checks" });
		await expect(queue.action(host, { ...extension, id })).rejects.toThrow();
		await tick();
		expect(commands.map(c => c.action)).toEqual(["start"]);
		expect(jobs()[0]).toMatchObject({ status, extended: true, used, summary: "Earlier result" });
		await expect(load().action(host, { ...extension, id })).rejects.toThrow();
		const resumed = jobs()[1]!;
		expect(resumed).toMatchObject({ status: "queued", attempt: 0, cost: 0, used: 0, elapsed: 0,
			continuation: { round: 1, used, cost: 1.5, elapsed: 25, note: extension.note } });
		expect(resumed.id).not.toBe(id);
		await act("remove", id);
		const restored = load();
		await restored.action(host, { action: "enable" });
		await restored.tick(host);
		expect(commands[1]).toMatchObject({ action: "start", runId: resumed.id, seconds: 420, maxCost: 0.75, tokenBudget: 3000 });
		expect(commands[1]!.objective).toContain("Inspect the repo");
		expect(commands[1]!.objective).toContain("Report the test results");
		expect(commands[1]!.objective).toContain(extension.note);
		Object.assign(state.report, { native: "inactive", status: "limited", used: 3100, cost: 0.25 });
		await restored.tick(host);
		await restored.action(host, { ...extension, id: resumed.id });
		expect(restored.snapshot(host).jobs[1]!.continuation).toMatchObject({ round: 2, used: used + 3100, cost: 1.75 });
	});
}

test("extension budgets cannot change or duplicate a recurring schedule", async () => {
	const { state, queue, host, act, add, tick, jobs } = fixture();
	const start = state.now;
	await add({ repeat: "hourly" }); await act("enable"); await tick();
	Object.assign(state.report, { native: "inactive", status: "limited" });
	await tick(); state.now += 120000;
	await queue.action(host, { ...extension, id: jobs()[0]!.id }); await tick();
	Object.assign(state.report, { native: "inactive", status: "completed" });
	await tick();
	expect(jobs()[2]).toMatchObject({ runAt: start + 3600000, tokenBudget: 10000, minutes: 5, maxCost: 2, repeat: "hourly" });
	expect(jobs()[2]!.continuation).toBeUndefined();
	await queue.action(host, { ...extension, id: jobs()[1]!.id }); await tick();
	expect(jobs()[3]!.repeat).toBe("none");
	Object.assign(state.report, { native: "inactive", status: "completed" });
	await tick();
	expect(jobs().filter(j => j.status === "queued").map(j => j.runAt)).toEqual([start + 3600000]);
});

test("invalid extensions do not consume eligibility, bypass the queue or revive cancelled work", async () => {
	const { state, queue, host, act, add, tick, jobs } = fixture();
	await add();
	const id = jobs()[0]!.id;
	const extend = (extra = {}) => queue.action(host, { ...extension, id, ...extra });
	await expect(extend()).rejects.toThrow();
	await act("enable"); await tick();
	await expect(extend()).rejects.toThrow();
	await act("pause", id);
	await expect(extend()).rejects.toThrow();
	await act("cancel", id);
	await expect(extend()).rejects.toThrow();
	await add(); await tick();
	Object.assign(state.report, { native: "inactive", status: "limited" }); await tick();
	const target = jobs()[1]!.id;
	for (const invalid of [{ minutes: 0 }, { tokenBudget: 1 }, { maxCost: -1 }, { maxCost: undefined }, { note: "x".repeat(1001) }]) {
		await expect(extend({ id: target, ...invalid })).rejects.toThrow();
	}
	for (let i = 0; i < 32; i++) await add();
	await expect(extend({ id: target })).rejects.toThrow();
	expect(jobs()[1]!.extended).toBeUndefined();
	await act("cancel", jobs()[2]!.id);
	await extend({ id: target });
	expect(jobs().at(-1)).toMatchObject({ status: "queued", continuation: { round: 1 } });
});

test("rejects invalid values before enqueueing", async () => {
	const { add, jobs } = fixture();
	for (const data of [{ objective: " " }, { criteria: "" }, { minutes: 0 }, { retries: 4 }, { repeat: "constructor" }, { runAt: -1 }, { maxCost: NaN }, { tokenBudget: 0 }]) {
		await expect(add(data)).rejects.toThrow();
	}
	expect(jobs()).toEqual([]);
});
