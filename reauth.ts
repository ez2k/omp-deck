import { Database } from "bun:sqlite";

interface Account {
	provider: string;
	email: string;
}

/** An identity can get a new org key on sign-in. Active logins win, then the
 * latest event per provider/email. Never expose stored credentials or errors. */
export function accountLogins(path: string): (Account & { expired: boolean })[] {
	const db = new Database(path, { readonly: true });
	try {
		const rows = db.query(`
			WITH logins AS (
				SELECT provider, substr(identity_key, 7, instr(identity_key || '|', '|') - 7) AS email,
				       disabled_cause IS NULL AS active, disabled_cause LIKE 'oauth refresh failed:%' AS expired,
				       updated_at, id
				FROM auth_credentials WHERE credential_type = 'oauth' AND identity_key LIKE 'email:%@%'
			), ranked AS (
				SELECT *, row_number() OVER (PARTITION BY provider, lower(email) ORDER BY active DESC, updated_at DESC, id DESC) AS rank
				FROM logins
			)
			SELECT provider, email, expired FROM ranked WHERE rank = 1 AND (active OR expired)
		`).all() as (Account & { expired: number | null })[];
		return rows.map(({ provider, email, expired }) => ({ provider, email, expired: !!expired }));
	} finally {
		db.close();
	}
}

const LOGIN_MS = 5 * 60_000;
const CLAUDE_CALLBACK = "http://localhost:54545/callback";

type ApprovalError = "format" | "wrong-login" | "missing-state" | "denied" | "not-waiting";

/** Accept omp's manual code forms as well as a loopback return address.
 * Never fetch a pasted URL. A redirect must include its state; a code alone
 * is usable only with the proof key held by the initiating CLI process. */
export function parseClaudeApproval(input: unknown, expected: string, hasPkce: boolean): { code: string } | ApprovalError {
	if (typeof input !== "string" || input.length > 8192 || !expected) return "format";
	const value = input.trim();
	let code = value;
	let state: string | null = null;
	const query = /^[?#]?(?:code|state|error)=/.test(value);
	const address = /^(?:https?:\/\/|localhost:|127\.0\.0\.1:|\[::1\]:)/i.test(value);
	if (address || query) {
		let params: URLSearchParams;
		if (address) {
			const url = URL.parse(/^https?:\/\//i.test(value) ? value : `http://${value}`);
			if (!url || url.username || url.password) return "format";
			const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
				url.port === "54545" && /^\/callback\/?$/.test(url.pathname);
			const hosted = ["https://platform.claude.com", "https://console.anthropic.com", "https://claude.ai"].includes(url.origin)
				&& url.pathname === "/oauth/code/callback";
			if (!loopback && !hosted) return "format";
			params = url.searchParams;
			if (url.hash) {
				const fragment = url.hash.slice(1);
				if (/^(?:code|state|error)=/.test(fragment)) {
					for (const [key, val] of new URLSearchParams(fragment)) params.append(key, val);
				} else params.append("state", fragment);
			}
		} else params = new URLSearchParams(value.replace(/^[?#]/, ""));
		if (params.getAll("code").length > 1 || params.getAll("state").length > 1) return "format";
		state = params.get("state");
		if (params.has("error")) return state === expected ? "denied" : "wrong-login";
		code = params.get("code") ?? "";
	}
	const hash = code.indexOf("#");
	if (hash !== -1) {
		const embedded = code.slice(hash + 1);
		if (embedded !== expected) return "wrong-login";
		state ??= embedded;
		code = code.slice(0, hash);
	}
	if (state !== null && state !== expected) return "wrong-login";
	if (!code || !/^[\w~-]+={0,2}$/.test(code) || code.startsWith("sk-") || code === expected) return "format";
	if (!state) {
		if (address || query || !hasPkce) return "missing-state";
		if (code.length < 16) return "format";
	}
	return { code };
}

type Status = "starting" | "waiting" | "verifying" | "success" | "mismatch" | "failed" | "expired";

/** One interactive login at a time. Only the initiating dashboard gets the
 * random handle. The CLI owns PKCE, token exchange, persistence and discovery. */
export class Reauth {
	readonly id = crypto.randomUUID();
	status: Status = "starting";
	#url = "";
	#deviceCode = "";
	#proc;
	#timer;

	constructor(omp: string, readonly account: Account, onStored: () => boolean) {
		const login = account.provider === "anthropic" ? "anthropic" : "openai-codex-device";
		this.#proc = Bun.spawn([omp, "login", login], {
			stdin: "pipe", stdout: "pipe", stderr: "ignore",
			env: { ...process.env, NO_COLOR: "1", PI_ANTHROPIC_OAUTH_CALLBACK_PORT: "54545" },
		});
		this.#timer = setTimeout(() => this.stop("expired"), LOGIN_MS);
		void this.#run(onStored);
	}

	get pending() {
		return this.status === "starting" || this.status === "waiting" || this.status === "verifying";
	}

	view() {
		return { id: this.id, status: this.status, ...(this.status === "waiting" ? { url: this.#url, deviceCode: this.#deviceCode } : {}) };
	}

	stop(status: "failed" | "expired" = "failed") {
		if (!this.pending) return;
		this.status = status;
		this.#proc.kill();
	}

	async #run(onStored: () => boolean) {
		try {
			let output = "";
			const decoder = new TextDecoder();
			for await (const chunk of this.#proc.stdout) {
				if (this.status !== "starting") continue;
				output += decoder.decode(chunk, { stream: true });
				if (output.length > 16384) return this.stop();
				const link = /Open this URL in your browser:\s*(https:\/\/\S+)\r?\n/.exec(output)?.[1];
				if (!link) continue;
				const url = new URL(link);
				if (this.account.provider === "anthropic") {
					if (url.origin !== "https://claude.ai" || url.pathname !== "/oauth/authorize" ||
						url.searchParams.get("redirect_uri") !== CLAUDE_CALLBACK || !url.searchParams.get("state")) return this.stop();
				} else {
					if (link !== "https://auth.openai.com/codex/device") return this.stop();
					const code = /Enter code: ([A-Za-z0-9-]+)\r?\n/.exec(output)?.[1];
					if (!code) continue;
					this.#deviceCode = code;
				}
				this.#url = link;
				output = "";
				this.status = "waiting";
			}
			const exit = await this.#proc.exited;
			if (this.pending) this.status = exit !== 0 ? "failed" : onStored() ? "success" : "mismatch";
		} catch {
			this.stop();
		} finally {
			clearTimeout(this.#timer);
			this.#url = this.#deviceCode = "";
			await this.#proc.stdin.end();
		}
	}

	/** Only the fixed local CLI listener receives the approval. */
	async complete(value: unknown): Promise<ApprovalError | null> {
		if (this.status !== "waiting" || this.account.provider !== "anthropic") return "not-waiting";
		const params = new URL(this.#url).searchParams;
		const state = params.get("state")!;
		const result = parseClaudeApproval(value, state, !!params.get("code_challenge") && params.get("code_challenge_method") === "S256");
		if (typeof result === "string") return result;
		const { code } = result;
		this.status = "verifying";
		try {
			const response = await fetch(`http://127.0.0.1:54545/callback?${new URLSearchParams({ code, state })}`, {
				redirect: "error", signal: AbortSignal.timeout(5000),
			});
			await response.body?.cancel();
			if (!response.ok) this.stop();
		} catch {
			this.stop();
		}
		return null;
	}
}
