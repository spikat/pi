import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { fileURLToPath } from "node:url";
const fixture = fileURLToPath(new URL("./fixtures/pi.mjs", import.meta.url));
const jiti = createJiti(import.meta.url, { alias: { "@earendil-works/pi-coding-agent": fixture, "@earendil-works/pi-tui": fixture } });
const { loadCommentThreads, currentGitLogin, parseAssessment, publishCommentAction, chooseCommentActions, checkPrompt, hasMatchingReply, RESOLVE, REPLY, REOPEN_REPLY, LEAVE } = await jiti.import("../comments.ts");
const pr = { owner: "Example", repo: "repo", number: 42, cwd: "/tmp", head: "a".repeat(40), base: "b".repeat(40), url: "https://github.com/Example/repo/pull/42" };
function node(id, author = "Test") {
	return { id, body: "Concern", url: `https://github.com/comment/${id}`, createdAt: "2026-01-01", updatedAt: "2026-01-01", author: { login: author }, commit: { oid: "current" }, originalCommit: { oid: "original" } };
}
function page(nodes, cursor = null) { return { nodes, pageInfo: { hasNextPage: !!cursor, endCursor: cursor } }; }
function runner(handler) {
	const calls = [];
	const run = async (command, args, cwd, input) => {
		const call = { command, args, cwd, input: input ? JSON.parse(input) : undefined };
		calls.push(call);
		return JSON.stringify(await handler(call));
	};
	return { run, calls };
}

test("loads all inline review thread and reply pages only, ignoring general reviews and issue comments", async () => {
	const { run, calls } = runner(({ args, input }) => {
		if (args.includes("graphql")) {
			if (input.variables.id) return { data: { node: { comments: page([node("reply", "Other"), { ...node("pending-reply", "Other"), state: "PENDING" }]) } } };
			if (input.variables.cursor) return { data: { repository: { pullRequest: { reviewThreads: page([{ id: "T2", isResolved: true, path: "other.go", line: 9, comments: page([node("second")]) }]) } } } };
			return { data: { repository: { pullRequest: { reviewThreads: page([{ id: "T1", isResolved: false, path: "file.go", line: 3, comments: page([node("first")], "reply-cursor") }], "thread-cursor") } } } };
		}
		throw new Error(`Unexpected non-GraphQL endpoint: ${args.join(" ")}`);
	});
	const threads = await loadCommentThreads(run, pr);
	assert.equal(threads.length, 2);
	assert.ok(threads.every((thread) => thread.kind === "inline"));
	assert.equal(threads[0].comments.length, 2);
	assert.equal(threads[0].comments[0].commit, "original");
	assert.equal(threads[1].resolved, true);
	assert.equal(calls.filter(({ args }) => args.includes("graphql")).length, 3);
	assert.ok(calls.every(({ args }) => !args.some((arg) => arg.includes("/reviews?") || arg.includes("/comments?"))));
});

test("checkPrompt focuses on inline review threads without general comment instructions", () => {
	const thread = { id: "T1", kind: "inline", resolved: false, path: "file.go", line: 3, comments: [node("c1")] };
	const prompt = checkPrompt(pr, thread, [thread], 0, 1);
	assert.match(prompt, /Inline review thread to assess/);
	assert.ok(!prompt.includes("For general comments"));
	assert.ok(!prompt.includes("General PR discussion context"));
});

test("GraphQL partial errors fail closed rather than silently skipping comments", async () => {
	const { run } = runner(() => ({ data: {}, errors: [{ message: "Permission denied" }] }));
	await assert.rejects(loadCommentThreads(run, pr), /Permission denied/);
});

for (const mode of ["public", "private", "noreply", "search", "unmapped"]) {
	test(`Just me prefers Git email mapping via ${mode}, then falls back to gh auth status`, async () => {
		const run = async (command, args) => {
			if (command === "git") {
				if (args[1] === "github.user") throw new Error("unset");
				return mode === "noreply" ? "123+Local@users.noreply.github.com" : "local@example.com";
			}
			if (args[0] === "auth") {
				assert.equal(mode, "unmapped", "A successful Git email mapping must take priority");
				assert.deepEqual(args, ["auth", "status", "--active", "--hostname", "github.com", "--json", "hosts", "--jq", '.hosts["github.com"] | map({login,active,state})']);
				return JSON.stringify([{ login: "ActiveAccount", active: true, state: "success" }]);
			}
			const endpoint = args[3];
			if (endpoint === "user") return JSON.stringify({ login: "Authenticated", email: mode === "public" ? "local@example.com" : "other@example.com" });
			if (endpoint === "user/emails") return JSON.stringify(mode === "private" ? [{ verified: true, email: "LOCAL@example.com" }] : []);
			if (endpoint === "users/local") return JSON.stringify({ login: "Local" });
			if (endpoint.startsWith("search/users")) return JSON.stringify(mode === "search" ? { total_count: 1, items: [{ login: "Local" }] } : { total_count: 0 });
			throw new Error(`Unexpected endpoint ${endpoint}`);
		};
		assert.equal(await currentGitLogin(run, pr), mode === "unmapped" ? "ActiveAccount" : ["public", "private"].includes(mode) ? "Authenticated" : "Local");
	});
}

for (const reason of ["missing email", "private email", "API failure", "ambiguous email search"]) {
	test(`gh auth status recovers identity with ${reason} and multiple configured accounts`, async () => {
		const calls = [];
		const run = async (command, args) => {
			calls.push({ command, args });
			if (command === "git") {
				if (args[1] === "github.user" || reason === "missing email") throw new Error("unset");
				return "private@example.com";
			}
			if (args[0] === "auth") return JSON.stringify([
				{ login: "Inactive", active: false, state: "success" },
				{ login: "Active", active: true, state: "success" },
			]);
			if (reason === "API failure") throw new Error("Identity API unavailable");
			if (args[3] === "user") return JSON.stringify({ login: "Active", email: null });
			if (args[3] === "user/emails") throw new Error("No private email scope");
			return JSON.stringify({ total_count: reason === "ambiguous email search" ? 2 : 0, items: [{ login: "WrongAccount" }] });
		};
		assert.equal(await currentGitLogin(run, pr), "Active");
		assert.ok(calls.some(({ args }) => args[0] === "auth" && args[1] === "status"));
		assert.ok(calls.every(({ args }) => !args.includes("--show-token")));
		if (reason === "missing email") assert.ok(!calls.some(({ args }) => args[0] === "api"));
	});
}

for (const [name, result] of [
	["no account", []], ["inactive only", [{ login: "Inactive", active: false, state: "success" }]],
	["failed authentication", [{ login: "Expired", active: true, state: "error" }]],
	["multiple active accounts", [{ login: "One", active: true, state: "success" }, { login: "Two", active: true, state: "success" }]],
	["missing health status", [{ login: "Unknown", active: true }]], ["malformed JSON", "invalid-json"],
	["invalid login", [{ login: "not a login", active: true, state: "success" }]], ["command failure", null],
]) {
	test(`gh auth status rejects ${name} with an actionable error and no authentication output`, async () => {
		const run = async (command) => {
			if (command === "git") throw new Error("unset");
			if (result === null) throw new Error("Sensitive authentication output must not be shown");
			return typeof result === "string" ? result : JSON.stringify(result);
		};
		await assert.rejects(currentGitLogin(run, pr), (error) => {
			assert.match(error.message, /gh auth login --hostname github.com/);
			assert.ok(!error.message.includes("Sensitive authentication output"));
			return true;
		});
	});
}

test("an explicit github.user overrides the authenticated account", async () => {
	const run = async (command, args) => {
		if (command === "git") { assert.equal(args[1], "github.user"); return "Explicit"; }
		assert.equal(args[0], "api", "Must not invoke gh auth status for an explicit identity");
		assert.equal(args[3], "users/Explicit");
		return JSON.stringify({ login: "Explicit" });
	};
	assert.equal(await currentGitLogin(run, pr), "Explicit");
});

test("publishCommentAction tracks partial progress and retries without duplicating replies", async () => {
	let unresolveCalls = 0;
	const { run, calls } = runner(({ input }) => {
		if (input.query.includes("unresolveReviewThread") && ++unresolveCalls === 1) {
			throw new Error("transient unresolve error");
		}
		return { data: { success: true } };
	});
	const thread = { id: "T1", kind: "inline", resolved: true, comments: [] };
	const progress = { replySent: false, stateUpdated: false };
	await assert.rejects(
		publishCommentAction(run, pr, { thread, action: "reopen-reply", body: "Still not fixed" }, progress, { maxAttempts: 1 }),
		/transient unresolve error/,
	);
	assert.equal(progress.replySent, true);
	assert.equal(progress.stateUpdated, false);
	await publishCommentAction(run, pr, { thread, action: "reopen-reply", body: "Still not fixed" }, progress, { maxAttempts: 2, delayMs: 0 });
	assert.equal(progress.stateUpdated, true);
	assert.equal(calls.filter(({ input }) => input.query.includes("addPullRequestReviewThreadReply")).length, 1, "Reply must not be duplicated on retry");
	assert.equal(calls.filter(({ input }) => input.query.includes("unresolveReviewThread")).length, 2);
});

test("hasMatchingReply detects a newly landed reply without matching pre-existing comments", () => {
	const original = { id: "T1", kind: "inline", resolved: false, comments: [{ id: "C1", body: "Same text" }] };
	const unchanged = { ...original, comments: [{ id: "C1", body: "Same text" }] };
	const withNewReply = { ...original, comments: [{ id: "C1", body: "Same text" }, { id: "C2", body: "  Same text  " }] };
	assert.equal(hasMatchingReply(original, unchanged, "Same text"), false);
	assert.equal(hasMatchingReply(original, withNewReply, "Same text"), true);
});

test("resolve/unresolve uses the thread id, and reply success precedes reopening", async () => {
	const { run, calls } = runner(() => ({ data: { success: true } }));
	const thread = { id: "T1", kind: "inline", resolved: true, comments: [] };
	await publishCommentAction(run, pr, { thread, action: "reopen-reply", body: "Still not fixed" });
	assert.match(calls[0].input.query, /addPullRequestReviewThreadReply/);
	assert.match(calls[1].input.query, /unresolveReviewThread/);
	assert.equal(calls[1].input.variables.id, "T1");
});

for (const [status, resolved, reply, expected] of [
	["fixed", false, "", RESOLVE], ["fixed", true, "", LEAVE], ["discussion", false, "Draft", REPLY],
	["partial", true, "Draft", REOPEN_REPLY], ["pending", false, "", LEAVE], ["discussion", true, "", LEAVE],
]) {
	test(`recommended default for ${status}, resolved=${resolved}, draft=${!!reply}`, async () => {
		const thread = { id: "T1", kind: "inline", resolved, comments: [] };
		const ui = { isDisposed: false, decide: async (_ctx, dialog) => { assert.equal(dialog.options[0], expected); return LEAVE; } };
		assert.deepEqual(await chooseCommentActions({}, ui, [thread], [{ status, evidence: "Inspected", reply }]), []);
	});
}

test("parseAssessment extracts JSON when reply and evidence contain triple-backtick code blocks", () => {
	const thread = { id: "T1", kind: "inline", resolved: false, comments: [] };
	const expected = {
		threadId: "T1",
		status: "discussion",
		evidence: "file.go:12 still uses:\n```go\nfunc parse(s string) int {\n\treturn len(s)\n}\n```\ninstead of validating bounds.",
		reply: "Could we update this to:\n```go\nfunc parse(s string) (int, error) {\n\tif s == \"\" {\n\t\treturn 0, ErrEmpty\n\t}\n\treturn len(s), nil\n}\n```\nOr keep a fallback:\n```\nparse(defaultInput)\n```",
	};
	const response = `\`\`\`json\n${JSON.stringify(expected, null, 2)}\n\`\`\``;
	assert.deepEqual(parseAssessment(response, thread), expected);

	const crlfWithSpaces = `  \`\`\`JSON  \r\n${JSON.stringify(expected, null, 2).replace(/\n/g, "\r\n")}\r\n  \`\`\`  \r\n`;
	assert.deepEqual(parseAssessment(crlfWithSpaces, thread), expected);

	const fourBackticks = `\`\`\`\`json\n${JSON.stringify(expected, null, 2)}\n\`\`\`\``;
	assert.deepEqual(parseAssessment(fourBackticks, thread), expected);

	const tildeFence = `~~~json\n${JSON.stringify(expected, null, 2)}\n~~~`;
	assert.deepEqual(parseAssessment(tildeFence, thread), expected);
});

test("parseAssessment handles PR summary with code fences and earlier json blocks before the assessment", () => {
	const thread = { id: "T2", kind: "inline", resolved: false, comments: [] };
	const expected = {
		threadId: "T2",
		status: "partial",
		evidence: "Checked commit head:\n```go\nreturn nil\n```",
		reply: "Suggested fix:\n```go\nreturn fmt.Errorf(\"invalid\")\n```",
	};
	const response = [
		"## PR summary",
		"```go``` snippets are updated in the parser.",
		"",
		"```go",
		"func example() {}",
		"```",
		"",
		"Example config mentioned in the PR:",
		"```json",
		'{"timeout": 30, "nested": {"enabled": true}}',
		"```",
		"",
		"````markdown",
		"```json",
		'{"not": "an assessment"}',
		"```",
		"````",
		"",
		"```json",
		JSON.stringify(expected, null, 2),
		"```",
	].join("\n");
	assert.deepEqual(parseAssessment(response, thread), expected);
});

test("parseAssessment accepts raw JSON without a code fence, including embedded backticks and CRLF", () => {
	const thread = { id: "T3", kind: "inline", resolved: false, comments: [] };
	const expected = {
		threadId: "T3",
		status: "fixed",
		evidence: "Verified snippet:\n```json\n{\"ok\":true}\n```\nand:\n```go\nreturn ok\n```",
		reply: "",
	};
	const raw = `  \r\n${JSON.stringify(expected, null, 2).replace(/\n/g, "\r\n")}\r\n  `;
	assert.deepEqual(parseAssessment(raw, thread), expected);
});

for (const [name, text, pattern] of [
	["malformed JSON inside fence", "```json\n{\"threadId\":\"T1\",\"status\":\"fixed\"\n```", SyntaxError],
	["unclosed json fence", "```json\n{\"threadId\":\"T1\",\"status\":\"fixed\",\"evidence\":\"ok\",\"reply\":\"\"}", /Invalid comment assessment/],
	["unclosed trailing json fence after earlier valid json in summary",
		"## PR summary\n```json\n{\"threadId\":\"T1\",\"status\":\"fixed\",\"evidence\":\"quoted\",\"reply\":\"\"}\n```\n\n```json\n{\"threadId\":\"T1\",\"status\":\"partial\",\"evidence\":\"truncated",
		/Invalid comment assessment/],
	["null JSON value", "```json\nnull\n```", /Invalid comment assessment/],
	["array JSON value", "```json\n[]\n```", /Invalid comment assessment/],
	["mismatched threadId", "```json\n{\"threadId\":\"OTHER\",\"status\":\"fixed\",\"evidence\":\"ok\",\"reply\":\"\"}\n```", /Invalid comment assessment/],
	["invalid status", "```json\n{\"threadId\":\"T1\",\"status\":\"resolved\",\"evidence\":\"ok\",\"reply\":\"\"}\n```", /Invalid comment assessment/],
	["blank evidence", "```json\n{\"threadId\":\"T1\",\"status\":\"fixed\",\"evidence\":\"   \",\"reply\":\"\"}\n```", /Invalid comment assessment/],
	["non-string reply", "```json\n{\"threadId\":\"T1\",\"status\":\"fixed\",\"evidence\":\"ok\",\"reply\":null}\n```", /Invalid comment assessment/],
	["prose without json fence", "## PR summary\n```go\nfunc f() {}\n```\nNo assessment provided.", SyntaxError],
]) {
	test(`parseAssessment rejects ${name}`, () => {
		const thread = { id: "T1", kind: "inline", resolved: false, comments: [] };
		assert.throws(() => parseAssessment(text, thread), pattern);
	});
}
