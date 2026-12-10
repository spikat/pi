import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	chmodSync,
	closeSync,
	constants as fsConstants,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeTokenSchedule, decodeJwtExp, extractToken, type TokenKind } from "./jwt.js";

export const DEFAULT_REFRESH_MARGIN_SEC = 300;
export const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
export const DEFAULT_FALLBACK_TTL_SEC = 300;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const KILL_GRACE_MS = 1_500;
const EMPTY_LOCK_GRACE_MS = 2_000;

export interface CacheEntry {
	token: string;
	kind: TokenKind;
	expiresAt: number;
	refreshAt: number;
}

export interface CommandResult {
	stdout: string;
	stderr: string;
	exitCode: number | null;
}

export type CommandExecutor = (
	command: string,
	options: { timeoutMs: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv },
) => Promise<CommandResult>;

export interface TokenCacheStats {
	memoryHits: number;
	fileHits: number;
	refreshes: number;
	coalesced: number;
	staleFallbacks: number;
	errors: number;
}

export interface KeyStatusSnapshot {
	entry?: CacheEntry;
	lastError?: string;
	nonCacheable: boolean;
	inFlight: boolean;
	stats: TokenCacheStats;
}

export interface TokenCacheManagerOptions {
	cacheDir?: string;
	env?: NodeJS.ProcessEnv;
	refreshMarginSec?: number;
	commandTimeoutMs?: number;
	fallbackTtlSec?: number;
	lockWaitTimeoutMs?: number;
	lockStaleMs?: number;
	nowSec?: () => number;
	executor?: CommandExecutor;
}

const isPosix = process.platform !== "win32";

function currentUid(): number | undefined {
	return typeof process.getuid === "function" ? process.getuid() : undefined;
}

function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err: unknown) {
		const code = (err as NodeJS.ErrnoException)?.code;
		// EPERM means the process exists, owned by another user.
		return code === "EPERM";
	}
}

/**
 * Resolve a private per-user cache directory, preferring `$XDG_RUNTIME_DIR`
 * (RAM-backed tmpfs on Linux) and falling back to a per-UID directory in `tmpdir()`.
 */
export function resolveCacheDir(options?: { cacheDir?: string; env?: NodeJS.ProcessEnv }): string {
	const env = options?.env ?? process.env;
	if (options?.cacheDir) return options.cacheDir;
	if (env.PI_TOKEN_CACHE_DIR?.trim()) return env.PI_TOKEN_CACHE_DIR.trim();

	const xdgRuntimeDir = env.XDG_RUNTIME_DIR?.trim();
	if (xdgRuntimeDir) {
		try {
			const st = lstatSync(xdgRuntimeDir);
			const uid = currentUid();
			const ownerOk = !isPosix || uid === undefined || st.uid === uid;
			if (!st.isSymbolicLink() && st.isDirectory() && ownerOk) {
				return join(xdgRuntimeDir, "pi-token-cache");
			}
		} catch {
			// Fall back to tmpdir when XDG_RUNTIME_DIR does not exist or cannot be stat'd.
		}
	}

	const uid = currentUid();
	const dirName = uid !== undefined ? `pi-token-cache-${uid}` : "pi-token-cache";
	return join(tmpdir(), dirName);
}

/**
 * Ensure `dir` exists as a real, private (`0700`) directory owned by the current user.
 * Rejects symlinks and foreign-owned directories.
 */
export function ensureSecureDir(dir: string): void {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const st = lstatSync(dir);
	if (st.isSymbolicLink() || !st.isDirectory()) {
		throw new Error(`Refusing to use non-directory or symlink cache path: ${dir}`);
	}
	if (isPosix) {
		const uid = currentUid();
		if (uid !== undefined && st.uid !== uid) {
			throw new Error(`Refusing to use cache directory not owned by current user: ${dir}`);
		}
		if ((st.mode & 0o077) !== 0) {
			chmodSync(dir, 0o700);
		}
	}
}

export function cacheFilePath(cacheDir: string, key: string): string {
	return join(cacheDir, `${key}.token`);
}

export function lockFilePath(cacheDir: string, key: string): string {
	return join(cacheDir, `${key}.lock`);
}

/**
 * Synchronously read and validate a cached token file.
 * Returns undefined on missing, corrupt, symlinked, or insecure files.
 */
export function readCacheFileSync(filePath: string): CacheEntry | undefined {
	let st;
	try {
		st = lstatSync(filePath);
	} catch {
		return undefined;
	}
	if (st.isSymbolicLink() || !st.isFile()) return undefined;
	if (isPosix) {
		const uid = currentUid();
		if (uid !== undefined && st.uid !== uid) return undefined;
		if ((st.mode & 0o077) !== 0) return undefined;
	}

	let raw: string;
	try {
		raw = readFileSync(filePath, "utf8");
	} catch {
		return undefined;
	}

	const lines = raw.split(/\r?\n/);
	if (lines.length < 4) return undefined;

	const expiresAt = Number(lines[0]);
	const refreshAt = Number(lines[1]);
	const kind = lines[2];
	const token = lines[3];

	if (!Number.isFinite(expiresAt) || expiresAt <= 0) return undefined;
	if (!Number.isFinite(refreshAt) || refreshAt <= 0) return undefined;
	if (kind !== "jwt" && kind !== "opaque") return undefined;
	if (!token || /[\r\n\0]/.test(token)) return undefined;

	let effectiveExpiresAt = Math.floor(expiresAt);
	if (kind === "jwt") {
		const jwtExp = decodeJwtExp(token);
		if (jwtExp === undefined) return undefined;
		effectiveExpiresAt = Math.min(effectiveExpiresAt, jwtExp);
	}

	return {
		token,
		kind,
		expiresAt: effectiveExpiresAt,
		refreshAt: Math.min(Math.floor(refreshAt), effectiveExpiresAt),
	};
}

/**
 * Atomically persist a cache entry with `0600` permissions via a unique
 * `O_EXCL` temp file followed by `rename`.
 */
export function writeCacheFileAtomic(cacheDir: string, key: string, entry: CacheEntry): void {
	ensureSecureDir(cacheDir);
	const target = cacheFilePath(cacheDir, key);
	const tmp = `${target}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
	const payload = `${Math.floor(entry.expiresAt)}\n${Math.floor(entry.refreshAt)}\n${entry.kind}\n${entry.token}\n`;

	let fd: number | undefined;
	try {
		const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL;
		fd = openSync(tmp, flags, 0o600);
		writeFileSync(fd, payload, "utf8");
		closeSync(fd);
		fd = undefined;
		renameSync(tmp, target);
	} catch (err) {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// ignore
			}
		}
		try {
			unlinkSync(tmp);
		} catch {
			// ignore
		}
		throw err;
	}
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) {
		return Promise.reject(signal.reason ?? new Error("Aborted"));
	}
	return new Promise((resolve, reject) => {
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal?.reason ?? new Error("Aborted"));
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		timer.unref?.();
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

function tryBreakStaleLock(lockPath: string, lockStaleMs: number): boolean {
	let st;
	try {
		st = lstatSync(lockPath);
	} catch {
		return true; // Already removed.
	}
	if (st.isSymbolicLink() || !st.isFile()) {
		throw new Error(`Refusing to use symlink or non-file lock path: ${lockPath}`);
	}

	let content = "";
	try {
		content = readFileSync(lockPath, "utf8");
	} catch {
		return false;
	}

	const ageMs = Date.now() - st.mtimeMs;
	const lines = content.split(/\r?\n/);
	const pid = Number(lines[0]);
	const createdAt = Number(lines[1]);

	const hasValidHeader = Number.isInteger(pid) && pid > 0 && Number.isFinite(createdAt) && createdAt > 0;
	const isEmptyAndOld = !hasValidHeader && ageMs > EMPTY_LOCK_GRACE_MS;
	const isOwnerDead = hasValidHeader && !isProcessAlive(pid);
	const isExpired = (hasValidHeader && Date.now() - createdAt > lockStaleMs) || ageMs > lockStaleMs;

	if (isEmptyAndOld || isOwnerDead || isExpired) {
		try {
			unlinkSync(lockPath);
		} catch {
			// Another waiter may have already removed it.
		}
		return true;
	}
	return false;
}

export interface FileLockOptions<T> {
	waitTimeoutMs: number;
	staleMs: number;
	signal?: AbortSignal;
	/** Called while waiting on an existing lock; returning a value short-circuits waiting. */
	onWaitPoll?: () => T | undefined;
}

/**
 * Cross-process mutual exclusion using an atomic `O_CREAT | O_EXCL` lockfile
 * with PID liveness checks, stale lock recovery, and owner-nonce verification.
 */
export async function withFileLock<T>(
	cacheDir: string,
	key: string,
	options: FileLockOptions<T>,
	fn: () => Promise<T>,
): Promise<T> {
	ensureSecureDir(cacheDir);
	const lockPath = lockFilePath(cacheDir, key);
	const nonce = randomBytes(12).toString("hex");
	const deadline = Date.now() + options.waitTimeoutMs;

	while (true) {
		options.signal?.throwIfAborted();
		let fd: number | undefined;
		try {
			const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL;
			fd = openSync(lockPath, flags, 0o600);
			writeFileSync(fd, `${process.pid}\n${Date.now()}\n${nonce}\n`, "utf8");
			closeSync(fd);
			fd = undefined;
		} catch (err: unknown) {
			if (fd !== undefined) {
				try {
					closeSync(fd);
				} catch {
					// ignore
				}
			}
			const code = (err as NodeJS.ErrnoException)?.code;
			if (code !== "EEXIST") throw err;

			const early = options.onWaitPoll?.();
			if (early !== undefined) return early;

			if (tryBreakStaleLock(lockPath, options.staleMs)) {
				continue;
			}

			if (Date.now() >= deadline) {
				throw new Error(`Timed out waiting for token cache lock (${lockPath})`);
			}

			const jitterMs = 40 + Math.floor(Math.random() * 60);
			await sleepAbortable(Math.min(jitterMs, Math.max(10, deadline - Date.now())), options.signal);
			continue;
		}

		try {
			return await fn();
		} finally {
			try {
				const st = lstatSync(lockPath);
				if (!st.isSymbolicLink() && st.isFile()) {
					const lines = readFileSync(lockPath, "utf8").split(/\r?\n/);
					if (lines[2] === nonce) {
						unlinkSync(lockPath);
					}
				}
			} catch {
				// Lock already gone or unreadable.
			}
		}
	}
}

function buildSanitizedChildEnv(baseEnv?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const clean: NodeJS.ProcessEnv = { ...(baseEnv ?? process.env) };
	for (const name of Object.keys(clean)) {
		if (name.startsWith("PI_TOKEN_CACHE_")) {
			delete clean[name];
		}
	}
	return clean;
}

/**
 * Execute a token shell command asynchronously in its own process group so that
 * timeouts and aborts cleanly terminate the entire process tree with no orphans.
 */
export function executeTokenCommand(
	command: string,
	options: { timeoutMs: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv },
): Promise<CommandResult> {
	if (options.signal?.aborted) {
		return Promise.reject(options.signal.reason ?? new Error("Token command aborted"));
	}

	const childEnv = buildSanitizedChildEnv(options.env);

	return new Promise((resolve, reject) => {
		const child = isPosix
			? spawn("/bin/sh", ["-c", command], {
				detached: true,
				stdio: ["ignore", "pipe", "pipe"],
				env: childEnv,
			})
			: spawn(command, {
				shell: true,
				windowsHide: true,
				stdio: ["ignore", "pipe", "pipe"],
				env: childEnv,
			});

		let stdout = "";
		let stderr = "";
		let stdoutTruncated = false;
		let stderrTruncated = false;
		let settled = false;
		let timedOut = false;
		let aborted = false;
		let killTimer: ReturnType<typeof setTimeout> | undefined;

		const terminateTree = () => {
			if (!child.pid) return;
			if (isPosix) {
				try {
					process.kill(-child.pid, "SIGTERM");
				} catch {
					// Already exited.
				}
				if (!killTimer) {
					killTimer = setTimeout(() => {
						try {
							if (child.pid) process.kill(-child.pid, "SIGKILL");
						} catch {
							// Already exited.
						}
					}, KILL_GRACE_MS);
					killTimer.unref?.();
				}
			} else {
				try {
					child.kill("SIGTERM");
				} catch {
					// Already exited.
				}
			}
		};

		const cleanup = () => {
			clearTimeout(timeoutTimer);
			if (killTimer) clearTimeout(killTimer);
			options.signal?.removeEventListener("abort", onAbort);
		};

		const onAbort = () => {
			aborted = true;
			terminateTree();
		};

		const timeoutTimer = setTimeout(() => {
			timedOut = true;
			terminateTree();
		}, options.timeoutMs);
		timeoutTimer.unref?.();

		options.signal?.addEventListener("abort", onAbort, { once: true });

		child.stdout?.on("data", (chunk: Buffer) => {
			if (stdoutTruncated) return;
			const next = stdout + chunk.toString("utf8");
			if (Buffer.byteLength(next, "utf8") > MAX_OUTPUT_BYTES) {
				stdout = next.slice(0, MAX_OUTPUT_BYTES);
				stdoutTruncated = true;
			} else {
				stdout = next;
			}
		});

		child.stderr?.on("data", (chunk: Buffer) => {
			if (stderrTruncated) return;
			const next = stderr + chunk.toString("utf8");
			if (Buffer.byteLength(next, "utf8") > MAX_OUTPUT_BYTES) {
				stderr = next.slice(0, MAX_OUTPUT_BYTES);
				stderrTruncated = true;
			} else {
				stderr = next;
			}
		});

		child.on("error", (err) => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(err);
		});

		child.on("close", (code, sig) => {
			if (settled) return;
			settled = true;
			cleanup();

			if (aborted) {
				reject(new Error("Token command aborted"));
				return;
			}
			if (timedOut) {
				reject(new Error(`Token command timed out after ${options.timeoutMs}ms`));
				return;
			}
			if (code !== 0) {
				const detail = stderr.trim().slice(0, 200);
				reject(
					new Error(
						`Token command failed (exit ${code ?? "null"}${sig ? `, signal ${sig}` : ""})${detail ? `: ${detail}` : ""}`,
					),
				);
				return;
			}
			resolve({ stdout, stderr, exitCode: code });
		});
	});
}

function parsePositiveIntEnv(value: string | undefined, fallback: number, allowZero = false): number {
	if (value === undefined || !value.trim()) return fallback;
	const n = Number(value.trim());
	if (!Number.isFinite(n)) return fallback;
	if (allowZero ? n < 0 : n <= 0) return fallback;
	return Math.floor(n);
}

interface InternalKeyState {
	entry?: CacheEntry;
	inFlight?: Promise<CacheEntry | undefined>;
	lastError?: string;
	nonCacheable: boolean;
	stats: TokenCacheStats;
}

/**
 * Coordinates in-memory caching, cross-process `$XDG_RUNTIME_DIR` persistence,
 * double-checked file locking, async command execution, and stale-while-error fallback.
 */
export class TokenCacheManager {
	readonly cacheDir: string;
	readonly refreshMarginSec: number;
	readonly commandTimeoutMs: number;
	readonly fallbackTtlSec: number;
	private readonly lockWaitTimeoutMs: number;
	private readonly lockStaleMs: number;
	private readonly nowSec: () => number;
	private readonly executor: CommandExecutor;
	private readonly env: NodeJS.ProcessEnv;
	private readonly states = new Map<string, InternalKeyState>();

	constructor(options: TokenCacheManagerOptions = {}) {
		this.env = options.env ?? process.env;
		this.cacheDir = resolveCacheDir({ cacheDir: options.cacheDir, env: this.env });
		this.refreshMarginSec =
			options.refreshMarginSec ?? parsePositiveIntEnv(this.env.PI_TOKEN_CACHE_MARGIN_SEC, DEFAULT_REFRESH_MARGIN_SEC, true);
		this.commandTimeoutMs =
			options.commandTimeoutMs ?? parsePositiveIntEnv(this.env.PI_TOKEN_CACHE_TIMEOUT_MS, DEFAULT_COMMAND_TIMEOUT_MS);
		this.fallbackTtlSec =
			options.fallbackTtlSec ?? parsePositiveIntEnv(this.env.PI_TOKEN_CACHE_FALLBACK_TTL_SEC, DEFAULT_FALLBACK_TTL_SEC, true);
		this.lockWaitTimeoutMs = options.lockWaitTimeoutMs ?? this.commandTimeoutMs + 5_000;
		this.lockStaleMs = options.lockStaleMs ?? this.commandTimeoutMs + 10_000;
		this.nowSec = options.nowSec ?? (() => Math.floor(Date.now() / 1000));
		this.executor = options.executor ?? executeTokenCommand;
	}

	private stateFor(key: string): InternalKeyState {
		let state = this.states.get(key);
		if (!state) {
			state = {
				nonCacheable: false,
				stats: {
					memoryHits: 0,
					fileHits: 0,
					refreshes: 0,
					coalesced: 0,
					staleFallbacks: 0,
					errors: 0,
				},
			};
			this.states.set(key, state);
		}
		return state;
	}

	/**
	 * Synchronously inspect in-memory and disk cache for a still-unexpired token
	 * (`now < expiresAt`, even if within the proactive refresh margin).
	 */
	peekValidSync(key: string): CacheEntry | undefined {
		const state = this.stateFor(key);
		const now = this.nowSec();
		if (state.entry && now < state.entry.expiresAt) {
			return state.entry;
		}
		const disk = readCacheFileSync(cacheFilePath(this.cacheDir, key));
		if (disk && now < disk.expiresAt) {
			state.entry = disk;
			return disk;
		}
		return undefined;
	}

	needsRefresh(key: string): boolean {
		const entry = this.peekValidSync(key);
		if (!entry) return true;
		return this.nowSec() >= entry.refreshAt;
	}

	getStatus(key: string): KeyStatusSnapshot {
		const state = this.stateFor(key);
		const disk = readCacheFileSync(cacheFilePath(this.cacheDir, key));
		const entry =
			disk && (!state.entry || disk.expiresAt > state.entry.expiresAt)
				? disk
				: state.entry;
		return {
			entry,
			lastError: state.lastError,
			nonCacheable: state.nonCacheable,
			inFlight: state.inFlight !== undefined,
			stats: { ...state.stats },
		};
	}

	/**
	 * Return a fresh token for `(key, command)`, checking memory, then the shared
	 * disk cache, and finally running `command` asynchronously under a cross-process lock.
	 *
	 * Returns `undefined` when the command outputs a non-JWT token and `fallbackTtlSec === 0`.
	 */
	async getToken(
		key: string,
		command: string,
		options?: { forceRefresh?: boolean; signal?: AbortSignal },
	): Promise<CacheEntry | undefined> {
		const state = this.stateFor(key);
		const forceRefresh = options?.forceRefresh === true;
		const now = this.nowSec();

		if (!forceRefresh) {
			if (state.entry && now < state.entry.refreshAt) {
				state.stats.memoryHits++;
				return state.entry;
			}
			const disk = readCacheFileSync(cacheFilePath(this.cacheDir, key));
			if (disk && now < disk.refreshAt) {
				state.entry = disk;
				state.lastError = undefined;
				state.stats.fileHits++;
				return disk;
			}
		}

		if (state.inFlight) {
			state.stats.coalesced++;
			return state.inFlight;
		}

		const run = this.refreshUnderLock(key, command, state, {
			forceRefresh,
			signal: options?.signal,
		});
		state.inFlight = run;
		try {
			return await run;
		} finally {
			if (state.inFlight === run) {
				state.inFlight = undefined;
			}
		}
	}

	private async refreshUnderLock(
		key: string,
		command: string,
		state: InternalKeyState,
		options: { forceRefresh: boolean; signal?: AbortSignal },
	): Promise<CacheEntry | undefined> {
		try {
			const result = await withFileLock<CacheEntry | undefined>(
				this.cacheDir,
				key,
				{
					waitTimeoutMs: this.lockWaitTimeoutMs,
					staleMs: this.lockStaleMs,
					signal: options.signal,
					onWaitPoll: options.forceRefresh
						? undefined
						: () => {
							const disk = readCacheFileSync(cacheFilePath(this.cacheDir, key));
							if (disk && this.nowSec() < disk.refreshAt) {
								state.entry = disk;
								state.lastError = undefined;
								state.stats.fileHits++;
								return disk;
							}
							return undefined;
						},
				},
				async () => {
					// Double-checked locking: re-read disk cache after acquiring the lock.
					if (!options.forceRefresh) {
						const disk = readCacheFileSync(cacheFilePath(this.cacheDir, key));
						if (disk && this.nowSec() < disk.refreshAt) {
							state.entry = disk;
							state.lastError = undefined;
							state.stats.fileHits++;
							return disk;
						}
					}

					const execResult = await this.executor(command, {
						timeoutMs: this.commandTimeoutMs,
						signal: options.signal,
						env: this.env,
					});

					const token = extractToken(execResult.stdout);
					if (!token) {
						throw new Error("Token command returned empty output");
					}

					const schedule = computeTokenSchedule(token, this.nowSec(), {
						refreshMarginSec: this.refreshMarginSec,
						fallbackTtlSec: this.fallbackTtlSec,
					});
					if (!schedule) {
						state.nonCacheable = true;
						state.lastError = undefined;
						return undefined;
					}

					const entry: CacheEntry = {
						token: schedule.token,
						kind: schedule.kind,
						expiresAt: schedule.expiresAt,
						refreshAt: schedule.refreshAt,
					};

					writeCacheFileAtomic(this.cacheDir, key, entry);
					state.entry = entry;
					state.nonCacheable = false;
					state.lastError = undefined;
					state.stats.refreshes++;
					return entry;
				},
			);
			return result;
		} catch (err: unknown) {
			const message = err instanceof Error ? err.message : String(err);
			state.stats.errors++;
			state.lastError = message;

			// Stale-while-error: if we still have a non-expired token (e.g. inside the
			// 5-minute refresh window), keep using it instead of failing the request.
			if (!options.forceRefresh) {
				const stale = this.peekValidSync(key);
				if (stale) {
					state.stats.staleFallbacks++;
					return stale;
				}
			}

			throw err;
		}
	}

	/**
	 * Remove cached token(s) from memory and disk.
	 * Returns the number of disk cache files removed.
	 */
	clear(keys?: string[]): number {
		let removed = 0;
		if (keys) {
			for (const key of keys) {
				const state = this.states.get(key);
				if (state) {
					state.entry = undefined;
					state.nonCacheable = false;
				}
				try {
					unlinkSync(cacheFilePath(this.cacheDir, key));
					removed++;
				} catch {
					// Already absent.
				}
			}
			return removed;
		}

		for (const state of this.states.values()) {
			state.entry = undefined;
			state.nonCacheable = false;
		}

		try {
			for (const name of readdirSync(this.cacheDir)) {
				if (!name.endsWith(".token")) continue;
				try {
					unlinkSync(join(this.cacheDir, name));
					removed++;
				} catch {
					// ignore
				}
			}
		} catch {
			// Cache dir does not exist yet.
		}
		return removed;
	}
}
