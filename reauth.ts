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

	/** A remote browser cannot reach omp's localhost callback. Accept only the
	 * matching return URL and send just its code and state to the fixed listener. */
	async complete(value: unknown): Promise<boolean> {
		if (this.status !== "waiting" || this.account.provider !== "anthropic" || typeof value !== "string" || value.length > 8192) return false;
		const returned = URL.parse(value);
		if (!returned || returned.origin + returned.pathname !== CLAUDE_CALLBACK || returned.username || returned.password) return false;
		const code = returned.searchParams.get("code");
		const state = returned.searchParams.get("state");
		if (!code || !state || state !== new URL(this.#url).searchParams.get("state")) return false;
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
		return true;
	}
}
