/**
 * omp's auth-broker on loopback, so sessions the dashboard starts on remote computers use this
 * server's logins: one copy of each OAuth login, refreshed in one place (two machines holding the
 * same refresh token would invalidate each other). Agents reach it through
 * `/node/broker/<key>/…` (see nodes.ts); the broker's own bearer token is still required.
 */
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const PORT = Number(process.env.OMP_WEB_BROKER_PORT || 7473);
const TOKEN_FILE = path.join(os.homedir(), ".omp", "auth-broker.token");
const RESTART_MS = 10_000;

let child: Bun.Subprocess | null = null;
let ompBin = "";

/** Runs `omp auth-broker serve` on 127.0.0.1 and keeps it running; it stops with omp-web. */
export function startBroker(bin: string): void {
	ompBin = bin;
	const launch = () => {
		const proc = Bun.spawn([ompBin, "auth-broker", "serve", `--bind=127.0.0.1:${PORT}`], { stdout: "ignore", stderr: "ignore" });
		child = proc;
		void proc.exited.then(code => {
			if (child !== proc) return;
			child = null;
			console.error(`[auth-broker] 종료됨 (코드 ${code}), ${RESTART_MS / 1000}초 뒤 다시 시작합니다`);
			setTimeout(launch, RESTART_MS);
		});
	};
	launch();
	// systemd stops only omp-web itself (KillMode=process keeps the tmux sessions): take the broker along.
	const stop = () => {
		const proc = child;
		child = null;
		proc?.kill();
	};
	process.on("exit", stop);
	for (const signal of ["SIGTERM", "SIGINT"] as const) {
		process.on(signal, () => {
			stop();
			process.exit(0);
		});
	}
}

/** The broker's bearer token (created by omp on first use). */
export async function brokerToken(): Promise<string | null> {
	try {
		const token = (await fs.readFile(TOKEN_FILE, "utf8")).trim();
		if (token) return token;
	} catch {}
	if (!ompBin) return null;
	const proc = Bun.spawn([ompBin, "auth-broker", "token"], { stdout: "ignore", stderr: "ignore" });
	await proc.exited;
	return (await fs.readFile(TOKEN_FILE, "utf8").catch(() => "")).trim() || null;
}

/** Path key for `/node/broker/<key>`: derived from the node token, so the token itself never shows up in a URL. */
export function brokerPathKey(nodeToken: string): string {
	return crypto.createHmac("sha256", nodeToken).update("omp-web auth-broker").digest("base64url").slice(0, 32);
}

const HOP_HEADERS = ["host", "connection", "accept-encoding", "content-length", "transfer-encoding"];

/** Forwards one broker request (`rest` = `/v1/…`); streams the response (snapshot updates are SSE). */
export async function proxyBroker(req: Request, rest: string, search: string): Promise<Response> {
	const headers = new Headers(req.headers);
	for (const h of HOP_HEADERS) headers.delete(h);
	const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
	let upstream: Response;
	try {
		upstream = await fetch(`http://127.0.0.1:${PORT}${rest}${search}`, { method: req.method, headers, body, signal: req.signal, redirect: "manual" });
	} catch {
		return Response.json({ error: "auth-broker에 연결할 수 없습니다" }, { status: 502 });
	}
	const out = new Headers(upstream.headers);
	// fetch already decoded the body; a reverse proxy (nginx) must not buffer the event stream.
	out.delete("content-encoding");
	out.delete("content-length");
	out.set("X-Accel-Buffering", "no");
	return new Response(upstream.body, { status: upstream.status, headers: out });
}
