import { expect, test } from "bun:test";
import { parseClaudeApproval } from "./reauth";

const code = "example-authorization-code";
const state = "current-attempt";
const callback = "http://localhost:54545/callback";

test("Claude manual codes and mobile return addresses select the same approval", () => {
	for (const input of [
		code, ` ${code}#${state}\n`, `?code=${code}&state=${state}`,
		`${callback}?state=${state}&code=${code}`, `localhost:54545/callback?code=${code}#${state}`,
		`http://127.0.0.1:54545/callback?code=${code}%23${state}`,
		`https://platform.claude.com/oauth/code/callback?code=${code}&state=${state}`,
	]) expect(parseClaudeApproval(input, state, true)).toEqual({ code });
});

test("an old approval cannot be paired with the current login", () => {
	for (const input of [`${code}#old`, `${callback}?code=${code}&state=old`, `${callback}?code=${code}%23old&state=${state}`]) {
		expect(parseClaudeApproval(input, state, true)).toBe("wrong-login");
	}
	expect(parseClaudeApproval(`${callback}?code=${code}`, state, true)).toBe("missing-state");
	expect(parseClaudeApproval(code, state, false)).toBe("missing-state");
});

test("distinguishes consent denial from a login link or malformed return address", () => {
	expect(parseClaudeApproval(`${callback}?error=access_denied&state=${state}`, state, true)).toBe("denied");
	for (const input of ["", "https://claude.ai/oauth/authorize", `https://example.org/callback?code=${code}&state=${state}`,
		`${callback}?code=${code}&state=${state}&state=old`, `${callback}?code=&state=${state}`]) {
		expect(parseClaudeApproval(input, state, true)).toBe("format");
	}
});
