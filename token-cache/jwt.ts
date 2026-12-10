export type TokenKind = "jwt" | "opaque";

export interface ParsedToken {
	token: string;
	kind: TokenKind;
	/** Unix timestamp in seconds when the token actually expires. */
	expiresAt: number;
	/** Unix timestamp in seconds when the token should be proactively refreshed. */
	refreshAt: number;
}

export interface TokenScheduleOptions {
	/** Seconds before JWT expiration to trigger a proactive refresh. */
	refreshMarginSec: number;
	/** Cache TTL in seconds for non-JWT (opaque) tokens; <= 0 disables caching them. */
	fallbackTtlSec: number;
}

const JWT_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/**
 * Decode the numeric `exp` claim (Unix seconds) from a compact JWS/JWT.
 * Returns undefined if the token is not a JWT or has no valid numeric `exp`.
 */
export function decodeJwtExp(token: string): number | undefined {
	if (!JWT_RE.test(token)) return undefined;
	const parts = token.split(".");
	if (parts.length !== 3) return undefined;

	try {
		const payloadJson = Buffer.from(parts[1], "base64url").toString("utf8");
		const payload: unknown = JSON.parse(payloadJson);
		if (!payload || typeof payload !== "object") return undefined;
		const exp = (payload as Record<string, unknown>).exp;
		if (typeof exp !== "number" || !Number.isFinite(exp) || exp <= 0) return undefined;
		return Math.floor(exp);
	} catch {
		return undefined;
	}
}

/**
 * Extract the token from shell command stdout.
 *
 * If stdout contains multiple lines (for example, a CLI upgrade notice alongside
 * a JWT), prefer the first line that parses as a JWT with an `exp` claim.
 * Otherwise return the trimmed output, matching Pi's `!command` resolution.
 */
export function extractToken(rawStdout: string): string | undefined {
	const trimmed = rawStdout.trim();
	if (!trimmed) return undefined;
	if (!trimmed.includes("\n") && !trimmed.includes("\r")) {
		return trimmed;
	}

	for (const line of trimmed.split(/\r?\n/)) {
		const candidate = line.trim();
		if (candidate && decodeJwtExp(candidate) !== undefined) {
			return candidate;
		}
	}

	return trimmed;
}

/**
 * Compute expiration and proactive refresh timestamps for a resolved token.
 *
 * Returns undefined for opaque (non-JWT) tokens when `fallbackTtlSec <= 0`.
 */
export function computeTokenSchedule(
	token: string,
	nowSec: number,
	options: TokenScheduleOptions,
): ParsedToken | undefined {
	const marginSec = Math.max(0, Math.floor(options.refreshMarginSec));
	const jwtExp = decodeJwtExp(token);

	if (jwtExp !== undefined) {
		const remaining = jwtExp - nowSec;
		const effectiveMargin = remaining > 0 ? Math.min(marginSec, Math.floor(remaining / 3)) : 0;
		return {
			token,
			kind: "jwt",
			expiresAt: jwtExp,
			refreshAt: jwtExp - effectiveMargin,
		};
	}

	const fallbackTtl = Math.floor(options.fallbackTtlSec);
	if (fallbackTtl <= 0) return undefined;

	const expiresAt = nowSec + fallbackTtl;
	const effectiveMargin = Math.min(marginSec, Math.floor(fallbackTtl / 5));
	return {
		token,
		kind: "opaque",
		expiresAt,
		refreshAt: expiresAt - effectiveMargin,
	};
}

/** Format a remaining duration in seconds for status messages. */
export function formatDurationSec(seconds: number): string {
	if (seconds <= 0) return "expired";
	const hours = Math.floor(seconds / 3600);
	const minutes = Math.floor((seconds % 3600) / 60);
	const secs = Math.floor(seconds % 60);
	if (hours > 0) return `${hours}h${String(minutes).padStart(2, "0")}m`;
	if (minutes > 0) return `${minutes}m${String(secs).padStart(2, "0")}s`;
	return `${secs}s`;
}
