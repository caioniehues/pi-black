import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type CacheTtlMode, resolveCacheTtlMode } from "./cache-optimizer.ts";

export type CacheTtl = CacheTtlMode;

export const CACHE_TTL_ENTRY_TYPE = "pi-black:cache-ttl";
const STATUS_KEY = "pi-black-cache-ttl";
const BLACK_ENV_KEY = "PI_BLACK_CACHE_TTL";
const PI_ENV_KEY = "PI_CACHE_RETENTION";

interface SessionEntryLike {
	type?: string;
	customType?: string;
	data?: { ttl?: unknown };
}

export function readCacheTtl(
	branch: readonly unknown[],
): CacheTtl | undefined {
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i] as SessionEntryLike | undefined;
		if (entry?.type === "custom" && entry.customType === CACHE_TTL_ENTRY_TYPE) {
			const ttl = entry.data?.ttl;
			if (ttl === "auto" || ttl === "1h" || ttl === "5m") return ttl;
			return undefined;
		}
	}
	return undefined;
}

export function currentCacheTtl(
	env: NodeJS.ProcessEnv = process.env,
): CacheTtl {
	return resolveCacheTtlMode(env);
}

export function setCacheTtl(
	ttl: CacheTtl,
	env: NodeJS.ProcessEnv = process.env,
): void {
	env[BLACK_ENV_KEY] = ttl;
	if (ttl === "1h") {
		env[PI_ENV_KEY] = "long";
	} else if (ttl === "5m") {
		env[PI_ENV_KEY] = "short";
	} else {
		delete env[PI_ENV_KEY];
	}
}

export function nextCacheTtlCycle(current: CacheTtl): CacheTtl {
	if (current === "auto") return "1h";
	if (current === "1h") return "5m";
	return "auto";
}

export function applyCacheTtlStatus(
	ctx: {
		hasUI?: boolean;
		ui?: { setStatus?(key: string, value: string | undefined): void };
	},
	env: NodeJS.ProcessEnv = process.env,
): void {
	if (ctx.hasUI && typeof ctx.ui?.setStatus === "function") {
		const mode = currentCacheTtl(env);
		ctx.ui.setStatus(
			STATUS_KEY,
			mode === "1h" ? "cache:1h" : mode === "auto" ? "cache:auto" : undefined,
		);
	}
}

/**
 * Restores any session-saved Anthropic prompt-cache TTL mode (`auto`, `5m`, or
 * `1h`) on session start. Defaults to hybrid `auto` mode (1h on tools+system,
 * 5m on messages auto-promoting to 1h above 25k tokens).
 */
export function registerCacheTtl(
	pi: ExtensionAPI,
	env: NodeJS.ProcessEnv = process.env,
): void {
	pi.on("session_start", (_event, ctx) => {
		const saved = readCacheTtl(ctx.sessionManager.getBranch());
		if (saved) setCacheTtl(saved, env);
		applyCacheTtlStatus(ctx, env);
	});
}
