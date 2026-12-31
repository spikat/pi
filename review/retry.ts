export const DEFAULT_GH_RETRY_ATTEMPTS = 3;

export function defaultRetryDelayMs(): number {
	const raw = process.env.PI_REVIEW_RETRY_DELAY_MS;
	if (raw !== undefined) {
		const parsed = Number(raw);
		if (Number.isFinite(parsed) && parsed >= 0) return parsed;
	}
	return 250;
}

export type RetryOptions = {
	maxAttempts?: number;
	delayMs?: number;
	shouldRetry?: (error: unknown, attempt: number) => boolean;
	shouldAbort?: () => boolean;
};

function sleep(ms: number, shouldAbort?: () => boolean): Promise<void> {
	if (ms <= 0 || shouldAbort?.()) return Promise.resolve();
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		timer.unref?.();
	});
}

/** Run an async operation with bounded linear-backoff retries. */
export async function runWithRetry<T>(operation: (attempt: number) => Promise<T>, options: RetryOptions = {}): Promise<T> {
	const maxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? 1));
	const delayMs = Math.max(0, options.delayMs ?? defaultRetryDelayMs());
	let lastError: unknown;
	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		if (options.shouldAbort?.()) throw lastError ?? new Error("Operation cancelled");
		try {
			return await operation(attempt);
		} catch (error) {
			lastError = error;
			if (attempt >= maxAttempts || options.shouldAbort?.() || options.shouldRetry?.(error, attempt) === false) {
				throw error;
			}
			await sleep(delayMs * attempt, options.shouldAbort);
		}
	}
	throw lastError;
}
