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

export function syncPiCacheRetention(
	ttl: CacheTtl | undefined,
	env: NodeJS.ProcessEnv = process.env,
): void {
	if (ttl === "1h") {
		env[PI_ENV_KEY] = "long";
	} else if (ttl === "5m") {
		env[PI_ENV_KEY] = "short";
	} else {
		delete env[PI_ENV_KEY];
	}
}

export function setCacheTtl(
	ttl: CacheTtl,
	env: NodeJS.ProcessEnv = process.env,
): void {
	env[BLACK_ENV_KEY] = ttl;
	syncPiCacheRetention(ttl, env);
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

export interface CacheTtlController {
	syncBaseline(): void;
}

/**
 * Restores any session-saved Anthropic prompt-cache TTL mode (`auto`, `5m`, or
 * `1h`) on session start and `/tree` navigation, and restores the process
 * baseline on `session_shutdown` (or when switching to a branch/session without
 * a saved TTL) so a session-level `/pi-black ttl 1h` never leaks into `/new`
 * or `/resume` sessions.
 */
export function registerCacheTtl(
	pi: ExtensionAPI,
	env: NodeJS.ProcessEnv = process.env,
): CacheTtlController {
	let baselineBlackTtl = env[BLACK_ENV_KEY];
	let baselinePiRetention = env[PI_ENV_KEY];

	const restoreBaseline = () => {
		if (baselineBlackTtl === undefined) delete env[BLACK_ENV_KEY];
		else env[BLACK_ENV_KEY] = baselineBlackTtl;
		if (baselinePiRetention === undefined) delete env[PI_ENV_KEY];
		else env[PI_ENV_KEY] = baselinePiRetention;
	};

	const syncFromBranch = (ctx: {
		hasUI?: boolean;
		ui?: { setStatus?(key: string, value: string | undefined): void };
		sessionManager: { getBranch(): readonly unknown[] };
	}) => {
		const saved = readCacheTtl(ctx.sessionManager.getBranch());
		if (saved) {
			setCacheTtl(saved, env);
		} else {
			restoreBaseline();
		}
		applyCacheTtlStatus(ctx, env);
	};

	pi.on("session_start", (_event, ctx) => {
		syncFromBranch(ctx);
	});

	pi.on("session_tree", (_event, ctx) => {
		syncFromBranch(ctx);
	});

	pi.on("session_shutdown", () => {
		restoreBaseline();
	});

	return {
		syncBaseline() {
			baselineBlackTtl = env[BLACK_ENV_KEY];
			baselinePiRetention = env[PI_ENV_KEY];
		},
	};
}
