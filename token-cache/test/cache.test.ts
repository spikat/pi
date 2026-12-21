import assert from "node:assert/strict";
import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	cacheFilePath,
	errorFilePath,
	executeTokenCommand,
	lockFilePath,
	readCacheFileSync,
	readErrorFileSync,
	TokenCacheManager,
	writeCacheFileAtomic,
} from "../cache.js";

function makeJwt(exp: number, extra: Record<string, unknown> = {}): string {
	const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
	const body = Buffer.from(JSON.stringify({ exp, ...extra })).toString("base64url");
	return `${header}.${body}.sig`;
}

function makeTempDir(prefix = "pi-token-cache-test-"): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

test("writeCacheFileAtomic creates 0600 files and readCacheFileSync rejects symlinks and loose permissions", () => {
	const dir = makeTempDir();
	try {
		const now = 1_700_000_000;
		const jwt = makeJwt(now + 3600);
		const entry = { token: jwt, kind: "jwt" as const, expiresAt: now + 3600, refreshAt: now + 3300 };

		writeCacheFileAtomic(dir, "abc123", entry);
		const file = cacheFilePath(dir, "abc123");

		if (process.platform !== "win32") {
			assert.equal(statSync(file).mode & 0o777, 0o600);
			assert.equal(statSync(dir).mode & 0o777, 0o700);
		}

		assert.deepEqual(readCacheFileSync(file), entry);

		// Symlink must be rejected.
		const link = cacheFilePath(dir, "symlinked");
		symlinkSync(file, link);
		assert.equal(readCacheFileSync(link), undefined);

		// Group/world-readable file must be rejected on POSIX.
		if (process.platform !== "win32") {
			chmodSync(file, 0o644);
			assert.equal(readCacheFileSync(file), undefined);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("TokenCacheManager coalesces concurrent refreshes and shares disk cache across managers", async () => {
	const dir = makeTempDir();
	try {
		let now = 1_700_000_000;
		let execCalls = 0;

		const executor = async () => {
			execCalls++;
			await new Promise((r) => setTimeout(r, 80));
			return { stdout: `${makeJwt(now + 6 * 3600, { call: execCalls })}\n`, stderr: "", exitCode: 0 };
		};

		// Two independent managers simulating two separate Pi processes sharing the same cacheDir.
		const m1 = new TokenCacheManager({ cacheDir: dir, nowSec: () => now, executor });
		const m2 = new TokenCacheManager({ cacheDir: dir, nowSec: () => now, executor });

		const [r1, r2, r3] = await Promise.all([
			m1.getToken("k1", "fake-cmd"),
			m1.getToken("k1", "fake-cmd"), // coalesced in-process with m1
			m2.getToken("k1", "fake-cmd"), // waits on lockfile / polls disk cache
		]);

		assert.equal(execCalls, 1, "command should execute only once across concurrent callers and managers");
		assert.ok(r1 && r2 && r3);
		assert.equal(r1.token, r2.token);
		assert.equal(r1.token, r3.token);

		// Subsequent call hits memory cache without executing.
		const r4 = await m1.getToken("k1", "fake-cmd");
		assert.equal(r4?.token, r1.token);
		assert.equal(execCalls, 1);
		assert.equal(m1.getStatus("k1").stats.memoryHits, 1);

		// Advance past refreshAt (within 5 min of expiry) -> triggers a single refresh.
		now += 6 * 3600 - 200;
		const r5 = await m1.getToken("k1", "fake-cmd");
		assert.equal(execCalls, 2);
		assert.notEqual(r5?.token, r1.token);

		// Second manager picks up the new token from disk without executing.
		const r6 = await m2.getToken("k1", "fake-cmd");
		assert.equal(r6?.token, r5?.token);
		assert.equal(execCalls, 2);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("TokenCacheManager recovers from a stale lock left by a dead PID", async () => {
	const dir = makeTempDir();
	try {
		const now = 1_700_000_000;
		// Write a lockfile owned by a PID that almost certainly does not exist.
		writeFileSync(lockFilePath(dir, "stalekey"), `99999999\n${Date.now() - 1000}\ndeadnonce\n`, {
			mode: 0o600,
		});

		const manager = new TokenCacheManager({
			cacheDir: dir,
			nowSec: () => now,
			executor: async () => ({ stdout: makeJwt(now + 3600), stderr: "", exitCode: 0 }),
		});

		const entry = await manager.getToken("stalekey", "cmd");
		assert.ok(entry);
		assert.equal(entry.kind, "jwt");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("TokenCacheManager falls back to still-valid token when proactive refresh fails", async () => {
	const dir = makeTempDir();
	try {
		let now = 1_700_000_000;
		let shouldFail = false;

		const manager = new TokenCacheManager({
			cacheDir: dir,
			nowSec: () => now,
			refreshMarginSec: 300,
			executor: async () => {
				if (shouldFail) throw new Error("GPG agent busy");
				return { stdout: makeJwt(now + 3600), stderr: "", exitCode: 0 };
			},
		});

		const initial = await manager.getToken("k1", "cmd");
		assert.ok(initial);

		// Enter the 5-minute refresh window (still 2 minutes before real expiry).
		now += 3600 - 120;
		shouldFail = true;

		const fallback = await manager.getToken("k1", "cmd");
		assert.equal(fallback?.token, initial.token);
		assert.equal(manager.getStatus("k1").stats.staleFallbacks, 1);

		// Past real expiry -> error propagates.
		now += 200;
		await assert.rejects(() => manager.getToken("k1", "cmd"), /GPG agent busy/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("executeTokenCommand terminates the entire child process group on timeout with no orphans", async (t) => {
	if (process.platform === "win32") {
		t.skip("POSIX process-group test");
		return;
	}

	const dir = makeTempDir();
	const pidFile = join(dir, "grandchild.pid");
	try {
		// Nested `sh -c` spawning a background `sleep 60`, mirroring `sh -c "auth-cli ... | grep ..."`.
		const cmd = `sh -c 'sleep 60 & echo $! > "${pidFile}"; wait'`;

		await assert.rejects(
			() => executeTokenCommand(cmd, { timeoutMs: 250 }),
			/timed out after 250ms/,
		);

		// Wait briefly for signal delivery to the grandchild.
		await new Promise((r) => setTimeout(r, 150));

		const rawPid = readFileSync(pidFile, "utf8").trim();
		const grandchildPid = Number(rawPid);
		assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);

		let alive = true;
		try {
			process.kill(grandchildPid, 0);
		} catch (err: unknown) {
			if ((err as NodeJS.ErrnoException).code === "ESRCH") {
				alive = false;
			}
		}
		assert.equal(alive, false, `grandchild PID ${grandchildPid} should have been killed with the process group`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("TokenCacheManager shares command failures across concurrent managers and honors cooldown", async () => {
	const dir = makeTempDir();
	try {
		const now = 1_700_000_000;
		let execCalls = 0;
		let shouldFail = true;

		const executor = async () => {
			execCalls++;
			await new Promise((r) => setTimeout(r, 120));
			if (shouldFail) {
				throw new Error("Token command timed out after 30000ms");
			}
			return { stdout: `${makeJwt(now + 3600, { call: execCalls })}\n`, stderr: "", exitCode: 0 };
		};

		const managers = [1, 2, 3, 4].map(
			() =>
				new TokenCacheManager({
					cacheDir: dir,
					nowSec: () => now,
					failureCooldownMs: 10_000,
					executor,
				}),
		);

		const results = await Promise.allSettled(managers.map((m) => m.getToken("shared-fail", "fake-cmd")));
		assert.equal(execCalls, 1, "failing command must run only once across concurrent processes");
		for (const res of results) {
			assert.equal(res.status, "rejected");
			assert.match(String(res.reason), /Token command timed out after 30000ms/);
		}
		assert.ok(readErrorFileSync(errorFilePath(dir, "shared-fail")));

		// Immediate follow-up non-forced call fails fast from cooldown without running executor.
		await assert.rejects(
			() => managers[0].getToken("shared-fail", "fake-cmd"),
			/Token command timed out after 30000ms/,
		);
		assert.equal(execCalls, 1);

		// Explicit forceRefresh bypasses cooldown, succeeds, and removes the error file.
		shouldFail = false;
		const fresh = await managers[1].getToken("shared-fail", "fake-cmd", { forceRefresh: true });
		assert.ok(fresh);
		assert.equal(execCalls, 2);
		assert.equal(readErrorFileSync(errorFilePath(dir, "shared-fail")), undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("TokenCacheManager breaks an expired lock held by a live PID before lockWaitTimeoutMs", async () => {
	const dir = makeTempDir();
	try {
		const now = 1_700_000_000;
		// Simulate a hung/suspended live process holding the lock.
		writeFileSync(lockFilePath(dir, "livestale"), `${process.pid}\n${Date.now() - 40}\nlivenonce\n`, {
			mode: 0o600,
		});

		const manager = new TokenCacheManager({
			cacheDir: dir,
			nowSec: () => now,
			lockStaleMs: 150,
			// Default lockWaitTimeoutMs must exceed lockStaleMs so the waiter breaks the stale lock.
			executor: async () => ({ stdout: makeJwt(now + 3600), stderr: "", exitCode: 0 }),
		});

		const entry = await manager.getToken("livestale", "cmd");
		assert.ok(entry);
		assert.equal(entry.kind, "jwt");

		// When lockWaitTimeoutMs is explicitly shorter than lockStaleMs, timeout includes holder PID.
		writeFileSync(lockFilePath(dir, "busy"), `${process.pid}\n${Date.now()}\nbusynonce\n`, {
			mode: 0o600,
		});
		const shortWaitManager = new TokenCacheManager({
			cacheDir: dir,
			nowSec: () => now,
			lockWaitTimeoutMs: 120,
			lockStaleMs: 60_000,
			executor: async () => ({ stdout: makeJwt(now + 3600), stderr: "", exitCode: 0 }),
		});
		await assert.rejects(
			() => shortWaitManager.getToken("busy", "cmd"),
			new RegExp(`Timed out waiting for token cache lock.*held by PID ${process.pid}`),
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("TokenCacheManager forceRefresh coalesced onto stale fallback rejects instead of returning stale token", async () => {
	const dir = makeTempDir();
	try {
		let now = 1_700_000_000;
		let shouldFail = false;

		const manager = new TokenCacheManager({
			cacheDir: dir,
			nowSec: () => now,
			refreshMarginSec: 300,
			executor: async () => {
				await new Promise((r) => setTimeout(r, 60));
				if (shouldFail) throw new Error("Auth backend down");
				return { stdout: makeJwt(now + 3600), stderr: "", exitCode: 0 };
			},
		});

		const initial = await manager.getToken("k1", "cmd");
		assert.ok(initial);

		// Inside proactive refresh window: non-forced falls back to stale, forced must reject.
		now += 3600 - 120;
		shouldFail = true;

		const [normalRes, forcedRes] = await Promise.allSettled([
			manager.getToken("k1", "cmd"),
			manager.getToken("k1", "cmd", { forceRefresh: true }),
		]);

		assert.equal(normalRes.status, "fulfilled");
		if (normalRes.status === "fulfilled") {
			assert.equal(normalRes.value?.token, initial.token);
		}
		assert.equal(forcedRes.status, "rejected");
		if (forcedRes.status === "rejected") {
			assert.match(String(forcedRes.reason), /Auth backend down/);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("executeTokenCommand settles promptly even if an escaped grandchild keeps stdio open", async (t) => {
	if (process.platform === "win32") {
		t.skip("POSIX setsid test");
		return;
	}

	const dir = makeTempDir();
	const pidFile1 = join(dir, "escaped-normal.pid");
	const pidFile2 = join(dir, "escaped-timeout.pid");
	const cleanupPids = (file: string) => {
		try {
			const pid = Number(readFileSync(file, "utf8").trim());
			if (Number.isInteger(pid) && pid > 0) process.kill(pid, "SIGKILL");
		} catch {
			// Already exited.
		}
	};

	try {
		const token = makeJwt(1_700_003_600);
		// Spawn a detached Node grandchild (separate session/process group) that keeps stdout/stderr open.
		const normalCmd = `node -e 'const { spawn } = require("node:child_process"); const fs = require("node:fs"); const c = spawn("sleep", ["60"], { detached: true, stdio: ["ignore", 1, 2] }); fs.writeFileSync(${JSON.stringify(pidFile1)}, String(c.pid)); c.unref(); console.log(${JSON.stringify(token)});'`;
		const startedNormal = Date.now();
		const res = await executeTokenCommand(normalCmd, { timeoutMs: 5_000 });
		assert.equal(res.stdout.trim(), token);
		assert.ok(Date.now() - startedNormal < 2_000, "should settle quickly after child exit despite open pipe");

		// Timeout case with an escaped grandchild holding stdout/stderr open.
		const timeoutCmd = `node -e 'const { spawn } = require("node:child_process"); const fs = require("node:fs"); const c = spawn("sleep", ["60"], { detached: true, stdio: ["ignore", 1, 2] }); fs.writeFileSync(${JSON.stringify(pidFile2)}, String(c.pid)); c.unref(); setTimeout(() => {}, 60000);'`;
		const startedTimeout = Date.now();
		await assert.rejects(
			() => executeTokenCommand(timeoutCmd, { timeoutMs: 250 }),
			/timed out after 250ms/,
		);
		assert.ok(Date.now() - startedTimeout < 3_000, "should reject promptly on timeout despite escaped stdio holder");
	} finally {
		cleanupPids(pidFile1);
		cleanupPids(pidFile2);
		rmSync(dir, { recursive: true, force: true });
	}
});
