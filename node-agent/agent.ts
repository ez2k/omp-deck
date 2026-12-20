#!/usr/bin/env bun
/**
 * omp-web node agent: runs on another computer (a Mac), reports its omp collab sessions to the
 * omp-web dashboard and carries out the dashboard's commands (start/stop a session, make a join link,
 * ask for macOS screen permissions). It only ever talks to the dashboard over HTTPS; the sessions
 * themselves join the dashboard's relay through the collab overlay written by install.sh.
 *
 * Sessions it starts also load the dashboard's omp extensions (model/thinking/account changes,
 * background work, plan review in the browser): a loopback stand-in for omp-web's `/internal/*`
 * forwards their calls to the dashboard. They use the dashboard's logins through its auth-broker.
 *
 * Env: OMP_WEB_URL (https://dashboard), OMP_WEB_NODE_TOKEN. Installed by `<dashboard>/node/install.sh`.
 */
import crypto from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { Subprocess } from "bun";

const AGENT_VERSION = "3";
const SERVER = (process.env.OMP_WEB_URL ?? "").replace(/\/+$/, "");
const TOKEN = process.env.OMP_WEB_NODE_TOKEN ?? "";
if (!SERVER || !TOKEN) {
	console.error("OMP_WEB_URL와 OMP_WEB_NODE_TOKEN이 필요합니다");
	process.exit(2);
}
const HOME = os.homedir();
const STATE_DIR = path.join(HOME, ".omp-web-node");
const OVERLAY = path.join(STATE_DIR, "overlay.yml");
/** The dashboard's extensions as the sessions load them: `omp-extension/*.ts` next to the `data/` they read. */
const DASH_DIR = path.join(STATE_DIR, "dashboard");
/** Lists those extensions; passed as a second `--config` once they are installed. */
const DASH_OVERLAY = path.join(STATE_DIR, "dashboard.yml");
/** The omp this agent installed (`bun install -g`, pinned to the dashboard's version) wins over a PATH lookup. */
const OMP_PATH_FILE = path.join(STATE_DIR, "omp-path");
/** Bun global dir (BUN_INSTALL) the agent installs its pinned omp into. */
const OMP_PREFIX = path.join(STATE_DIR, "bun");
let OMP = process.env.OMP_BIN || (await fs.readFile(OMP_PATH_FILE, "utf8").then(s => s.trim(), () => "")) ||
	Bun.which("omp") || path.join(HOME, ".bun", "bin", "omp");
const TMUX = Bun.which("tmux") ?? "tmux";
/** Same prefix the dashboard uses, so its "starting…" card finds the session by tmux name. */
const TMUX_PREFIX = "omp-web-";
const SYNC_MS = 2_000;
const IS_MAC = process.platform === "darwin";

const log = (...args: unknown[]) => console.log(new Date().toISOString(), ...args);
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

async function run(cmd: string[], timeoutMs = 20_000, env?: Record<string, string>, cwd?: string) {
	const proc = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe", ...(env ? { env: { ...process.env, ...env } } : {}) });
	const timer = setTimeout(() => proc.kill(), timeoutMs);
	try {
		const [stdout, stderr, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		return { code, stdout, stderr };
	} finally {
		clearTimeout(timer);
	}
}

async function nodeId(): Promise<string> {
	const file = path.join(STATE_DIR, "node-id");
	try {
		const id = (await fs.readFile(file, "utf8")).trim();
		if (/^[0-9a-f]{16}$/.test(id)) return id;
	} catch {}
	const id = Buffer.from(crypto.getRandomValues(new Uint8Array(8))).toString("hex");
	await fs.mkdir(STATE_DIR, { recursive: true });
	await fs.writeFile(file, id + "\n");
	return id;
}

async function computerName(): Promise<string> {
	if (IS_MAC) {
		const r = await run(["scutil", "--get", "ComputerName"]).catch(() => null);
		if (r?.code === 0 && r.stdout.trim()) return r.stdout.trim();
	}
	return os.hostname();
}

async function ompVersion(bin = OMP): Promise<string | null> {
	const r = await run([bin, "--version"]).catch(() => null);
	return r?.code === 0 ? (/(\d+\.\d+\.\d+\S*)/.exec(r.stdout)?.[1] ?? null) : null;
}

// ---------- sessions ----------

interface Host {
	instanceId: string;
	pid: number;
	sessionId: string;
	cwd: string;
	tmux?: string | null;
	[key: string]: unknown;
}

/** pid -> parent pid for every process (`ps` works on macOS and Linux alike). */
async function parentPids(): Promise<Map<number, number>> {
	const map = new Map<number, number>();
	const r = await run(["ps", "-A", "-o", "pid=,ppid="]);
	for (const line of r.stdout.split("\n")) {
		const m = /^\s*(\d+)\s+(\d+)/.exec(line);
		if (m) map.set(Number(m[1]), Number(m[2]));
	}
	return map;
}

async function tmuxSessionsByPanePid(): Promise<Map<number, string>> {
	const map = new Map<number, string>();
	const r = await run([TMUX, "list-panes", "-a", "-F", "#{pane_pid} #{session_name}"]).catch(() => null);
	if (r?.code !== 0) return map;
	for (const line of r.stdout.split("\n")) {
		const m = /^(\d+) (.+)$/.exec(line);
		if (m) map.set(Number(m[1]), m[2]!);
	}
	return map;
}

async function listHosts(): Promise<Host[]> {
	const r = await run([OMP, "collab", "list", "--json"]);
	if (r.code !== 0) throw new Error(r.stderr.trim() || `omp collab list 실패 (${r.code})`);
	const { hosts } = JSON.parse(r.stdout) as { hosts: Host[] };
	const [ppids, panes] = await Promise.all([parentPids(), tmuxSessionsByPanePid()]);
	for (const h of hosts) {
		let cur: number | undefined = h.pid;
		let session: string | undefined;
		for (let hop = 0; hop < 10 && cur && cur > 1 && !session; hop++) {
			session = panes.get(cur);
			cur = ppids.get(cur);
		}
		h.tmux = session?.startsWith(TMUX_PREFIX) ? session : null;
		// Shown on the dashboard card as "업데이트 대기", like local sessions on an old build.
		h.stale = isStale(h);
		h.runningVersion = h.stale ? replaced.from : null;
	}
	return hosts;
}

/** Folders offered in the dashboard's "new session" form: home, its folders, and session folders. */
async function suggestedDirs(hosts: Host[]): Promise<string[]> {
	const dirs = new Set([HOME, ...hosts.map(h => h.cwd)]);
	try {
		for (const e of await fs.readdir(HOME, { withFileTypes: true })) {
			if (e.isDirectory() && !e.name.startsWith(".") && e.name !== "Library") dirs.add(path.join(HOME, e.name));
		}
	} catch {}
	return [...dirs].sort().slice(0, 200);
}

// ---------- macOS: screen permissions and keeping the display awake ----------

type Permissions = { screen: boolean | null; accessibility: boolean | null } | null;

const PERMISSIONS_TTL_MS = 15_000;
const PERMISSIONS_PROBE = `
const { dlopen, FFIType } = require("bun:ffi");
const cg = dlopen("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics", { CGPreflightScreenCaptureAccess: { args: [], returns: FFIType.bool } });
const ax = dlopen("/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices", { AXIsProcessTrusted: { args: [], returns: FFIType.bool } });
console.log(JSON.stringify({ screen: cg.symbols.CGPreflightScreenCaptureAccess(), accessibility: ax.symbols.AXIsProcessTrusted() }));
`;
let permissionsCache: { at: number; value: Permissions } | null = null;

/**
 * macOS charges Screen Recording / Accessibility to the process that launched omp: sessions run as
 * launchd → this agent → tmux → omp, so this agent's grant is theirs. Checked in a fresh child
 * process, because a process keeps the answer it got first until it restarts, and a child sees
 * exactly what the sessions (also its descendants) get.
 */
async function permissions(force = false): Promise<Permissions> {
	if (!IS_MAC) return null;
	if (!force && permissionsCache && Date.now() - permissionsCache.at < PERMISSIONS_TTL_MS) return permissionsCache.value;
	let value: Permissions = { screen: null, accessibility: null };
	const r = await run([process.execPath, "-e", PERMISSIONS_PROBE], 10_000).catch(() => null);
	try {
		if (r?.code === 0) value = JSON.parse(r.stdout.trim().split("\n").pop()!);
		else log("권한 확인 실패:", r?.stderr.trim());
	} catch {}
	permissionsCache = { at: Date.now(), value };
	return value;
}

async function requestPermissions() {
	if (!IS_MAC) throw new Error("이 컴퓨터에서는 권한 요청을 지원하지 않습니다");
	try {
		// Adds this agent to the Screen Recording list and shows the system prompt.
		const { dlopen, FFIType } = require("bun:ffi") as typeof import("bun:ffi");
		dlopen("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics", {
			CGRequestScreenCaptureAccess: { args: [], returns: FFIType.bool },
		}).symbols.CGRequestScreenCaptureAccess();
	} catch (err) {
		log("화면 기록 권한 요청 실패:", err);
	}
	const before = await permissions(true);
	if (!before?.screen) await run(["open", "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"]);
	if (!before?.accessibility) await run(["open", "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"]);
	return { permissions: before };
}

/**
 * The Mac never goes to sleep while the agent runs (`caffeinate -i`, idle sleep on battery too),
 * so tasks and new sessions can always reach it. The display still turns off as usual: it is woken
 * when work arrives, and omp keeps it on itself during a turn that uses the desktop.
 */
let caffeinate: Subprocess | null = null;
function keepAwake(on: boolean) {
	if (!IS_MAC) return;
	if (on && !caffeinate) {
		caffeinate = Bun.spawn(["caffeinate", "-i"], { stdout: "ignore", stderr: "ignore" });
		void caffeinate.exited.then(() => { caffeinate = null; });
	} else if (!on && caffeinate) {
		caffeinate.kill();
		caffeinate = null;
	}
}
const wakeDisplay = () => IS_MAC && run(["caffeinate", "-u", "-t", "2"]).catch(() => {});

// ---------- macOS: the screen lock, and unlocking it through Screen Sharing ----------

/** Whether the console session sits at the lock screen (null: not a Mac, or unknown). */
async function screenLocked(): Promise<boolean | null> {
	if (!IS_MAC) return null;
	const r = await run(["ioreg", "-n", "Root", "-d1", "-a"], 5_000).catch(() => null);
	if (r?.code !== 0) return null;
	return /<key>CGSSessionScreenIsLocked<\/key>\s*<true\/>/.test(r.stdout);
}

interface RfbConn {
	read(n: number): Promise<Buffer>;
	write(b: Uint8Array): void;
	/** From here on incoming data is discarded and an idle connection is fine; `onClose` runs once it ends. */
	hold(onClose: () => void): void;
	close(): void;
}

/** A TCP connection to the Mac's own Screen Sharing (VNC) with exact-length reads. */
function rfbConnect(port: number): Promise<RfbConn> {
	return new Promise((resolve, reject) => {
		const sock = net.connect({ host: "127.0.0.1", port });
		let buf = Buffer.alloc(0);
		let want: { n: number; resolve: (b: Buffer) => void; reject: (e: Error) => void } | null = null;
		let failed: Error | null = null;
		let held = false;
		const pump = () => {
			if (!want || buf.length < want.n) return;
			const w = want;
			want = null;
			const chunk = buf.subarray(0, w.n);
			buf = buf.subarray(w.n);
			w.resolve(chunk);
		};
		const fail = (err: Error) => {
			failed ??= err;
			const w = want;
			want = null;
			w?.reject(failed);
		};
		sock.on("data", d => {
			if (held) return;
			buf = buf.length ? Buffer.concat([buf, d]) : d;
			pump();
		});
		sock.on("error", (err: NodeJS.ErrnoException) => {
			fail(err);
			reject(err.code === "ECONNREFUSED" ? new Error("화면 공유가 꺼져 있습니다 (시스템 설정 > 일반 > 공유 > 화면 공유)") : err);
		});
		sock.on("close", () => fail(new Error("화면 공유 연결이 끊겼습니다")));
		sock.setTimeout(15_000, () => sock.destroy(new Error("화면 공유가 응답하지 않습니다")));
		sock.on("connect", () => resolve({
			read: n => new Promise((res, rej) => {
				if (failed) return rej(failed);
				want = { n, resolve: res, reject: rej };
				pump();
			}),
			write: b => void sock.write(b),
			hold: onClose => {
				held = true;
				buf = Buffer.alloc(0);
				sock.setTimeout(0);
				sock.setKeepAlive(true, 30_000);
				sock.once("close", onClose);
			},
			close: () => void sock.destroy(),
		}));
	});
}

const leftPad = (b: Buffer, len: number) => (b.length >= len ? b : Buffer.concat([Buffer.alloc(len - b.length), b]));
const rfbKey = (keysym: number, down: boolean) => {
	const b = Buffer.alloc(8);
	b[0] = 4;
	b[1] = down ? 1 : 0;
	b.writeUInt32BE(keysym, 4);
	return b;
};
const rfbPointer = (x: number, y: number, buttons: number) => {
	const b = Buffer.alloc(6);
	b[0] = 5;
	b[1] = buttons;
	b.writeUInt16BE(x, 2);
	b.writeUInt16BE(y, 4);
	return b;
};
/** X11 keysym of a character: Latin-1 as is, the rest as Unicode keysyms. */
const keysymOf = (ch: string) => {
	const cp = ch.codePointAt(0)!;
	return (cp >= 0x20 && cp <= 0x7e) || (cp >= 0xa0 && cp <= 0xff) ? cp : 0x01000000 | cp;
};

/**
 * The Screen Sharing connection that unlocked the screen. macOS locks the screen again the moment
 * that viewer disconnects, so it stays open (doing nothing) until `until`, a "lock again" from the
 * dashboard, or the agent exiting. The display is kept awake meanwhile so it does not lock on sleep.
 */
let unlockHold: { conn: RfbConn; until: number; timer: ReturnType<typeof setTimeout>; caffeinate: Subprocess; lockedSeen: boolean } | null = null;
const UNLOCK_HOLD_MAX_MS = 12 * 3_600_000;

function endUnlockHold(reason: string): void {
	const h = unlockHold;
	if (!h) return;
	unlockHold = null;
	clearTimeout(h.timer);
	h.caffeinate.kill();
	h.conn.close();
	log(`화면 잠금 해제 유지를 끝냈습니다 (${reason}); Mac이 다시 잠깁니다`);
}

/**
 * Logs in to the Mac's Screen Sharing with this account (Apple's type-30 authentication: DH key
 * agreement, then the user name and password AES-encrypted with the MD5 of the shared secret), wakes
 * the lock screen, focuses and clears its password field and types the password; Screen Sharing
 * injects input where apps cannot, at the lock screen too. The viewer must have set its encodings
 * first, as any real viewer does. The password is used for this one attempt and never stored.
 */
async function unlockScreen(password: string, holdMs: number): Promise<Result> {
	if (!IS_MAC) return { ok: false, error: "Mac에서만 화면 잠금을 풀 수 있습니다" };
	if (!password || Buffer.byteLength(password) > 63 || /[\x00-\x1f\x7f]/.test(password)) return { ok: false, error: "암호가 올바르지 않습니다" };
	const ms = Math.min(Math.max(holdMs, 60_000), UNLOCK_HOLD_MAX_MS);
	if ((await screenLocked()) === false) {
		if (unlockHold) extendUnlockHold(ms);
		return { ok: true, data: { already: true, until: unlockHold?.until ?? null } };
	}
	endUnlockHold("다시 잠금 해제");
	await wakeDisplay();
	// Screen Sharing wants the account's short name (os.userInfo() can come back "unknown" under Bun).
	const user = (await run(["id", "-un"])).stdout.trim() || os.userInfo().username;
	const c = await rfbConnect(5900);
	let keep = false;
	try {
		const version = (await c.read(12)).toString("latin1");
		if (!version.startsWith("RFB ")) throw new Error("5900 포트에서 화면 공유가 아닌 서비스가 응답했습니다");
		c.write(Buffer.from("RFB 003.008\n", "latin1"));
		const count = (await c.read(1))[0]!;
		if (count === 0) {
			const len = (await c.read(4)).readUInt32BE(0);
			throw new Error(`화면 공유가 연결을 거부했습니다: ${(await c.read(Math.min(len, 1000))).toString()}`);
		}
		const types = [...(await c.read(count))];
		if (!types.includes(30)) throw new Error(`화면 공유가 Mac 계정 로그인을 받지 않습니다 (인증 방식 ${types.join(", ")})`);
		c.write(Uint8Array.of(30));
		const head = await c.read(4);
		const keyLen = head.readUInt16BE(2);
		const prime = await c.read(keyLen);
		const serverPub = await c.read(keyLen);
		const dh = crypto.createDiffieHellman(prime, head.subarray(0, 2));
		const pub = leftPad(dh.generateKeys(), keyLen);
		const secret = leftPad(dh.computeSecret(serverPub), keyLen);
		const creds = crypto.randomBytes(128);
		for (const [offset, text] of [[0, user], [64, password]] as const) {
			const bytes = Buffer.from(text, "utf8");
			bytes.copy(creds, offset, 0, 63);
			creds[offset + Math.min(bytes.length, 63)] = 0;
		}
		const cipher = crypto.createCipheriv("aes-128-ecb", crypto.createHash("md5").update(secret).digest(), null);
		cipher.setAutoPadding(false);
		c.write(Buffer.concat([cipher.update(creds), cipher.final(), pub]));
		if ((await c.read(4)).readUInt32BE(0) !== 0) {
			throw new Error(`Mac 계정 ${user}의 로그인 암호가 맞지 않습니다 (또는 화면 공유가 이 계정의 접근을 허용하지 않음). 영문 입력 상태와 대소문자를 확인하세요`);
		}
		c.write(Uint8Array.of(1)); // ClientInit: share the screen, do not take it over
		const init = await c.read(24);
		const width = init.readUInt16BE(0);
		const height = init.readUInt16BE(2);
		const nameLen = init.readUInt32BE(20);
		if (nameLen) await c.read(nameLen);
		let closed = false;
		c.hold(() => {
			closed = true;
			if (unlockHold?.conn === c) endUnlockHold("화면 공유 연결이 끊김");
		});
		// SetEncodings [Raw]: until the viewer has described itself the Mac drops its keys ("ignore key event").
		const encodings = Buffer.alloc(8);
		encodings[0] = 2;
		encodings.writeUInt16BE(1, 2);
		c.write(encodings);
		const press = async (keysym: number, pause = 40) => {
			c.write(rfbKey(keysym, true));
			c.write(rfbKey(keysym, false));
			await sleep(pause);
		};
		// Shift wakes the lock screen without typing; a click focuses the password field, which is then
		// cleared (a wake key or an earlier attempt can leave characters in it).
		await press(0xffe1, 1500);
		const x = width >> 1;
		const y = Math.round(height * 0.904);
		c.write(rfbPointer(x, y, 0));
		await sleep(200);
		c.write(rfbPointer(x, y, 1));
		await sleep(120);
		c.write(rfbPointer(x, y, 0));
		await sleep(1200);
		for (let i = 0; i < 24; i++) await press(0xff08, 30);
		for (let i = 0; i < 24; i++) await press(0xffff, 30);
		await sleep(300);
		for (const ch of password) await press(keysymOf(ch));
		await sleep(600);
		await press(0xff0d, 0);
		// The lock flag flickers while the lock screen animates away: count it unlocked once it stays so.
		let unlockedReads = 0;
		for (let i = 0; i < 30 && !closed; i++) {
			await sleep(500);
			unlockedReads = (await screenLocked()) === false ? unlockedReads + 1 : 0;
			if (unlockedReads < 3) continue;
			const caffeinate = Bun.spawn(["caffeinate", "-d"], { stdout: "ignore", stderr: "ignore" });
			unlockHold = { conn: c, until: 0, timer: setTimeout(() => {}, 0), caffeinate, lockedSeen: false };
			extendUnlockHold(ms);
			keep = true;
			log(`화면 공유로 화면 잠금을 풀었습니다 (${Math.round(ms / 60_000)}분 유지)`);
			return { ok: true, data: { until: unlockHold.until } };
		}
		throw new Error(closed ? "화면 공유 연결이 끊겼습니다" : "암호를 입력했지만 화면이 아직 잠겨 있습니다. Mac 화면을 확인하세요");
	} finally {
		if (!keep) c.close();
	}
}

function extendUnlockHold(ms: number): void {
	if (!unlockHold) return;
	clearTimeout(unlockHold.timer);
	unlockHold.until = Date.now() + ms;
	unlockHold.timer = setTimeout(() => endUnlockHold("유지 시간이 끝남"), ms);
}

// ---------- updates: omp follows the dashboard's version; the agent replaces itself ----------

/** Run by launchd (install.sh sets this), which starts the agent again after it replaced itself. */
const MANAGED = process.env.OMP_WEB_NODE_MANAGED === "1";
const PACKAGE = "@oh-my-pi/pi-coding-agent";
/** A failed automatic update of the same version is retried after this long (a manual one at once). */
const UPDATE_RETRY_MS = 30 * 60_000;
/** Sessions still on the old omp restart after idling this long (like the dashboard's own). */
const RESTART_IDLE_MS = 2 * 60_000;
const REPLACED_FILE = path.join(STATE_DIR, "omp-replaced.json");

interface Target {
	ompVersion: string | null;
	agentHash: string | null;
	autoRestart: boolean;
	/** Session ids whose own settings turned the update restart off. */
	noAutoRestart?: string[];
	extensions?: { files: string[]; hash: string };
	/** The dashboard's auth-broker, reached through it (`path` under the dashboard URL). */
	broker?: { path: string; token: string } | null;
}

interface UpdateState {
	state: "idle" | "updating" | "failed";
	targetVersion: string | null;
	error: string | null;
	at: number;
}

let ompVer: string | null = null;
const update: UpdateState = { state: "idle", targetVersion: null, error: null, at: 0 };
/** When omp was last replaced here, and the version sessions started before then still run. */
let replaced: { at: number; from: string | null } = { at: 0, from: null };
try {
	replaced = JSON.parse(await fs.readFile(REPLACED_FILE, "utf8"));
} catch {}

const sha256 = (data: ArrayBuffer | Uint8Array) => new Bun.CryptoHasher("sha256").update(data).digest("hex");
const SELF_HASH = sha256(await Bun.file(import.meta.path).arrayBuffer());

/**
 * Installs exactly `target` with `bun install -g` (whatever installed omp before) and uses that omp
 * from now on; `omp update` could only go to the latest release, not the dashboard's version.
 */
async function updateOmp(target: string, reason: string): Promise<void> {
	if (update.state === "updating") return;
	Object.assign(update, { state: "updating", targetVersion: target, error: null, at: Date.now() });
	const from = ompVer;
	log(`omp 업데이트 시작: ${from ?? "없음"} → ${target} (${reason})`);
	try {
		// Into the agent's own Bun global dir: the user's global omp (however it was installed) can
		// make `bun install -g` fail to link (EEXIST), and stays untouched this way.
		const r = await run([process.execPath, "install", "-g", `${PACKAGE}@${target}`], 600_000, { BUN_INSTALL: OMP_PREFIX });
		if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim().split("\n").slice(-3).join(" ") || `종료 코드 ${r.code}`);
		const installed = path.join(OMP_PREFIX, "bin", "omp");
		let version = await ompVersion(installed);
		if (!version) {
			// A newer omp can require a newer Bun than this computer has ("Bun runtime must be >= …").
			log("omp가 실행되지 않아 Bun을 업그레이드합니다");
			const u = await run([process.execPath, "upgrade"], 600_000);
			if (u.code !== 0) throw new Error(`Bun 업그레이드 실패: ${(u.stderr || u.stdout).trim().split("\n").pop()}`);
			version = await ompVersion(installed);
		}
		if (version !== target) throw new Error(`설치한 omp의 버전이 ${version ?? "확인 불가"}입니다 (목표 ${target})`);
		OMP = installed;
		ompVer = version;
		await fs.writeFile(OMP_PATH_FILE, installed + "\n");
		replaced = { at: Date.now(), from };
		await fs.writeFile(REPLACED_FILE, JSON.stringify(replaced));
		Object.assign(update, { state: "idle", error: null, at: Date.now() });
		log(`omp ${target}로 업데이트했습니다`);
	} catch (err) {
		Object.assign(update, { state: "failed", error: err instanceof Error ? err.message : String(err), at: Date.now() });
		log("omp 업데이트 실패:", update.error);
	}
	wake?.();
}

function followTarget(target: Target): void {
	const v = target.ompVersion;
	if (!v || v === ompVer || update.state === "updating") return;
	if (update.state === "failed" && update.targetVersion === v && Date.now() - update.at < UPDATE_RETRY_MS) return;
	void updateOmp(v, "대시보드 버전에 맞춤");
}

/** Started before omp was replaced, so still running the previous build. */
const isStale = (h: Host) => replaced.at > 0 && typeof h.startedAt === "number" && h.startedAt < replaced.at;

const idleSince = new Map<string, number>();
const restarting = new Set<string>();

function restartStaleWhenIdle(hosts: Host[], autoRestart: boolean, skip: ReadonlySet<string>): void {
	const now = Date.now();
	const live = new Set(hosts.map(h => h.instanceId));
	for (const id of idleSince.keys()) if (!live.has(id)) idleSince.delete(id);
	for (const h of hosts) {
		// Only sessions this agent started (its tmux sessions, its overlay) are restarted.
		if (!autoRestart || !h.stale || !h.tmux || restarting.has(h.instanceId) || skip.has(h.sessionId)) continue;
		if (h.busy !== false || h.inputRequired) {
			idleSince.delete(h.instanceId);
			continue;
		}
		const since = idleSince.get(h.instanceId) ?? now;
		idleSince.set(h.instanceId, since);
		if (now - since >= RESTART_IDLE_MS) void restartSession(h);
	}
}

/** The saved conversation (`~/.omp/agent/sessions/<cwd>/<time>_<id>.jsonl`), if omp wrote one. */
async function findSessionFile(sessionId: string): Promise<string | null> {
	const root = path.join(HOME, ".omp", "agent", "sessions");
	const suffix = `_${sessionId}.jsonl`;
	const subdirs = (await fs.readdir(root).catch(() => [] as string[])).map(d => path.join(root, d));
	for (const dir of [root, ...subdirs]) {
		const hit = (await fs.readdir(dir).catch(() => [] as string[])).find(f => f.endsWith(suffix));
		if (hit) return path.join(dir, hit);
	}
	return null;
}

async function waitForExit(pid: number, ms: number): Promise<boolean> {
	for (const end = Date.now() + ms; Date.now() < end; await sleep(250)) {
		try {
			process.kill(pid, 0);
		} catch {
			return true;
		}
	}
	return false;
}

/** Replaces the session's omp with the new build in the same tmux pane, continuing the conversation. */
async function restartSession(h: Host): Promise<string | null> {
	restarting.add(h.instanceId);
	let paneId = "";
	try {
		const r = await run([TMUX, "list-panes", "-t", h.tmux!, "-F", "#{pane_id}"]);
		paneId = r.stdout.trim().split("\n")[0] ?? "";
		if (!paneId) throw new Error("tmux 창을 찾을 수 없습니다");
		log(`${h.tmux}: 새 omp로 다시 시작합니다`);
		// Keep the pane alive after omp exits so it can be respawned in place.
		await run([TMUX, "set-option", "-p", "-t", paneId, "remain-on-exit", "on"]);
		process.kill(h.pid, "SIGTERM");
		if (!(await waitForExit(h.pid, 20_000))) throw new Error("omp가 20초 안에 종료되지 않았습니다");
		// Look up after exit: a session file is only written once the conversation has content.
		const file = await findSessionFile(h.sessionId);
		if (!file) log(`${h.tmux}: 저장된 대화가 없어 새 세션으로 시작합니다`);
		const cmd = await sessionCommand(file ? ` --restore ${q(file)}` : "");
		// omp ran as the pane itself or under `sh -c` (the pane ends with it): start it in its place.
		// Under an interactive shell the pane lives on: type the command back into it.
		if (await paneEnded(paneId)) await run([TMUX, "respawn-pane", "-t", paneId, "-c", h.cwd, execCommand(cmd)]);
		else {
			await run([TMUX, "send-keys", "-t", paneId, "-l", `cd ${q(h.cwd)} && ${cmd}`]);
			await run([TMUX, "send-keys", "-t", paneId, "Enter"]);
		}
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		log(`${h.tmux}: 재시작 실패:`, message);
		return message;
	} finally {
		if (paneId) await run([TMUX, "set-option", "-p", "-t", paneId, "remain-on-exit", "off"]).catch(() => {});
		restarting.delete(h.instanceId);
		idleSince.delete(h.instanceId);
	}
	return null;
}

/** Whether the pane's own process has exited (kept by remain-on-exit); a wrapping `sh -c` may take a moment. */
async function paneEnded(paneId: string): Promise<boolean> {
	for (let i = 0; i < 8; i++) {
		const r = await run([TMUX, "display-message", "-p", "-t", paneId, "#{pane_dead}"]);
		if (r.code !== 0) throw new Error("tmux 창이 사라졌습니다");
		if (r.stdout.trim() === "1") return true;
		await sleep(150);
	}
	return false;
}

/** `VAR=… exec omp …`: omp becomes the pane's process, so a later restart can respawn the pane in place. */
function execCommand(cmd: string): string {
	return cmd.replace(/^((?:[A-Z_]+='[^']*' )*)/, "$1exec ");
}

let selfUpdateFailed: { hash: string; at: number } | null = null;

/** Swaps in the dashboard's agent.ts and exits; launchd starts the new one. Sessions keep running. */
async function selfUpdate(hash: string | null): Promise<void> {
	// Exiting would drop the Screen Sharing connection holding the screen unlocked (the Mac relocks).
	if (!MANAGED || !hash || hash === SELF_HASH || update.state === "updating" || restarting.size || runningTasks.size || receiving || unlockHold) return;
	if (selfUpdateFailed?.hash === hash && Date.now() - selfUpdateFailed.at < 10 * 60_000) return;
	try {
		const res = await fetch(`${SERVER}/node/agent.ts`, { headers: { Authorization: `Bearer ${TOKEN}` }, signal: AbortSignal.timeout(30_000) });
		const body = new Uint8Array(await res.arrayBuffer());
		if (!res.ok || sha256(body) !== hash) throw new Error(`내려받은 파일이 맞지 않습니다 (HTTP ${res.status})`);
		const tmp = `${import.meta.path}.new`;
		await fs.writeFile(tmp, body);
		await fs.rename(tmp, import.meta.path);
		log("연결 프로그램을 새 버전으로 바꿨습니다. 다시 시작합니다");
		keepAwake(false);
		process.exit(0);
	} catch (err) {
		selfUpdateFailed = { hash, at: Date.now() };
		log("연결 프로그램 업데이트 실패:", err instanceof Error ? err.message : err);
	}
}

// ---------- the screen: one session drives it at a time ----------

/**
 * Who is using this computer's screen: a remote task (for the dashboard session that asked, held
 * until it ends) or a session here using omp's computer tool (claimed by the dashboard extension
 * before each use, released when its turn ends, and dropped after idling in case that never comes).
 * Whoever finds it taken waits in line: a session keeps asking (and is dropped when it stops), a
 * remote task waits here and starts by itself when its turn comes.
 */
interface ScreenLease {
	key: string;
	label: string;
	kind: "task" | "session";
	until: number | null;
}
interface ScreenWaiter {
	key: string;
	label: string;
	kind: ScreenLease["kind"];
	seen: number;
	/** A waiting remote task: started when it reaches the screen, given up at `deadline`. */
	task?: { id: string; start: () => void; deadline: number };
}
let screenLease: ScreenLease | null = null;
const screenQueue: ScreenWaiter[] = [];
const SCREEN_IDLE_MS = 3 * 60_000;
/** A session asks again every ~2 s while it waits; one silent this long has given up. */
const SCREEN_WAITER_STALE_MS = 15_000;
const SCREEN_TASK_WAIT_MS = 30 * 60_000;

function screenHolder(): ScreenLease | null {
	if (screenLease?.until && screenLease.until < Date.now()) screenLease = null;
	return screenLease;
}

/** Drops waiters that went away, and remote tasks that waited too long (reported as failed). */
function pruneScreenQueue(): void {
	const now = Date.now();
	for (let i = screenQueue.length - 1; i >= 0; i--) {
		const w = screenQueue[i]!;
		if (w.task ? now < w.task.deadline : now - w.seen < SCREEN_WAITER_STALE_MS) continue;
		screenQueue.splice(i, 1);
		if (!w.task) continue;
		runningTasks.delete(w.task.id);
		taskUpdates.push({ taskId: w.task.id, state: "failed", output: "", error: `화면을 ${SCREEN_TASK_WAIT_MS / 60_000}분 기다렸지만 다른 세션이 계속 쓰고 있어 시작하지 못했습니다`, image: null });
		wake?.();
	}
}

/** Hands a free screen to the first waiter if that is a remote task (a session takes it when it asks next). */
function pumpScreen(): void {
	pruneScreenQueue();
	const head = screenQueue[0];
	if (screenHolder() || !head?.task) return;
	screenQueue.shift();
	screenLease = { key: head.key, label: head.label, kind: "task", until: null };
	head.task.start();
}
setInterval(pumpScreen, 1_000);

/** Takes (or keeps) the screen, or joins the line: returns who has it and our place instead. */
function claimScreen(key: string, label: string, kind: ScreenLease["kind"]): { holder: ScreenLease; position: number } | null {
	pruneScreenQueue();
	const h = screenHolder();
	const head = screenQueue[0];
	if (h?.key === key || (!h && (!head || head.key === key))) {
		screenLease = { key, label: label || h?.label || "다른 세션", kind, until: kind === "task" ? null : Date.now() + SCREEN_IDLE_MS };
		if (head?.key === key) screenQueue.shift();
		return null;
	}
	let w = screenQueue.find(w => w.key === key);
	if (w) w.seen = Date.now();
	else screenQueue.push((w = { key, label: label || "다른 세션", kind, seen: Date.now() }));
	return { holder: h ?? { key: head!.key, label: head!.label, kind: head!.kind, until: null }, position: screenQueue.indexOf(w) + 1 };
}

function releaseScreen(key: string): void {
	const i = screenQueue.findIndex(w => w.key === key && !w.task);
	if (i >= 0) screenQueue.splice(i, 1);
	if (screenLease?.key !== key) return;
	screenLease = null;
	pumpScreen();
}

const screenUserName = (h: ScreenLease) => `${h.kind === "task" ? "원격 작업" : "세션"} 「${h.label}」`;

// ---------- the dashboard's link into the sessions it starts ----------

/** omp-web's `/internal/*` as the extensions call it, forwarded to the dashboard (`/node/internal/*`). */
const RELAY_TOKEN = Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64url");
const relay = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	idleTimeout: 120, // long polls (plan answers, controls) wait ~30 s
	async fetch(req) {
		if (req.headers.get("x-omp-web-token") !== RELAY_TOKEN) return Response.json({ error: "forbidden" }, { status: 403 });
		const url = new URL(req.url);
		if (!url.pathname.startsWith("/internal/")) return Response.json({ error: "not found" }, { status: 404 });
		// The screen lease is this computer's own business: answered here.
		if (url.pathname === "/internal/screen") {
			const b = (req.method === "POST" ? await req.json().catch(() => ({})) : {}) as { key?: unknown; label?: unknown };
			const key = typeof b.key === "string" ? b.key : url.searchParams.get("key") ?? "";
			if (!key) return Response.json({ error: "key가 필요합니다" }, { status: 400 });
			if (req.method === "DELETE") {
				releaseScreen(key);
				return Response.json({ ok: true });
			}
			const wait = claimScreen(key, typeof b.label === "string" ? b.label.slice(0, 120) : "", "session");
			return wait
				? Response.json({ error: `${screenUserName(wait.holder)}이(가) 화면을 쓰는 중입니다`, holder: screenUserName(wait.holder), position: wait.position }, { status: 409 })
				: Response.json({ ok: true });
		}
		try {
			const res = await fetch(`${SERVER}/node${url.pathname}${url.search}`, {
				method: req.method,
				headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
				body: req.method === "GET" || req.method === "HEAD" ? undefined : await req.text(),
				signal: AbortSignal.timeout(60_000),
			});
			return new Response(res.status === 204 ? null : await res.arrayBuffer(), {
				status: res.status,
				headers: { "Content-Type": res.headers.get("content-type") ?? "application/json" },
			});
		} catch {
			return Response.json({ error: "대시보드에 연결할 수 없습니다" }, { status: 502 });
		}
	},
});
// The extensions read these next to themselves on every call, so a restarted agent's new port and token apply at once.
await fs.mkdir(path.join(DASH_DIR, "data"), { recursive: true });
await fs.writeFile(path.join(DASH_DIR, "data", "internal-token"), RELAY_TOKEN, { mode: 0o600 });
await fs.writeFile(path.join(DASH_DIR, "data", "env"), `PORT=${relay.port}\n`, { mode: 0o600 });

let extensionsHash: string | null = null;
let extensionsFailedAt = 0;
/** Installs the dashboard's extensions (again when they change) and the overlay that loads them. */
async function syncExtensions(want: Target["extensions"]): Promise<void> {
	if (!want || want.hash === extensionsHash || Date.now() - extensionsFailedAt < 5 * 60_000) return;
	try {
		const dir = path.join(DASH_DIR, "omp-extension");
		await fs.mkdir(dir, { recursive: true });
		const files: string[] = [];
		for (const name of want.files) {
			if (!/^[\w-]+\.ts$/.test(name)) throw new Error(`이름이 올바르지 않습니다: ${name}`);
			const res = await fetch(`${SERVER}/node/extension/${name}`, { headers: { Authorization: `Bearer ${TOKEN}` }, signal: AbortSignal.timeout(30_000) });
			if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
			const file = path.join(dir, name);
			await fs.writeFile(`${file}.new`, await res.text());
			await fs.rename(`${file}.new`, file);
			files.push(file);
		}
		await fs.writeFile(DASH_OVERLAY, `extensions:\n${files.map(f => `  - ${JSON.stringify(f)}`).join("\n")}\n`);
		extensionsHash = want.hash;
		log("대시보드 확장을 설치했습니다:", want.files.join(", "));
	} catch (err) {
		extensionsFailedAt = Date.now();
		log("대시보드 확장 설치 실패:", err instanceof Error ? err.message : err);
	}
}

let broker: Target["broker"] = null;
/** Env for omp runs this agent starts: the dashboard's logins (its auth-broker) when it offers them. */
function brokerEnv(): Record<string, string> {
	return broker ? { OMP_AUTH_BROKER_URL: `${SERVER}${broker.path}`, OMP_AUTH_BROKER_TOKEN: broker.token } : {};
}

/** Shell command running omp with the collab overlay, the dashboard's extensions and logins, plus `extra`. */
async function sessionCommand(extra: string): Promise<string> {
	const env = Object.entries(brokerEnv()).map(([k, v]) => `${k}=${q(v)} `).join("");
	const dash = await fs.stat(DASH_OVERLAY).then(() => ` --config ${q(DASH_OVERLAY)}`, () => "");
	return `${env}${q(OMP)} --config ${q(OVERLAY)}${dash}${extra}`;
}

// ---------- commands from the dashboard ----------

interface Command {
	id: string;
	type: "new" | "stop" | "link" | "permissions" | "update" | "task" | "task-cancel" | "dirs" | "restart" | "rename" | "files" | "file" | "upload" | "receive" | "unlock" | "lock" | "model-rules";
	[key: string]: unknown;
}
type Result = { ok: true; data?: unknown } | { ok: false; error: string; code?: string };

const expandHome = (p: string) => (p === "~" ? HOME : p.startsWith("~/") ? path.join(HOME, p.slice(2)) : p);

/** Subfolders of `p` (default home) for the dashboard's folder picker; the whole disk is browsable. */
async function listDirs(p: string): Promise<Result> {
	const dir = path.resolve(expandHome(p.trim() || "~"));
	try {
		const entries = await fs.readdir(dir, { withFileTypes: true });
		const dirs = entries
			.filter(e => e.isDirectory() && !e.name.startsWith("."))
			.map(e => path.join(dir, e.name))
			.sort((a, b) => a.localeCompare(b))
			.slice(0, 1000);
		return { ok: true, data: { path: dir, root: "/", home: HOME, dirs } };
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		return { ok: false, error: code === "ENOENT" ? `폴더가 없습니다: ${dir}` : code === "EPERM" || code === "EACCES" ? `읽을 권한이 없습니다: ${dir}` : `폴더를 읽을 수 없습니다: ${dir}` };
	}
}

async function startSession(c: Command): Promise<Result> {
	const tmux = String(c.tmux ?? "");
	if (!tmux.startsWith(TMUX_PREFIX) || !/^[\w-]+$/.test(tmux)) return { ok: false, error: "tmux 이름이 올바르지 않습니다" };
	const cwd = path.resolve(expandHome(String(c.cwd ?? "").trim()));
	if (!path.isAbsolute(cwd)) return { ok: false, error: "작업 디렉터리는 절대경로여야 합니다" };
	let created = false;
	try {
		if (!(await fs.stat(cwd)).isDirectory()) return { ok: false, error: `디렉터리가 아닌 파일이 이미 있습니다: ${cwd}` };
	} catch {
		if (c.createDir !== true) return { ok: false, error: `작업 디렉터리가 없습니다: ${cwd}`, code: "cwd_missing" };
		await fs.mkdir(cwd, { recursive: true });
		created = true;
	}
	const model = typeof c.model === "string" && c.model ? ` --model ${q(c.model)}` : "";
	const thinking = typeof c.thinking === "string" && /^[a-z]+$/.test(c.thinking) ? ` --thinking ${c.thinking}` : "";
	const prompt = typeof c.prompt === "string" && c.prompt ? ` -- ${q(c.prompt)}` : "";
	const r = await run([TMUX, "new-session", "-d", "-s", tmux, "-c", cwd, "-x", "200", "-y", "50",
		execCommand(await sessionCommand(`${model}${thinking}${prompt}`))]);
	if (r.code !== 0) return { ok: false, error: `tmux 실행 실패: ${r.stderr.trim()}` };
	void wakeDisplay();
	return { ok: true, data: { tmux, cwd, created } };
}

async function handle(c: Command, syncedHosts: Host[]): Promise<Result> {
	try {
		if (c.type === "new") return await startSession(c);
		if (c.type === "permissions") return { ok: true, data: await requestPermissions() };
		if (c.type === "unlock") return await unlockScreen(typeof c.password === "string" ? c.password : "", typeof c.holdMs === "number" ? c.holdMs : 3_600_000);
		if (c.type === "lock") {
			endUnlockHold("대시보드에서 다시 잠금");
			return { ok: true };
		}
		if (c.type === "dirs") return await listDirs(String(c.path ?? ""));
		if (c.type === "task") return startTask(c);
		if (c.type === "task-cancel") return cancelTask(String(c.taskId ?? ""));
		if (c.type === "update") {
			if (typeof c.version !== "string" || !/^\d+\.\d+\.\d+\S*$/.test(c.version)) return { ok: false, error: "버전이 올바르지 않습니다" };
			if (update.state === "updating") return { ok: false, error: "이미 업데이트하는 중입니다" };
			void updateOmp(c.version, "대시보드에서 요청");
			return { ok: true };
		}
		const hosts = c.type === "link" ? syncedHosts : await listHosts();
		// A session restarted since the command was queued keeps its session id, not its instance id.
		const host = hosts.find(h => h.instanceId === c.instanceId) ?? (typeof c.sessionId === "string" ? hosts.find(h => h.sessionId === c.sessionId) : undefined);
		if (!host) return { ok: false, error: "세션을 찾을 수 없습니다" };
		if (c.type === "stop") {
			process.kill(host.pid, "SIGTERM");
			return { ok: true };
		}
		if (c.type === "link") {
			const r = await run([OMP, "collab", "link", host.instanceId, ...(c.access === "view" ? ["--view"] : []), "--json"]);
			if (r.code !== 0) return { ok: false, error: r.stderr.trim() || "링크를 만들 수 없습니다" };
			void wakeDisplay();
			return { ok: true, data: JSON.parse(r.stdout) };
		}
		if (c.type === "restart") {
			const error = await restartSession(host);
			return error ? { ok: false, error } : { ok: true };
		}
		if (c.type === "rename") return await renameSession(host, String(c.title ?? ""));
		if (c.type === "model-rules") {
			const args = [OMP, "config", "list", "--json", "--config", OVERLAY];
			if (await Bun.file(DASH_OVERLAY).exists()) args.push("--config", DASH_OVERLAY);
			const r = await run(args, 12_000, { NO_COLOR: "1" }, host.cwd);
			// Never send the complete config or its parser diagnostics over the wire.
			let config: Record<string, { value?: unknown }>;
			if (r.code !== 0) return { ok: false, error: "모델 룰을 읽을 수 없습니다" };
			try {
				config = JSON.parse(r.stdout);
			} catch {
				return { ok: false, error: "모델 룰을 읽을 수 없습니다" };
			}
			const keys = ["modelRoles", "task.agentModelOverrides", "defaultThinkingLevel", "modelPreset", "retry.modelFallback", "retry.fallbackChains"];
			return { ok: true, data: Object.fromEntries(keys.map(key => [key, { value: config[key]?.value }])) };
		}
		if (c.type === "files") return { ok: true, data: await listFiles(host) };
		if (c.type === "file") return await readFile(host, c);
		if (c.type === "upload") return await uploadFile(host, c);
		if (c.type === "receive") return await receiveUpload(host, c);
		return { ok: false, error: `알 수 없는 명령: ${c.type}` };
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	}
}

/** Uploads being fetched: the agent does not replace itself while one runs. */
let receiving = 0;

async function receiveUpload(h: Host, c: Command): Promise<Result> {
	receiving++;
	try {
		return await fetchUpload(h, c);
	} finally {
		receiving--;
	}
}

/**
 * Fetches a file the dashboard received for this session into `<session folder>/uploads/`, under a
 * free name (an upload never replaces a file). Answers with its path relative to the session folder.
 */
async function fetchUpload(h: Host, c: Command): Promise<Result> {
	const uploadId = String(c.uploadId ?? "");
	const name = String(c.name ?? "");
	if (!/^[0-9a-f-]{36}$/.test(uploadId)) return { ok: false, error: "업로드 ID가 올바르지 않습니다" };
	if (!name || name !== path.basename(name) || name === "." || name === "..") return { ok: false, error: "파일 이름이 올바르지 않습니다" };
	const dir = path.join(h.cwd, "uploads");
	await fs.mkdir(dir, { recursive: true });
	const dot = name.lastIndexOf(".");
	const stem = dot > 0 ? name.slice(0, dot) : name;
	const ext = dot > 0 ? name.slice(dot) : "";
	let dest = path.join(dir, name);
	for (let i = 2; await fs.lstat(dest).then(() => true, () => false); i++) dest = path.join(dir, `${stem}-${i}${ext}`);
	const part = `${dest}.part`;
	try {
		const res = await fetch(`${SERVER}/node/fetch/${uploadId}`, { headers: { Authorization: `Bearer ${TOKEN}` }, signal: AbortSignal.timeout(30 * 60_000) });
		if (!res.ok) return { ok: false, error: `대시보드에서 파일을 받지 못했습니다 (HTTP ${res.status})` };
		await Bun.write(part, res);
		const { size } = await fs.stat(part);
		if (typeof c.size === "number" && size !== c.size) throw new Error(`받은 크기가 다릅니다 (${size} / ${c.size})`);
		await fs.rename(part, dest);
	} catch (err) {
		await fs.rm(part, { force: true });
		return { ok: false, error: `파일을 저장하지 못했습니다: ${err instanceof Error ? err.message : String(err)}` };
	}
	log(`업로드를 받았습니다: ${dest}`);
	return { ok: true, data: { path: `uploads/${path.basename(dest)}` } };
}

// ---------- a session's files, for the dashboard's file viewer ----------

const FILE_LIST_LIMIT = 3000;
const WALK_MAX_DEPTH = 12;
const WALK_MAX_DIRS = 4000;
/** Dependencies (and Gradle's copies of the app's own resources): never listed. */
const DEP_DIRS = new Set(["node_modules", "vendor", "__pycache__", "_Index", "intermediates"]);
/** Build output: walked last, for viewable files only (screenshots, reports, videos), not the bulk. */
const OUTPUT_DIRS = new Set(["dist", "build", "out", "target", "coverage"]);
/** What the dashboard's viewer shows rather than offers as a download (same list as the dashboard's). */
const VIEWABLE_RE = /\.(md|markdown|mdx|html?|png|jpe?g|gif|webp|avif|bmp|ico|svg|mp4|m4v|webm|mov|ogv|mp3|m4a|aac|wav|ogg|oga|opus|flac|pdf)$/i;
/** Text shown in the viewer; kept well below a reverse proxy's request size limit (the sync carries it). */
const TEXT_MAX_BYTES = 256 * 1024;
const BINARY_SNIFF_BYTES = 8192;
/** One file chunk per request to the dashboard, below common proxy limits (nginx: 1 MB). */
const UPLOAD_CHUNK_BYTES = 512 * 1024;

/**
 * File paths under `root`, relative to it. In a repo: git-tracked and unignored files, plus the
 * viewable ones git ignores, such as build/screenshots. Otherwise a bounded walk that skips dot
 * folders and dependencies and lists only viewable files in build output.
 */
async function projectPaths(root: string): Promise<{ paths: string[]; truncated: boolean }> {
	const gitList = async (args: string[]) => {
		const r = await run(["git", "-C", root, "ls-files", "-z", ...args]).catch(() => null);
		return r?.code === 0 ? r.stdout.split("\0").filter(Boolean) : null;
	};
	const listed = await gitList(["--cached", "--others", "--exclude-standard"]);
	if (listed) {
		const ignored = (await gitList(["--others", "--ignored", "--exclude-standard"])) ?? [];
		const paths = [...new Set([
			...listed.filter(p => !p.split("/").some(seg => DEP_DIRS.has(seg))),
			...ignored.filter(p => VIEWABLE_RE.test(p) && !p.split("/").some(seg => seg.startsWith(".") || DEP_DIRS.has(seg))),
		])];
		return { paths: paths.slice(0, FILE_LIST_LIMIT), truncated: paths.length > FILE_LIST_LIMIT };
	}
	const paths: string[] = [];
	const budget = { dirs: WALK_MAX_DIRS };
	const output: string[] = [];
	const cut = await walkFiles(root, [""], () => true, output, paths, budget);
	const outputCut = await walkFiles(root, output, rel => VIEWABLE_RE.test(rel), null, paths, budget);
	return { paths: paths.slice(0, FILE_LIST_LIMIT), truncated: cut || outputCut || paths.length >= FILE_LIST_LIMIT };
}

/**
 * Breadth-first from `starts`, skipping dot folders and dependencies, adding files `keep` accepts.
 * Build-output folders go to `output` (to walk later) when given. Returns whether it stopped short.
 */
async function walkFiles(root: string, starts: string[], keep: (rel: string) => boolean, output: string[] | null, paths: string[], budget: { dirs: number }) {
	let queue = starts.map(dir => ({ dir, depth: dir ? dir.split("/").length : 0 }));
	while (queue.length) {
		const next: typeof queue = [];
		for (const { dir, depth } of queue) {
			if (paths.length >= FILE_LIST_LIMIT || budget.dirs-- <= 0) return true;
			for (const e of await fs.readdir(path.join(root, dir), { withFileTypes: true }).catch(() => [])) {
				if (e.name.startsWith(".") || DEP_DIRS.has(e.name)) continue;
				const rel = dir ? `${dir}/${e.name}` : e.name;
				if (e.isDirectory()) {
					if (depth >= WALK_MAX_DEPTH) continue;
					if (output && OUTPUT_DIRS.has(e.name)) output.push(rel);
					else next.push({ dir: rel, depth: depth + 1 });
				} else if (e.isFile() && keep(rel)) paths.push(rel);
			}
		}
		queue = next;
	}
	return false;
}

/** The session's `local://` folder (`~/.omp/agent/sessions/<project>/<time>_<id>/local`), if it has one. */
async function sessionLocalDir(sessionId: string): Promise<string | null> {
	if (!/^[0-9a-f-]{36}$/.test(sessionId)) return null;
	const root = path.join(HOME, ".omp", "agent", "sessions");
	for (const project of await fs.readdir(root, { withFileTypes: true }).catch(() => [])) {
		if (!project.isDirectory()) continue;
		const hit = (await fs.readdir(path.join(root, project.name), { withFileTypes: true }).catch(() => []))
			.find(e => e.isDirectory() && e.name.endsWith(`_${sessionId}`));
		if (hit) return path.join(root, project.name, hit.name, "local");
	}
	return null;
}

async function statAll(root: string, rels: string[]) {
	const out = await Promise.all(rels.map(async rel => {
		const st = await fs.stat(path.join(root, rel)).catch(() => null);
		return st?.isFile() ? { path: rel, mtime: st.mtimeMs, size: st.size } : null;
	}));
	return out.filter(e => e !== null);
}

async function listFiles(h: Host) {
	const local = await sessionLocalDir(h.sessionId);
	const sessionRels = local
		? (await fs.readdir(local, { recursive: true, withFileTypes: true }).catch(() => []))
			.filter(e => e.isFile())
			.map(e => path.relative(local, path.join(e.parentPath, e.name)))
			.slice(0, FILE_LIST_LIMIT)
		: [];
	const project = await projectPaths(h.cwd);
	return {
		root: h.cwd,
		session: local ? await statAll(local, sessionRels) : [],
		project: await statAll(h.cwd, project.paths),
		projectTruncated: project.truncated,
	};
}

/** `source`/`path` resolved to a real file inside the session's own folders (symlinks cannot escape). */
async function resolveFile(h: Host, c: Command): Promise<{ file: string; size: number; mtime: number } | Result> {
	const rel = String(c.path ?? "");
	const base = c.source === "plan" ? await sessionLocalDir(h.sessionId) : c.source === "project" ? h.cwd : null;
	if (!base || !rel || path.isAbsolute(rel)) return { ok: false, error: "파일 경로가 올바르지 않습니다" };
	try {
		const realBase = await fs.realpath(base);
		const file = await fs.realpath(path.resolve(base, rel));
		if (!file.startsWith(realBase + path.sep)) return { ok: false, error: "허용되지 않은 경로입니다" };
		const st = await fs.stat(file);
		if (!st.isFile()) throw new Error();
		return { file, size: st.size, mtime: st.mtimeMs };
	} catch {
		return { ok: false, error: "파일을 찾을 수 없습니다", code: "not_found" };
	}
}

async function readFile(h: Host, c: Command): Promise<Result> {
	const r = await resolveFile(h, c);
	if ("ok" in r) return r;
	if (c.text !== true) return { ok: true, data: { size: r.size, mtime: r.mtime } };
	const bytes = new Uint8Array(await Bun.file(r.file).slice(0, TEXT_MAX_BYTES).arrayBuffer());
	if (bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0)) return { ok: true, data: { size: r.size, mtime: r.mtime, binary: true } };
	return { ok: true, data: { size: r.size, mtime: r.mtime, truncated: r.size > TEXT_MAX_BYTES, text: new TextDecoder().decode(bytes) } };
}

/** Answers with the size and the byte range, then posts that range to the dashboard in chunks. */
async function uploadFile(h: Host, c: Command): Promise<Result> {
	const uploadId = String(c.uploadId ?? "");
	if (!/^[0-9a-f-]{36}$/.test(uploadId)) return { ok: false, error: "업로드 ID가 올바르지 않습니다" };
	const r = await resolveFile(h, c);
	if ("ok" in r) return r;
	const start = typeof c.start === "number" && c.start >= 0 ? Math.floor(c.start) : 0;
	const end = Math.min(typeof c.end === "number" ? Math.floor(c.end) : r.size - 1, r.size - 1);
	if (r.size > 0 && start > end) return { ok: false, error: "요청한 범위가 파일 밖입니다" };
	void (async () => {
		for (let offset = start; offset <= end; offset += UPLOAD_CHUNK_BYTES) {
			const body = await Bun.file(r.file).slice(offset, Math.min(offset + UPLOAD_CHUNK_BYTES, end + 1)).arrayBuffer();
			const res = await fetch(`${SERVER}/node/upload/${uploadId}`, {
				method: "POST",
				headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/octet-stream", "X-Offset": String(offset) },
				body,
				signal: AbortSignal.timeout(120_000),
			}).catch(() => null);
			if (!res?.ok) return; // the viewer went away (410) or the dashboard is unreachable
		}
	})();
	return { ok: true, data: { total: r.size, start, end } };
}

/** Types `/rename <title>` into the session's TUI, like the dashboard does for its own sessions. */
async function renameSession(h: Host, title: string): Promise<Result> {
	if (!title || /[\r\n\t]/.test(title) || title.length > 120) return { ok: false, error: "제목이 올바르지 않습니다" };
	const panes = await run([TMUX, "list-panes", "-a", "-F", "#{pane_pid} #{pane_id}"]);
	const byPid = new Map(panes.stdout.split("\n").flatMap(l => {
		const m = /^(\d+) (%\d+)$/.exec(l);
		return m ? [[Number(m[1]), m[2]!] as const] : [];
	}));
	const ppids = await parentPids();
	let pane: string | undefined;
	for (let cur: number | undefined = h.pid, hop = 0; cur && cur > 1 && !pane && hop < 10; hop++) {
		pane = byPid.get(cur);
		cur = ppids.get(cur);
	}
	if (!pane) return { ok: false, error: "tmux 밖에서 실행 중이라 제목을 바꿀 수 없습니다" };
	await run([TMUX, "send-keys", "-t", pane, "-l", `/rename ${title}`]);
	await run([TMUX, "send-keys", "-t", pane, "Enter"]);
	return { ok: true };
}

// ---------- tasks: a server-side session hands work to this computer ----------

/**
 * One headless `omp -p` run per task, with computer control on (the overlay). Runs for the same
 * `key` (the calling session) continue one conversation in `tasks/<key>`, so follow-up tasks
 * remember what happened before; `fresh` starts it over.
 */
const TASKS_DIR = path.join(STATE_DIR, "tasks");
const TASK_DEFAULT_TIMEOUT_S = 20 * 60;
const TASK_OUTPUT_LIMIT = 30_000;

interface TaskUpdate {
	taskId: string;
	state: "done" | "failed" | "cancelled";
	output: string;
	error: string | null;
	/** Final screen, JPEG base64, so the caller sees what the task left behind. */
	image: string | null;
}

/** Task id -> its omp process; null while the run is still being set up. */
const runningTasks = new Map<string, Subprocess | null>();
const taskUpdates: TaskUpdate[] = [];

function startTask(c: Command): Result {
	const taskId = String(c.taskId ?? "");
	const prompt = typeof c.prompt === "string" ? c.prompt.trim() : "";
	const key = String(c.key ?? "default").replace(/[^\w-]/g, "").slice(0, 80) || "default";
	if (!/^[\w-]{8,64}$/.test(taskId) || !prompt) return { ok: false, error: "작업 내용이 없습니다" };
	const tkey = `task:${key}`;
	if (screenHolder()?.key === tkey || screenQueue.some(w => w.key === tkey)) {
		return { ok: false, error: "이 세션이 맡긴 원격 작업이 아직 끝나지 않았습니다. 끝난 뒤 다시 맡기세요" };
	}
	runningTasks.set(taskId, null); // listed as running from the very next sync on
	const start = () => void runTask(taskId, prompt, key, c);
	const wait = claimScreen(tkey, typeof c.owner === "string" && c.owner ? c.owner.slice(0, 120) : "다른 세션", "task");
	if (!wait) start();
	else {
		// Another session has the screen: this task waits its turn and starts by itself.
		screenQueue.find(w => w.key === tkey)!.task = { id: taskId, start, deadline: Date.now() + SCREEN_TASK_WAIT_MS };
		log(`작업 ${taskId}: ${screenUserName(wait.holder)}이(가) 화면을 쓰는 중이라 기다립니다 (${wait.position}번째)`);
	}
	return { ok: true };
}

/** Remote tasks waiting for the screen, and who has it: shown by the dashboard while they wait. */
function waitingTasks(): Record<string, { holder: string; position: number }> {
	const h = screenHolder();
	const out: Record<string, { holder: string; position: number }> = {};
	screenQueue.forEach((w, i) => {
		const ahead = h ?? (i > 0 ? { ...screenQueue[0]!, until: null } : null);
		if (w.task) out[w.task.id] = { holder: ahead ? screenUserName(ahead) : "다른 세션", position: i + 1 };
	});
	return out;
}

async function runTask(taskId: string, prompt: string, key: string, c: Command): Promise<void> {
	const dir = path.join(TASKS_DIR, key);
	const out: TaskUpdate = { taskId, state: "failed", output: "", error: null, image: null };
	try {
		if (c.fresh === true) await fs.rm(dir, { recursive: true, force: true });
		await fs.mkdir(dir, { recursive: true });
		const cwd = path.resolve(expandHome(typeof c.cwd === "string" && c.cwd ? c.cwd : "~"));
		const timeoutS = typeof c.timeoutSec === "number" && c.timeoutSec > 0 ? Math.min(c.timeoutSec, 3600) : TASK_DEFAULT_TIMEOUT_S;
		void wakeDisplay();
		const model = typeof c.model === "string" && c.model ? ["--model", c.model] : [];
		log(`작업 시작 ${taskId} (${key}): ${prompt.slice(0, 80)}`);
		if (!runningTasks.has(taskId)) throw new Error("시작 전에 취소되었습니다");
		// The remote agent cannot see or drive a locked screen: say so up front instead of letting it flounder.
		const note = (await screenLocked())
			? "\n\n(참고: 지금 이 Mac의 화면이 잠겨 있어 화면을 보거나 조작할 수 없습니다. 화면이 필요한 일이면 시도하지 말고 화면이 잠겨 있어 할 수 없다고 바로 답하세요. 사용자는 대시보드의 원격 컴퓨터 창에서 잠금을 풀 수 있습니다.)"
			: "";
		const proc = Bun.spawn([OMP, "-p", "--config", OVERLAY, "--session-dir", dir, "-c", ...model, prompt + note], {
			cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", env: { ...process.env, ...brokerEnv() },
		});
		runningTasks.set(taskId, proc);
		keepAwake(true);
		let timedOut = false;
		const timer = setTimeout(() => { timedOut = true; proc.kill(); }, timeoutS * 1000);
		const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
		clearTimeout(timer);
		const cancelled = !runningTasks.has(taskId);
		out.output = stdout.trim().slice(-TASK_OUTPUT_LIMIT);
		if (cancelled) out.state = "cancelled";
		else if (timedOut) out.error = `${Math.round(timeoutS / 60)}분 안에 끝나지 않아 중단했습니다`;
		else if (/API key environment variable|models\.yml/.test(stderr)) {
			out.error = "이 컴퓨터의 omp가 모델에 로그인되어 있지 않습니다. 이 컴퓨터의 터미널에서 `omp login anthropic`(또는 `omp login`)을 한 번 실행하세요";
		} else if (code !== 0) out.error = stderr.trim().split("\n").slice(-5).join("\n") || `omp 종료 코드 ${code}`;
		else out.state = "done";
		out.image = await screenshot(taskId);
	} catch (err) {
		out.error = err instanceof Error ? err.message : String(err);
	} finally {
		runningTasks.delete(taskId);
		releaseScreen(`task:${key}`);
	}
	log(`작업 ${out.state} ${taskId}${out.error ? `: ${out.error}` : ""}`);
	taskUpdates.push(out);
	wake?.();
}

function cancelTask(taskId: string): Result {
	if (!runningTasks.has(taskId)) return { ok: false, error: "실행 중인 작업이 아닙니다" };
	const waiting = screenQueue.findIndex(w => w.task?.id === taskId);
	if (waiting >= 0) {
		// Not started yet: nothing runs that would report it.
		screenQueue.splice(waiting, 1);
		runningTasks.delete(taskId);
		taskUpdates.push({ taskId, state: "cancelled", output: "", error: null, image: null });
		wake?.();
		return { ok: true };
	}
	const proc = runningTasks.get(taskId);
	runningTasks.delete(taskId); // marks it cancelled for runTask
	proc?.kill();
	return { ok: true };
}

/** The whole screen as a ≤1280px JPEG (`screencapture` needs the Screen Recording grant). */
async function screenshot(taskId: string): Promise<string | null> {
	if (!IS_MAC) return null;
	const file = path.join(os.tmpdir(), `omp-web-task-${taskId}.jpg`);
	try {
		if ((await run(["screencapture", "-x", "-t", "jpg", file])).code !== 0) return null;
		await run(["sips", "-Z", "1280", "-s", "formatOptions", "70", file, "--out", file]);
		return Buffer.from(await fs.readFile(file)).toString("base64");
	} catch {
		return null;
	} finally {
		await fs.rm(file, { force: true });
	}
}

// ---------- sync loop ----------

const results: ({ id: string } & Result)[] = [];
let wake: (() => void) | null = null;

async function main() {
	const id = await nodeId();
	const name = await computerName();
	ompVer = await ompVersion();
	let versionAt = Date.now();
	log(`omp-web 연결 시작: ${SERVER} (${name}, omp ${ompVer ?? "없음"}, 연결 프로그램 ${SELF_HASH.slice(0, 12)})`);
	let lastError = "";
	for (;;) {
		const sent = results.splice(0);
		const sentTasks = taskUpdates.splice(0);
		// Taken together with the reports: a task ending while the body is built must show up in one of them.
		const stillRunning = [...runningTasks.keys()];
		try {
			if (Date.now() - versionAt > 3_600_000 && update.state !== "updating") {
				ompVer = await ompVersion();
				versionAt = Date.now();
			}
			let hosts: Host[] = [];
			let hostsError: string | null = null;
			try {
				hosts = await listHosts();
			} catch (err) {
				hostsError = err instanceof Error ? err.message : String(err);
			}
			keepAwake(true); // re-held if caffeinate ever exits
			const locked = await screenLocked();
			// Dropping the hold on a lock reading would itself lock the Mac (the viewer leaving), and the
			// flag flickers around an unlock: the hold ends only by its time, "lock again" or a new unlock.
			if (unlockHold && !!locked !== unlockHold.lockedSeen) {
				unlockHold.lockedSeen = !!locked;
				log(locked ? "잠금 해제를 유지하는 중에 화면이 잠겼습니다 (연결은 유지)" : "화면이 다시 풀린 상태입니다");
			}
			const res = await fetch(`${SERVER}/node/sync`, {
				method: "POST",
				headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
				body: JSON.stringify({
					node: { id, name, platform: process.platform, arch: process.arch, hostname: os.hostname(),
						agentVersion: AGENT_VERSION, agentHash: SELF_HASH, managed: MANAGED, ompVersion: ompVer,
						permissions: await permissions(), locked, unlockedUntil: unlockHold?.until ?? null,
						screenUser: screenLease && screenHolder() && { label: screenLease.label, kind: screenLease.kind, waiting: screenQueue.length },
						hostsError, update, runtime: process.execPath },
					hosts,
					dirs: await suggestedDirs(hosts),
					results: sent,
					tasks: sentTasks,
					runningTasks: stillRunning,
					waitingTasks: waitingTasks(),
				}),
				signal: AbortSignal.timeout(15_000),
			});
			if (res.status === 401) throw new Error("대시보드가 토큰을 거부했습니다 (재발급되었다면 설치 명령을 다시 실행하세요)");
			if (!res.ok) throw new Error(`대시보드 응답 ${res.status}`);
			const { commands = [], target } = (await res.json()) as { commands?: Command[]; target?: Target };
			for (const c of commands) {
				void handle(c, hosts).then(r => {
					results.push({ id: c.id, ...r });
					wake?.();
				});
			}
			if (target) {
				broker = target.broker ?? null;
				followTarget(target);
				void syncExtensions(target.extensions);
				restartStaleWhenIdle(hosts, target.autoRestart, new Set(target.noAutoRestart ?? []));
				await selfUpdate(target.agentHash);
			}
			if (lastError) log("다시 연결되었습니다");
			lastError = "";
		} catch (err) {
			results.unshift(...sent); // deliver them on the next successful sync
			taskUpdates.unshift(...sentTasks);
			const msg = err instanceof Error ? err.message : String(err);
			if (msg !== lastError) log("동기화 실패:", msg);
			lastError = msg;
		}
		await Promise.race([sleep(lastError ? SYNC_MS * 5 : SYNC_MS), new Promise<void>(r => (wake = r))]);
		wake = null;
	}
}

process.on("SIGTERM", () => {
	keepAwake(false);
	process.exit(0);
});
await main();
