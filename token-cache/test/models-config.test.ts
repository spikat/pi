import assert from "node:assert/strict";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ModelsConfigWatcher, parseCommandProviders } from "../models-config.js";

test("parseCommandProviders groups identical !commands and ignores literal/env keys", () => {
	const content = JSON.stringify({
		providers: {
			"gw-openai": { apiKey: "!my-cli token --env prod" },
			"gw-google": { apiKey: "!my-cli token --env prod" },
			"gw-anthropic": { apiKey: "!my-cli token --env prod" },
			"other-cli": { apiKey: "!vault print token" },
			"env-provider": { apiKey: "$OPENAI_API_KEY" },
			"literal-provider": { apiKey: "sk-123" },
			"empty-cmd": { apiKey: "!   " },
		},
	});

	const groups = parseCommandProviders(content);
	assert.equal(groups.length, 2);

	const gwGroup = groups.find((g) => g.command === "my-cli token --env prod");
	assert.ok(gwGroup);
	assert.deepEqual(gwGroup.providerIds, ["gw-anthropic", "gw-google", "gw-openai"]);
	assert.match(gwGroup.envVar, /^PI_TOKEN_CACHE_[0-9A-F]{16}$/);

	const vaultGroup = groups.find((g) => g.command === "vault print token");
	assert.ok(vaultGroup);
	assert.deepEqual(vaultGroup.providerIds, ["other-cli"]);
	assert.notEqual(vaultGroup.envVar, gwGroup.envVar);
});

test("parseCommandProviders returns empty array for invalid JSON", () => {
	assert.deepEqual(parseCommandProviders("{not json"), []);
	assert.deepEqual(parseCommandProviders("null"), []);
});

test("ModelsConfigWatcher reloads only when models.json changes or disappears", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-token-cache-cfg-"));
	const modelsPath = join(dir, "models.json");
	try {
		const watcher = new ModelsConfigWatcher(modelsPath);
		assert.equal(watcher.reloadIfChanged(), false);
		assert.deepEqual(watcher.getGroups(), []);

		writeFileSync(
			modelsPath,
			JSON.stringify({ providers: { p1: { apiKey: "!echo tok1" } } }),
			"utf8",
		);
		assert.equal(watcher.reloadIfChanged(), true);
		assert.equal(watcher.getGroups().length, 1);
		assert.equal(watcher.reloadIfChanged(), false);

		// Modify content and bump mtime so stat changes reliably even on coarse filesystems.
		writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					p1: { apiKey: "!echo tok1" },
					p2: { apiKey: "!echo tok1" },
				},
			}),
			"utf8",
		);
		const future = new Date(Date.now() + 5_000);
		utimesSync(modelsPath, future, future);
		assert.equal(watcher.reloadIfChanged(), true);
		assert.deepEqual(watcher.getGroups()[0].providerIds, ["p1", "p2"]);

		rmSync(modelsPath);
		assert.equal(watcher.reloadIfChanged(), true);
		assert.deepEqual(watcher.getGroups(), []);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
