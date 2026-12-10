import assert from "node:assert/strict";
import test from "node:test";
import { computeTokenSchedule, decodeJwtExp, extractToken, formatDurationSec } from "../jwt.js";

function makeJwt(payload: Record<string, unknown>): string {
	const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
	const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
	return `${header}.${body}.signature_part`;
}

test("decodeJwtExp parses numeric exp claim and rejects malformed tokens", () => {
	const jwt = makeJwt({ sub: "user", exp: 1_900_000_000 });
	assert.equal(decodeJwtExp(jwt), 1_900_000_000);

	assert.equal(decodeJwtExp("not-a-jwt"), undefined);
	assert.equal(decodeJwtExp("a.b"), undefined);
	assert.equal(decodeJwtExp(makeJwt({ sub: "no-exp" })), undefined);
	assert.equal(decodeJwtExp(makeJwt({ exp: "not-a-number" })), undefined);
	assert.equal(decodeJwtExp(makeJwt({ exp: -5 })), undefined);
});

test("extractToken handles single-line output and multi-line output with CLI notices", () => {
	const jwt = makeJwt({ exp: 1_900_000_000 });
	assert.equal(extractToken(`  ${jwt}\n`), jwt);
	assert.equal(extractToken(`Upgrade available: v2.0\n${jwt}\nDone\n`), jwt);
	assert.equal(extractToken("opaque-api-key\n"), "opaque-api-key");
	assert.equal(extractToken("   \n\t "), undefined);
});

test("computeTokenSchedule applies margin for JWTs and clamps short lifetimes", () => {
	const now = 1_700_000_000;
	const longJwt = makeJwt({ exp: now + 6 * 3600 });
	const longSchedule = computeTokenSchedule(longJwt, now, { refreshMarginSec: 300, fallbackTtlSec: 300 });
	assert.deepEqual(longSchedule, {
		token: longJwt,
		kind: "jwt",
		expiresAt: now + 6 * 3600,
		refreshAt: now + 6 * 3600 - 300,
	});

	// Short-lived JWT (120s): margin clamped to floor(120 / 3) = 40s so it's not immediately stale.
	const shortJwt = makeJwt({ exp: now + 120 });
	const shortSchedule = computeTokenSchedule(shortJwt, now, { refreshMarginSec: 300, fallbackTtlSec: 300 });
	assert.deepEqual(shortSchedule, {
		token: shortJwt,
		kind: "jwt",
		expiresAt: now + 120,
		refreshAt: now + 80,
	});
});

test("computeTokenSchedule handles opaque tokens and respects disabled fallback TTL", () => {
	const now = 1_700_000_000;
	const opaque = computeTokenSchedule("sk-opaque-secret", now, { refreshMarginSec: 300, fallbackTtlSec: 600 });
	assert.deepEqual(opaque, {
		token: "sk-opaque-secret",
		kind: "opaque",
		expiresAt: now + 600,
		refreshAt: now + 480,
	});

	assert.equal(
		computeTokenSchedule("sk-opaque-secret", now, { refreshMarginSec: 300, fallbackTtlSec: 0 }),
		undefined,
	);
});

test("formatDurationSec formats hours, minutes, seconds, and expired", () => {
	assert.equal(formatDurationSec(0), "expired");
	assert.equal(formatDurationSec(-10), "expired");
	assert.equal(formatDurationSec(45), "45s");
	assert.equal(formatDurationSec(125), "2m05s");
	assert.equal(formatDurationSec(5 * 3600 + 180), "5h03m");
});
