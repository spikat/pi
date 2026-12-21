import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	TokenCacheManager,
	type CacheEntry,
	type TokenCacheManagerOptions,
} from "./cache.js";
import { formatDurationSec } from "./jwt.js";
import {
	getDefaultModelsJsonPath,
	ModelsConfigWatcher,
	type ProviderCommandGroup,
} from "./models-config.js";

const DEFAULT_BACKGROUND_CHECK_INTERVAL_MS = 60_000;
const SUBCOMMANDS = ["status", "refresh", "clear"] as const;

export interface TokenCacheExtensionOptions extends TokenCacheManagerOptions {
	modelsJsonPath?: string;
	backgroundCheckIntervalMs?: number;
	/** Target env object to populate with cached tokens (defaults to `process.env`). */
	targetEnv?: NodeJS.ProcessEnv;
}

export function createTokenCacheExtension(options: TokenCacheExtensionOptions = {}) {
	return function tokenCacheExtension(pi: ExtensionAPI): void {
		const targetEnv = options.targetEnv ?? options.env ?? process.env;
		const modelsPath = options.modelsJsonPath ?? getDefaultModelsJsonPath(targetEnv);
		const backgroundIntervalMs = options.backgroundCheckIntervalMs ?? DEFAULT_BACKGROUND_CHECK_INTERVAL_MS;

		const watcher = new ModelsConfigWatcher(modelsPath);
		const manager = new TokenCacheManager({ ...options, env: targetEnv });

		const groupsByKey = new Map<string, ProviderCommandGroup>();
		const groupByProvider = new Map<string, ProviderCommandGroup>();
		/** Providers currently overlaid via `pi.registerProvider` (`providerId -> envVar`). */
		const registeredProviders = new Map<string, string>();
		const lastNotifiedErrors = new Map<string, { message: string; atMs: number }>();
		const nowSec = options.nowSec ?? (() => Math.floor(Date.now() / 1000));

		let shutdownController = new AbortController();
		let backgroundTimer: ReturnType<typeof setInterval> | undefined;

		function applyEntry(group: ProviderCommandGroup, entry: CacheEntry): void {
			targetEnv[group.envVar] = entry.token;
			for (const providerId of group.providerIds) {
				if (registeredProviders.get(providerId) !== group.envVar) {
					pi.registerProvider(providerId, { apiKey: `$${group.envVar}` });
					registeredProviders.set(providerId, group.envVar);
				}
			}
		}

		function unregisterOverlay(providerId: string): void {
			if (!registeredProviders.has(providerId)) return;
			registeredProviders.delete(providerId);
			try {
				pi.unregisterProvider(providerId);
			} catch {
				// Ignore if Pi already removed the provider.
			}
		}

		function clearGroupOverlay(group: ProviderCommandGroup): void {
			delete targetEnv[group.envVar];
			for (const providerId of group.providerIds) {
				unregisterOverlay(providerId);
			}
		}

		function syncConfig(): void {
			const changed = watcher.reloadIfChanged();
			if (changed || groupsByKey.size === 0) {
				const groups = watcher.getGroups();
				const nextKeys = new Set<string>();
				const nextProviders = new Map<string, ProviderCommandGroup>();

				groupsByKey.clear();
				for (const group of groups) {
					nextKeys.add(group.key);
					groupsByKey.set(group.key, group);
					for (const providerId of group.providerIds) {
						nextProviders.set(providerId, group);
					}
				}

				// Remove overlays for providers that were removed or no longer use `!command`.
				for (const [providerId, prevEnvVar] of [...registeredProviders]) {
					const nextGroup = nextProviders.get(providerId);
					if (!nextGroup) {
						unregisterOverlay(providerId);
						continue;
					}
					if (nextGroup.envVar !== prevEnvVar) {
						const valid = manager.peekValidSync(nextGroup.key);
						if (valid) {
							applyEntry(nextGroup, valid);
						} else {
							unregisterOverlay(providerId);
						}
					}
				}

				groupByProvider.clear();
				for (const [providerId, group] of nextProviders) {
					groupByProvider.set(providerId, group);
				}
			}

			// Synchronously attach any group that already has a valid token in memory or on disk,
			// and remove overlays for any group whose token has expired.
			for (const group of groupsByKey.values()) {
				const valid = manager.peekValidSync(group.key);
				if (valid) {
					applyEntry(group, valid);
				} else {
					clearGroupOverlay(group);
				}
			}
		}

		async function ensureGroupFresh(
			group: ProviderCommandGroup,
			opts?: { forceRefresh?: boolean; notifyCtx?: ExtensionContext },
		): Promise<CacheEntry | undefined> {
			try {
				const entry = await manager.getToken(group.key, group.command, {
					forceRefresh: opts?.forceRefresh,
					signal: shutdownController.signal,
				});
				if (entry) {
					lastNotifiedErrors.delete(group.key);
					applyEntry(group, entry);
					return entry;
				}
				// Non-cacheable opaque token when fallbackTtlSec === 0: leave models.json intact.
				clearGroupOverlay(group);
				return undefined;
			} catch (err: unknown) {
				if (shutdownController.signal.aborted) return undefined;
				if (!manager.peekValidSync(group.key)) {
					clearGroupOverlay(group);
				}
				const message = err instanceof Error ? err.message : String(err);
				const nowMs = Date.now();
				const dedupeWindowMs = Math.max(manager.failureCooldownMs, 5_000);
				const prev = lastNotifiedErrors.get(group.key);
				const shouldNotify =
					opts?.forceRefresh === true || !prev || prev.message !== message || nowMs - prev.atMs >= dedupeWindowMs;
				if (shouldNotify && opts?.notifyCtx?.ui?.notify) {
					lastNotifiedErrors.set(group.key, { message, atMs: nowMs });
					opts.notifyCtx.ui.notify(
						`token-cache: failed to refresh token for ${group.providerIds.join(", ")}: ${message}`,
						"warning",
					);
				}
				return undefined;
			}
		}

		async function refreshNeededGroups(opts?: {
			activeProvider?: string;
			notifyCtx?: ExtensionContext;
			proactiveOnly?: boolean;
		}): Promise<void> {
			syncConfig();
			const activeGroup = opts?.activeProvider ? groupByProvider.get(opts.activeProvider) : undefined;
			const targets = activeGroup ? [activeGroup] : [...groupsByKey.values()];

			await Promise.all(
				targets.map(async (group) => {
					const valid = manager.peekValidSync(group.key);
					if (!manager.needsRefresh(group.key)) {
						// Still ensure env var and overlay are applied (e.g. new provider after /refresh-models).
						if (valid) applyEntry(group, valid);
						return;
					}
					// Background timers only proactively renew still-valid tokens inside their
					// refresh window, avoiding thundering herds from idle sessions when expired.
					if (opts?.proactiveOnly && !valid) {
						return;
					}
					await ensureGroupFresh(group, { notifyCtx: opts?.notifyCtx });
				}),
			);
		}

		function startBackgroundTimer(): void {
			if (backgroundTimer || backgroundIntervalMs <= 0) return;
			backgroundTimer = setInterval(() => {
				if (shutdownController.signal.aborted) return;
				void refreshNeededGroups({ proactiveOnly: true });
			}, backgroundIntervalMs);
			backgroundTimer.unref?.();
		}

		function stopBackgroundTimer(): void {
			if (!backgroundTimer) return;
			clearInterval(backgroundTimer);
			backgroundTimer = undefined;
		}

		function formatStatus(): string {
			syncConfig();
			const lines: string[] = [`Token cache dir: ${manager.cacheDir}`];
			if (groupsByKey.size === 0) {
				lines.push(`No !command providers found in ${watcher.path}.`);
				return lines.join("\n");
			}

			const now = nowSec();
			for (const group of groupsByKey.values()) {
				const status = manager.getStatus(group.key);
				const activeCount = group.providerIds.filter(
					(id) => registeredProviders.get(id) === group.envVar,
				).length;
				const overlayLabel =
					activeCount === group.providerIds.length
						? "active"
						: activeCount > 0
							? `partial (${activeCount}/${group.providerIds.length})`
							: "pending";

				let ttlInfo = "cold";
				if (status.nonCacheable) {
					ttlInfo = "uncached (opaque token, fallback TTL disabled)";
				} else if (status.entry) {
					const expIn = formatDurationSec(status.entry.expiresAt - now);
					const refIn = formatDurationSec(status.entry.refreshAt - now);
					ttlInfo = `${status.entry.kind}, expires in ${expIn} (refresh in ${refIn})`;
				}

				const { memoryHits, fileHits, refreshes, coalesced, staleFallbacks, errors } = status.stats;
				const statsText = `hits=${memoryHits}mem/${fileHits}disk refreshes=${refreshes}` +
					(coalesced > 0 ? ` coalesced=${coalesced}` : "") +
					(staleFallbacks > 0 ? ` stale=${staleFallbacks}` : "") +
					(errors > 0 ? ` errors=${errors}` : "");

				lines.push(
					`- [${group.key}] ${group.providerIds.join(", ")} (${overlayLabel}): ${ttlInfo} | ${statsText}`,
				);
				if (status.lastError) {
					lines.push(`  last error: ${status.lastError}`);
				}
			}
			return lines.join("\n");
		}

		// Initial synchronous pass during extension load:
		// If the cache is already warm on disk, register overlays immediately (<1ms) so
		// Pi never invokes execSync even on the first request.
		syncConfig();

		pi.on("session_start", () => {
			if (shutdownController.signal.aborted) {
				shutdownController = new AbortController();
			}
			syncConfig();
			startBackgroundTimer();
			// Warm cold or expiring tokens in the background without blocking startup.
			void refreshNeededGroups();
		});

		pi.on("before_agent_start", async (_event, ctx) => {
			await refreshNeededGroups({ activeProvider: ctx.model?.provider, notifyCtx: ctx });
		});

		pi.on("context", async (_event, ctx) => {
			await refreshNeededGroups({ activeProvider: ctx.model?.provider, notifyCtx: ctx });
		});

		pi.on("model_select", (event) => {
			syncConfig();
			const group = event.model?.provider ? groupByProvider.get(event.model.provider) : undefined;
			if (group && manager.needsRefresh(group.key)) {
				void ensureGroupFresh(group);
			}
		});

		pi.on("session_shutdown", () => {
			stopBackgroundTimer();
			shutdownController.abort(new Error("Session shutting down"));
		});

		pi.registerCommand("token-cache", {
			description: "Inspect, refresh, or clear cached !command API key tokens (status | refresh | clear)",
			getArgumentCompletions: (prefix: string) => {
				const trimmed = prefix.trim().toLowerCase();
				const matches = SUBCOMMANDS.filter((cmd) => cmd.startsWith(trimmed));
				return matches.length > 0 ? matches.map((value) => ({ value, label: value })) : null;
			},
			handler: async (args, ctx) => {
				const sub = (args.trim().toLowerCase() || "status") as string;

				if (sub === "status") {
					ctx.ui.notify(formatStatus(), "info");
					return;
				}

				if (sub === "refresh") {
					syncConfig();
					if (groupsByKey.size === 0) {
						ctx.ui.notify(`No !command providers found in ${watcher.path}.`, "info");
						return;
					}
					let ok = 0;
					let failed = 0;
					await Promise.all(
						[...groupsByKey.values()].map(async (group) => {
							const entry = await ensureGroupFresh(group, { forceRefresh: true, notifyCtx: ctx });
							if (entry) ok++;
							else failed++;
						}),
					);
					ctx.ui.notify(
						`Refreshed ${ok}/${groupsByKey.size} token group(s)${failed > 0 ? ` (${failed} failed)` : ""}.\n${formatStatus()}`,
						failed > 0 ? "warning" : "info",
					);
					return;
				}

				if (sub === "clear") {
					syncConfig();
					const removed = manager.clear();
					lastNotifiedErrors.clear();
					for (const group of groupsByKey.values()) {
						clearGroupOverlay(group);
					}
					for (const providerId of [...registeredProviders.keys()]) {
						unregisterOverlay(providerId);
					}
					ctx.ui.notify(
						`Cleared ${removed} cached token file(s) from ${manager.cacheDir}. Tokens will refresh on the next request.`,
						"info",
					);
					return;
				}

				ctx.ui.notify("Usage: /token-cache [status|refresh|clear]", "warning");
			},
		});
	};
}

export default createTokenCacheExtension();
