import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface ProviderCommandGroup {
	/** 16-char SHA-256 hex digest identifying `command`. */
	key: string;
	/** Shell command without the leading `!`. */
	command: string;
	/** Environment variable name used in Pi's `$ENV_VAR` provider overlay. */
	envVar: string;
	/** Sorted provider IDs from models.json sharing this exact `!command`. */
	providerIds: string[];
}

export function getDefaultModelsJsonPath(env: NodeJS.ProcessEnv = process.env): string {
	const agentDir = env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
	return join(agentDir, "models.json");
}

export function hashCommand(command: string): string {
	return createHash("sha256").update(command).digest("hex").slice(0, 16);
}

export function envVarForCommandKey(key: string): string {
	return `PI_TOKEN_CACHE_${key.toUpperCase()}`;
}

/**
 * Parse a `models.json` payload and group every provider whose `apiKey` is a
 * leading `!command` by exact command text.
 */
export function parseCommandProviders(content: string): ProviderCommandGroup[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(content);
	} catch {
		return [];
	}
	if (!parsed || typeof parsed !== "object") return [];

	const providers = (parsed as { providers?: unknown }).providers;
	if (!providers || typeof providers !== "object") return [];

	const byCommand = new Map<string, string[]>();
	for (const [providerId, rawConfig] of Object.entries(providers as Record<string, unknown>)) {
		if (!rawConfig || typeof rawConfig !== "object") continue;
		const apiKey = (rawConfig as { apiKey?: unknown }).apiKey;
		if (typeof apiKey !== "string" || !apiKey.startsWith("!")) continue;
		const command = apiKey.slice(1);
		if (!command.trim()) continue;

		const list = byCommand.get(command) ?? [];
		list.push(providerId);
		byCommand.set(command, list);
	}

	const groups: ProviderCommandGroup[] = [];
	for (const [command, providerIds] of byCommand) {
		const key = hashCommand(command);
		groups.push({
			key,
			command,
			envVar: envVarForCommandKey(key),
			providerIds: providerIds.sort(),
		});
	}
	groups.sort((a, b) => a.key.localeCompare(b.key));
	return groups;
}

/**
 * Watches `models.json` via lightweight `statSync` mtime+size checks and only
 * re-reads/parses the file when it actually changes.
 */
export class ModelsConfigWatcher {
	private readonly modelsPath: string;
	private lastMtimeMs: number | undefined;
	private lastSize: number | undefined;
	private exists = false;
	private groups: ProviderCommandGroup[] = [];

	constructor(modelsPath: string) {
		this.modelsPath = modelsPath;
	}

	get path(): string {
		return this.modelsPath;
	}

	getGroups(): ProviderCommandGroup[] {
		return this.groups;
	}

	/**
	 * Reload `models.json` if it was created, modified, or removed since the last
	 * check. Returns true if the parsed groups may have changed.
	 */
	reloadIfChanged(): boolean {
		let mtimeMs: number;
		let size: number;
		try {
			const st = statSync(this.modelsPath);
			mtimeMs = st.mtimeMs;
			size = st.size;
		} catch {
			if (!this.exists && this.groups.length === 0) return false;
			this.exists = false;
			this.lastMtimeMs = undefined;
			this.lastSize = undefined;
			this.groups = [];
			return true;
		}

		if (this.exists && this.lastMtimeMs === mtimeMs && this.lastSize === size) {
			return false;
		}

		try {
			const content = readFileSync(this.modelsPath, "utf8");
			this.groups = parseCommandProviders(content);
			this.exists = true;
			this.lastMtimeMs = mtimeMs;
			this.lastSize = size;
			return true;
		} catch {
			return false;
		}
	}
}
