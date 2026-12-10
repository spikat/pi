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
		backgroundCheckIntervalMs: 0,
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
