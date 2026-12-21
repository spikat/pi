import assert from "node:assert/strict";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { writeCacheFileAtomic } from "../cache.js";
import { createTokenCacheExtension } from "../index.js";
import { envVarForCommandKey, hashCommand } from "../models-config.js";

type Handler = (event: any, ctx?: any) => any;
type Command = { handler: (args: string, ctx: any) => Promise<void> };

function makeJwt(exp: number, tag = "v1"): string {
	const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
	const body = Buffer.from(JSON.stringify({ exp, tag })).toString("base64url");
	return `${header}.${body}.sig`;
}

function createHarness(opts: {
	modelsJsonPath: string;
	cacheDir: string;
	nowSec: () => number;
	executor: (command: string) => Promise<{ stdout: string; stderr: string; exitCode: number }>;
	backgroundCheckIntervalMs?: number;
	failureCooldownMs?: number;
}) {
	const handlers = new Map<string, Handler>();
	const registered = new Map<string, { apiKey?: string }>();
	const unregistered: string[] = [];
	const notifications: Array<{ message: string; level: string }> = [];
	const targetEnv: NodeJS.ProcessEnv = {};
	let command: Command | undefined;

	const ext = createTokenCacheExtension({
		modelsJsonPath: opts.modelsJsonPath,
		cacheDir: opts.cacheDir,
		nowSec: opts.nowSec,
		executor: (cmd) => opts.executor(cmd),
		backgroundCheckIntervalMs: opts.backgroundCheckIntervalMs ?? 0,
		failureCooldownMs: opts.failureCooldownMs,
		targetEnv,
	});

	ext({
		on(event: string, handler: Handler) {
			handlers.set(event, handler);
		},
		registerProvider(name: string, config: { apiKey?: string }) {
			registered.set(name, config);
		},
		unregisterProvider(name: string) {
			registered.delete(name);
			unregistered.push(name);
		},
		registerCommand(name: string, registeredCmd: Command) {
			assert.equal(name, "token-cache");
			command = registeredCmd;
		},
	} as any);

	return {
		handlers,
		registered,
		unregistered,
		notifications,
		targetEnv,
		command: command!,
		makeCtx(provider?: string) {
			return {
				model: provider ? { provider, id: "test-model" } : undefined,
				ui: {
					notify(message: string, level: string) {
						notifications.push({ message, level });
					},
				},
			};
		},
	};
}

test("warm cache overlays all matching providers synchronously on extension load", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-token-cache-ext-"));
	const modelsPath = join(dir, "models.json");
	const cacheDir = join(dir, "cache");
	try {
		const now = 1_700_000_000;
		const cmd = "my-auth-cli token";
		const key = hashCommand(cmd);
		const envVar = envVarForCommandKey(key);
		const jwt = makeJwt(now + 6 * 3600);

		writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					"gw-openai": { apiKey: `!${cmd}` },
					"gw-google": { apiKey: `!${cmd}` },
					"local-ollama": { apiKey: "ollama" },
				},
			}),
			"utf8",
		);
		writeCacheFileAtomic(cacheDir, key, {
			token: jwt,
			kind: "jwt",
			expiresAt: now + 6 * 3600,
			refreshAt: now + 6 * 3600 - 300,
		});

		let execCalls = 0;
		const h = createHarness({
			modelsJsonPath: modelsPath,
			cacheDir,
			nowSec: () => now,
			executor: async () => {
				execCalls++;
				return { stdout: jwt, stderr: "", exitCode: 0 };
			},
		});

		// Immediately overlaid on load without running the command.
		assert.equal(execCalls, 0);
		assert.equal(h.targetEnv[envVar], jwt);
		assert.deepEqual(h.registered.get("gw-openai"), { apiKey: `$${envVar}` });
		assert.deepEqual(h.registered.get("gw-google"), { apiKey: `$${envVar}` });
		assert.equal(h.registered.has("local-ollama"), false);

		// Calling before_agent_start and context uses cached token with zero command executions.
		await h.handlers.get("before_agent_start")!({}, h.makeCtx("gw-google"));
		await h.handlers.get("context")!({}, h.makeCtx("gw-openai"));
		assert.equal(execCalls, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("cold cache stays unregistered until async refresh succeeds, then overlays and survives models.json updates", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-token-cache-ext-"));
	const modelsPath = join(dir, "models.json");
	const cacheDir = join(dir, "cache");
	try {
		const now = 1_700_000_000;
		const cmd = "my-auth-cli token";
		const key = hashCommand(cmd);
		const envVar = envVarForCommandKey(key);
		let execCalls = 0;

		writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					"gw-openai": { apiKey: `!${cmd}` },
				},
			}),
			"utf8",
		);

		const h = createHarness({
			modelsJsonPath: modelsPath,
			cacheDir,
			nowSec: () => now,
			executor: async () => {
				execCalls++;
				return { stdout: makeJwt(now + 6 * 3600, `call-${execCalls}`), stderr: "", exitCode: 0 };
			},
		});

		// Cold start: provider is NOT overlaid yet so Pi's checkAuth still sees models.json's !command.
		assert.equal(h.registered.size, 0);
		assert.equal(h.targetEnv[envVar], undefined);

		// First prompt triggers async fetch & registers overlay.
		await h.handlers.get("before_agent_start")!({}, h.makeCtx("gw-openai"));
		assert.equal(execCalls, 1);
		assert.deepEqual(h.registered.get("gw-openai"), { apiKey: `$${envVar}` });
		assert.ok(h.targetEnv[envVar]);

		// Simulate /refresh-models rewriting models.json and adding a new provider sharing the same !command.
		writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					"gw-openai": { apiKey: `!${cmd}` },
					"gw-anthropic": { apiKey: `!${cmd}` },
				},
			}),
			"utf8",
		);
		const future = new Date(Date.now() + 5_000);
		utimesSync(modelsPath, future, future);

		await h.handlers.get("before_agent_start")!({}, h.makeCtx("gw-anthropic"));
		assert.equal(execCalls, 1, "new provider reuses cached token without re-running command");
		assert.deepEqual(h.registered.get("gw-anthropic"), { apiKey: `$${envVar}` });

		// /token-cache status, refresh, clear
		await h.command.handler("status", h.makeCtx("gw-openai"));
		assert.match(h.notifications.at(-1)!.message, /gw-anthropic, gw-openai \(active\)/);

		await h.command.handler("refresh", h.makeCtx("gw-openai"));
		assert.equal(execCalls, 2);

		await h.command.handler("clear", h.makeCtx("gw-openai"));
		assert.equal(h.targetEnv[envVar], undefined);
		assert.equal(h.registered.size, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("expired overlay is cleared on failure, back-to-back hooks deduplicate errors, and manual refresh recovers", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-token-cache-ext-"));
	const modelsPath = join(dir, "models.json");
	const cacheDir = join(dir, "cache");
	try {
		let now = 1_700_000_000;
		const cmd = "my-auth-cli token";
		const key = hashCommand(cmd);
		const envVar = envVarForCommandKey(key);
		let execCalls = 0;
		let shouldFail = false;

		writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					"gw-openai": { apiKey: `!${cmd}` },
				},
			}),
			"utf8",
		);

		const h = createHarness({
			modelsJsonPath: modelsPath,
			cacheDir,
			nowSec: () => now,
			failureCooldownMs: 10_000,
			executor: async () => {
				execCalls++;
				if (shouldFail) throw new Error("Token command timed out after 30000ms");
				return { stdout: makeJwt(now + 3600, `call-${execCalls}`), stderr: "", exitCode: 0 };
			},
		});

		await h.handlers.get("before_agent_start")!({}, h.makeCtx("gw-openai"));
		assert.equal(execCalls, 1);
		assert.equal(h.registered.has("gw-openai"), true);
		assert.ok(h.targetEnv[envVar]);

		// Expire the token and fail refresh: before_agent_start + context should only run executor once
		// and emit a single warning while clearing the expired overlay.
		now += 4000;
		shouldFail = true;
		const ctx = h.makeCtx("gw-openai");
		await h.handlers.get("before_agent_start")!({}, ctx);
		await h.handlers.get("context")!({}, ctx);

		assert.equal(execCalls, 2);
		assert.equal(h.registered.has("gw-openai"), false, "expired overlay must be unregistered");
		assert.equal(h.targetEnv[envVar], undefined, "expired env var must be cleared");
		const warnings = h.notifications.filter((n) => n.level === "warning");
		assert.equal(warnings.length, 1, "back-to-back hooks should not spam duplicate warnings");
		assert.match(warnings[0].message, /Token command timed out after 30000ms/);

		// Manual /token-cache refresh bypasses cooldown and restores the overlay once auth works again.
		shouldFail = false;
		await h.command.handler("refresh", ctx);
		assert.equal(execCalls, 3);
		assert.equal(h.registered.has("gw-openai"), true);
		assert.ok(h.targetEnv[envVar]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("background timer only proactively refreshes still-valid tokens, not already-expired tokens", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-token-cache-ext-"));
	const modelsPath = join(dir, "models.json");
	const cacheDir = join(dir, "cache");
	try {
		const now = 1_700_000_000;
		const cmd = "my-auth-cli token";
		let execCalls = 0;

		writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					"gw-openai": { apiKey: `!${cmd}` },
				},
			}),
			"utf8",
		);

		const h = createHarness({
			modelsJsonPath: modelsPath,
			cacheDir,
			nowSec: () => now,
			backgroundCheckIntervalMs: 30,
			failureCooldownMs: 0,
			executor: async () => {
				execCalls++;
				throw new Error("VPN disconnected");
			},
		});

		try {
			// session_start warms once; subsequent background timer ticks must NOT hammer an expired/cold token.
			h.handlers.get("session_start")!({}, h.makeCtx("gw-openai"));
			await new Promise((r) => setTimeout(r, 150));
			assert.equal(execCalls, 1, "background timer must not repeatedly run failing command for cold/expired token");
		} finally {
			h.handlers.get("session_shutdown")!({}, h.makeCtx("gw-openai"));
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
