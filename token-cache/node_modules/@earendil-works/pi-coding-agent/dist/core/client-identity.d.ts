import { type ClientIdentity } from "@earendil-works/pi-ai";
import type { GoogleAiUltraClient } from "@earendil-works/pi-ai/providers/google-ai-ultra";
/**
 * pi's Google `Desktop app` OAuth client for the Google AI Ultra plan, approved by Google for pi only. Forks and other
 * apps must register their own client. The secret is public by design: an installed app's secret cannot be kept
 * secret (RFC 8252 8.5), and Google treats it as non-confidential. Loopback redirect, PKCE and DPoP protect the
 * user's sign-in.
 */
export declare const PI_GOOGLE_AI_ULTRA_CLIENT: GoogleAiUltraClient;
/**
 * How pi's requests identify it to providers: a detailed `User-Agent` with pi's version, and attribution to pi as a
 * CLI agent.
 */
export declare function getClientIdentity(): ClientIdentity;
//# sourceMappingURL=client-identity.d.ts.map