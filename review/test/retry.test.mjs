import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { runWithRetry } = await createJiti(import.meta.url, { fsCache: false }).import("../retry.ts");

test("runWithRetry succeeds when a transient error clears within maxAttempts", async () => {
	let attempts = 0;
	const result = await runWithRetry(async (attempt) => {
		attempts = attempt;
		if (attempt < 3) throw new Error(`transient ${attempt}`);
		return "ok";
	}, { maxAttempts: 3, delayMs: 0 });
	assert.equal(result, "ok");
	assert.equal(attempts, 3);
});

test("runWithRetry throws the final error after exhausting maxAttempts", async () => {
	let attempts = 0;
	await assert.rejects(
		runWithRetry(async () => {
			attempts++;
			throw new Error(`failure ${attempts}`);
		}, { maxAttempts: 3, delayMs: 0 }),
		/failure 3/,
	);
	assert.equal(attempts, 3);
});

test("runWithRetry stops immediately when shouldRetry returns false or shouldAbort returns true", async () => {
	let attempts = 0;
	await assert.rejects(
		runWithRetry(async () => {
			attempts++;
			throw new Error("fatal");
		}, { maxAttempts: 4, delayMs: 0, shouldRetry: () => false }),
		/fatal/,
	);
	assert.equal(attempts, 1);

	attempts = 0;
	let aborted = false;
	await assert.rejects(
		runWithRetry(async () => {
			attempts++;
			aborted = true;
			throw new Error("interrupted");
		}, { maxAttempts: 4, delayMs: 0, shouldAbort: () => aborted }),
		/interrupted/,
	);
	assert.equal(attempts, 1);
});
