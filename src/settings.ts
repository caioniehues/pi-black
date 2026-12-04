import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CacheTtl } from "./cache-ttl.ts";
import { syncPiCacheRetention } from "./cache-ttl.ts";
import { atomicWriteFile, isObject, resolvePiAgentDir } from "./utils.ts";

export type SettingType = "enum" | "boolean" | "number";

export interface SettingSpec {
	key: string;
	envVar: string;
	type: SettingType;
	options?: readonly string[];
	defaultValue: string | boolean | number;
	min?: number;
	max?: number;
	description: string;
}

export const SETTINGS_SPECS: readonly SettingSpec[] = [
	{
		key: "contextWindowCap",
		envVar: "PI_BLACK_CONTEXT_WINDOW_CAP",
		type: "number",
		defaultValue: 400_000,
		min: 0,
		description: "Cap 1M Anthropic context window to this many tokens (0 = native 1M; /reload to apply)",
	},
	{
		key: "cacheTtl",
		envVar: "PI_BLACK_CACHE_TTL",
		type: "enum",
		options: ["auto", "5m", "1h"],
		defaultValue: "5m",
		description: "Prompt-cache TTL strategy (auto = 1h prefix, 5m->1h messages)",
	},
	{
		key: "thinkingDisplay",
		envVar: "PI_BLACK_THINKING_DISPLAY",
		type: "enum",
		options: ["omitted", "summarized", "preserve"],
		defaultValue: "summarized",
		description: "Adaptive thinking display (omitted = faster TTFT, summarized = visible)",
	},
	{
		key: "contextManagement",
		envVar: "PI_BLACK_CONTEXT_MANAGEMENT",
		type: "enum",
		options: ["cc", "aggressive", "compact", "off"],
		defaultValue: "cc",
		description: "Server-side context editing (cc / aggressive / compact_20260112 / off)",
	},
	{
		key: "serverCompactTrigger",
		envVar: "PI_BLACK_SERVER_COMPACT_TRIGGER",
		type: "number",
		defaultValue: 150_000,
		min: 50_000,
		description: "Input token threshold for server-side compact_20260112 (min 50,000)",
	},
	{
		key: "effortGovernorThreshold",
		envVar: "PI_BLACK_EFFORT_GOVERNOR_THRESHOLD",
		type: "number",
		defaultValue: 0.8,
		min: 0,
		max: 1,
		description: "5h quota ratio (0-1) to step trailing effort down to medium (0 = off)",
	},
	{
		key: "autoTtlThreshold",
		envVar: "PI_BLACK_AUTO_TTL_THRESHOLD",
		type: "number",
		defaultValue: 25_000,
		min: 0,
		description: "Prompt tokens where auto TTL promotes messages to 1h",
	},
	{
		key: "pinSystemPrefix",
		envVar: "PI_BLACK_PIN_SYSTEM_PREFIX",
		type: "boolean",
		defaultValue: true,
		description: "Quarantine small mid-session system mutations into <system-update>",
	},
	{
		key: "canonicalTools",
		envVar: "PI_BLACK_CANONICAL_TOOLS",
		type: "boolean",
		defaultValue: true,
		description: "Alphabetically sort tools and JSON-schema object keys",
	},
	{
		key: "splitSystem",
		envVar: "PI_BLACK_SPLIT_SYSTEM",
		type: "boolean",
		defaultValue: true,
		description: "Split static system instructions from <project_context>/<skills>/<cwd>",
	},
	{
		key: "anchorBreakpoint",
		envVar: "PI_BLACK_ANCHOR_BREAKPOINT",
		type: "boolean",
		defaultValue: true,
		description: "Add quantized 8-message conversation anchor breakpoint",
	},
	{
		key: "thinkingBinding",
		envVar: "PI_BLACK_THINKING_BINDING",
		type: "boolean",
		defaultValue: true,
		description: "Strip stale thinking blocks after system/tool prefix changes",
	},
	{
		key: "scrubHarnessIdentity",
		envVar: "PI_BLACK_SCRUB_HARNESS_IDENTITY",
		type: "boolean",
		defaultValue: true,
		description: "Replace exact stock Pi harness identity sentence in system prompt",
	},
	{
		key: "microcompact",
		envVar: "PI_BLACK_MICROCOMPACT",
		type: "boolean",
		defaultValue: true,
		description: "Clear stale/superseded tool results when cache is cold",
	},
	{
		key: "warmMicrocompact",
		envVar: "PI_BLACK_WARM_MICROCOMPACT",
		type: "boolean",
		defaultValue: false,
		description: "Prune stale tool outputs even while cache is warm once >=40k tokens are reclaimable",
	},
	{
		key: "warmMinReclaimTokens",
		envVar: "PI_BLACK_WARM_MIN_RECLAIM_TOKENS",
		type: "number",
		defaultValue: 40_000,
		min: 1,
		description: "Minimum reclaimable tokens before a warm microcompaction sweep runs",
	},
	{
		key: "dedupReads",
		envVar: "PI_BLACK_DEDUP_READS",
		type: "boolean",
		defaultValue: true,
		description: "Collapse byte-identical and subset duplicate file reads at ingestion",
	},
	{
		key: "dedupImages",
		envVar: "PI_BLACK_DEDUP_IMAGES",
		type: "boolean",
		defaultValue: true,
		description: "Collapse byte-identical duplicate images in tool results at ingestion",
	},
	{
		key: "filesApiImages",
		envVar: "PI_BLACK_FILES_API_IMAGES",
		type: "boolean",
		defaultValue: true,
		description: "Offload base64 images (>=8 KB) to Anthropic Files API file_id references (persisted per session)",
	},
	{
		key: "dynamicEffort",
		envVar: "PI_BLACK_DYNAMIC_EFFORT",
		type: "boolean",
		defaultValue: false,
		description: "Step trailing mid-convo effort to medium on mechanical/confirmation turns (opt-in)",
	},
	{
		key: "maxIdleWarmPings",
		envVar: "PI_BLACK_MAX_IDLE_WARM_PINGS",
		type: "number",
		defaultValue: 3,
		min: 0,
		description: "Max consecutive unattended CacheWarmer pings while idle (0 = unlimited)",
	},
	{
		key: "evictColdImages",
		envVar: "PI_BLACK_EVICT_COLD_IMAGES",
		type: "boolean",
		defaultValue: true,
		description: "Evict older tool-generated images on cold cache (keeps 2 newest)",
	},
	{
		key: "toolHygiene",
		envVar: "PI_BLACK_TOOL_HYGIENE",
		type: "boolean",
		defaultValue: true,
		description: "Strip ANSI escapes and progress-bar spinners from non-read tools",
	},
	{
		key: "maxToolResultChars",
		envVar: "PI_BLACK_MAX_TOOL_RESULT_CHARS",
		type: "number",
		defaultValue: 24_000,
		min: 0,
		description: "Spill non-read tool outputs larger than this to disk (0 = off)",
	},
	{
		key: "streamIdleTimeoutMs",
		envVar: "PI_BLACK_STREAM_IDLE_TIMEOUT_MS",
		type: "number",
		defaultValue: 90_000,
		min: 0,
		description: "Abort silently stalled SSE streams after ms (0 = off)",
	},
	{
		key: "footerStatus",
		envVar: "PI_BLACK_FOOTER_STATUS",
		type: "boolean",
		defaultValue: true,
		description: "Show live quota & cache-warmth pill in Pi footer",
	},
	{
		key: "driftAlerts",
		envVar: "PI_BLACK_DRIFT_ALERTS",
		type: "boolean",
		defaultValue: true,
		description: "Show warning toast on the exact turn prefix drift occurs",
	},
	{
		key: "persistStats",
		envVar: "PI_BLACK_PERSIST_STATS",
		type: "boolean",
		defaultValue: true,
		description: "Persist anonymous daily aggregate counters for /pi-black stats",
	},
	{
		key: "prefixCacheCompaction",
		envVar: "PI_BLACK_PREFIX_CACHE_COMPACTION",
		type: "boolean",
		defaultValue: true,
		description: "Enable built-in Anthropic prefix-cache compaction (off if using standalone)",
	},
	{
		key: "prefixCacheBackground",
		envVar: "PI_BLACK_PREFIX_CACHE_BACKGROUND",
		type: "boolean",
		defaultValue: true,
		description: "Pre-summarize in background before compaction (requires prefixCacheCompaction)",
	},
	{
		key: "prefixCacheBackgroundAt",
		envVar: "PI_BLACK_PREFIX_CACHE_BACKGROUND_AT",
		type: "number",
		defaultValue: 0.7,
		min: 0.3,
		max: 0.95,
		description: "Context fraction (0.3-0.95) to start background pre-compaction",
	},
] as const;

const SPEC_BY_KEY = new Map<string, SettingSpec>(
	SETTINGS_SPECS.map((spec) => [spec.key.toLowerCase(), spec]),
);

export function findSettingSpec(key: string): SettingSpec | undefined {
	return SPEC_BY_KEY.get(key.trim().toLowerCase());
}

export function defaultSettingsPath(
	env: NodeJS.ProcessEnv = process.env,
): string {
	return join(resolvePiAgentDir(env), "pi-black.json");
}

function readConfigRoot(filePath: string): Record<string, unknown> {
	try {
		if (!existsSync(filePath)) return {};
		const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
		return isObject(parsed) ? parsed : {};
	} catch {
		return {};
	}
}

export function readSavedSettings(
	filePath: string,
): Record<string, string | boolean | number> {
	const root = readConfigRoot(filePath);
	const raw = isObject(root.settings) ? root.settings : {};
	const out: Record<string, string | boolean | number> = {};
	for (const spec of SETTINGS_SPECS) {
		const val = raw[spec.key];
		if (val === undefined) continue;
		const parsed = parseSettingValue(spec, val);
		if (parsed.ok) out[spec.key] = parsed.value;
	}
	return out;
}

export function writeSavedSettings(
	filePath: string,
	settings: Record<string, string | boolean | number>,
): void {
	const root = readConfigRoot(filePath);
	const nextRoot: Record<string, unknown> = {
		...root,
		settings,
	};
	atomicWriteFile(filePath, `${JSON.stringify(nextRoot, null, 2)}\n`);
}

export function parseSettingValue(
	spec: SettingSpec,
	raw: unknown,
): { ok: true; value: string | boolean | number } | { ok: false; error: string } {
	if (spec.type === "boolean") {
		if (typeof raw === "boolean") return { ok: true, value: raw };
		const s = String(raw).trim().toLowerCase();
		if (s === "1" || s === "true" || s === "yes" || s === "on") {
			return { ok: true, value: true };
		}
		if (s === "0" || s === "false" || s === "no" || s === "off") {
			return { ok: true, value: false };
		}
		return {
			ok: false,
			error: `Invalid boolean "${String(raw)}" for ${spec.key}. Use on/off or true/false.`,
		};
	}

	if (spec.type === "enum") {
		const s = String(raw).trim().toLowerCase();
		if (spec.options?.includes(s)) return { ok: true, value: s };
		return {
			ok: false,
			error: `Invalid value "${String(raw)}" for ${spec.key}. Allowed: ${spec.options?.join(", ")}.`,
		};
	}

	const trimmed = typeof raw === "number" ? "" : String(raw).trim();
	const num =
		typeof raw === "number"
			? raw
			: trimmed.length === 0
				? Number.NaN
				: Number(trimmed);
	if (!Number.isFinite(num)) {
		return {
			ok: false,
			error: `Invalid number "${String(raw)}" for ${spec.key}.`,
		};
	}
	if (spec.min !== undefined && num < spec.min) {
		return {
			ok: false,
			error: `${spec.key} must be >= ${spec.min}.`,
		};
	}
	if (spec.max !== undefined && num > spec.max) {
		return {
			ok: false,
			error: `${spec.key} must be <= ${spec.max}.`,
		};
	}
	return { ok: true, value: num };
}

function toEnvString(spec: SettingSpec, value: string | boolean | number): string {
	if (spec.type === "boolean") return value ? "1" : "0";
	return String(value);
}

// Prefix-cache settings are read directly from `pi-black.json` by
// `loadPrefixCacheConfig` so global settings never shadow project `.pi/pi-black.json`.
const PREFIX_CACHE_SETTING_KEYS = new Set([
	"prefixCacheCompaction",
	"prefixCacheBackground",
	"prefixCacheBackgroundAt",
]);

/**
 * Applies saved settings from `~/.pi/agent/pi-black.json` to `env` without
 * overriding variables already explicitly set in the process environment.
 */
export function applySavedSettingsToEnv(
	filePath = defaultSettingsPath(),
	env: NodeJS.ProcessEnv = process.env,
): number {
	const saved = readSavedSettings(filePath);
	let applied = 0;
	for (const spec of SETTINGS_SPECS) {
		if (!(spec.key in saved)) continue;
		if (PREFIX_CACHE_SETTING_KEYS.has(spec.key)) continue;
		if (env[spec.envVar] !== undefined) continue;
		env[spec.envVar] = toEnvString(spec, saved[spec.key]);
		if (spec.key === "cacheTtl" && env.PI_CACHE_RETENTION === undefined) {
			syncPiCacheRetention(saved[spec.key] as CacheTtl, env);
		}
		applied++;
	}
	return applied;
}

function readLegacyPrefixCacheFallback(
	filePath: string,
): Record<string, string | boolean | number> {
	const root = readConfigRoot(filePath);
	const section = root.prefixCacheCompaction;
	const fallback: Record<string, string | boolean | number> = {};
	if (typeof section === "boolean") {
		fallback.prefixCacheCompaction = section;
	} else if (isObject(section)) {
		if (typeof section.enabled === "boolean") {
			fallback.prefixCacheCompaction = section.enabled;
		}
		if (typeof section.background === "boolean") {
			fallback.prefixCacheBackground = section.background;
		}
		if (
			typeof section.backgroundAt === "number" &&
			Number.isFinite(section.backgroundAt)
		) {
			fallback.prefixCacheBackgroundAt = section.backgroundAt;
		}
	}
	return fallback;
}

export function getEffectiveSettingValue(
	spec: SettingSpec,
	saved: Record<string, string | boolean | number>,
	env: NodeJS.ProcessEnv = process.env,
	legacyFallback?: Record<string, string | boolean | number>,
): { value: string | boolean | number; source: "env" | "saved" | "default" } {
	const envRaw = env[spec.envVar];
	if (envRaw !== undefined) {
		const parsed = parseSettingValue(spec, envRaw);
		if (parsed.ok) {
			const isSavedMatch =
				spec.key in saved && saved[spec.key] === parsed.value;
			return { value: parsed.value, source: isSavedMatch ? "saved" : "env" };
		}
	}
	if (spec.key in saved) {
		return { value: saved[spec.key], source: "saved" };
	}
	if (legacyFallback && spec.key in legacyFallback) {
		return { value: legacyFallback[spec.key], source: "saved" };
	}
	return { value: spec.defaultValue, source: "default" };
}

export function updateSavedSetting(
	key: string,
	rawValue: unknown,
	filePath = defaultSettingsPath(),
	env: NodeJS.ProcessEnv = process.env,
): { ok: true; spec: SettingSpec; value: string | boolean | number } | { ok: false; error: string } {
	const spec = findSettingSpec(key);
	if (!spec) {
		return {
			ok: false,
			error: `Unknown setting "${key}". Run /pi-black settings show to list valid keys.`,
		};
	}
	const parsed = parseSettingValue(spec, rawValue);
	if (!parsed.ok) return parsed;

	const saved = readSavedSettings(filePath);
	saved[spec.key] = parsed.value;
	writeSavedSettings(filePath, saved);
	if (!PREFIX_CACHE_SETTING_KEYS.has(spec.key)) {
		env[spec.envVar] = toEnvString(spec, parsed.value);
		if (spec.key === "cacheTtl") {
			syncPiCacheRetention(parsed.value as CacheTtl, env);
		}
	}
	return { ok: true, spec, value: parsed.value };
}

function clearLegacyPrefixCacheFallback(
	filePath: string,
	keys?: readonly string[],
): void {
	const root = readConfigRoot(filePath);
	if (root.prefixCacheCompaction === undefined) return;
	const section = root.prefixCacheCompaction;
	if (
		keys !== undefined &&
		typeof section === "boolean" &&
		!keys.includes("prefixCacheCompaction")
	) {
		return;
	}
	if (keys === undefined || !isObject(section)) {
		delete root.prefixCacheCompaction;
	} else {
		const fieldByKey: Record<string, string> = {
			prefixCacheCompaction: "enabled",
			prefixCacheBackground: "background",
			prefixCacheBackgroundAt: "backgroundAt",
		};
		for (const key of keys) {
			const field = fieldByKey[key];
			if (field) delete section[field];
		}
		if (Object.keys(section).length === 0) delete root.prefixCacheCompaction;
	}
	atomicWriteFile(filePath, `${JSON.stringify(root, null, 2)}\n`);
}

export function resetSavedSettings(
	key?: string,
	filePath = defaultSettingsPath(),
	env: NodeJS.ProcessEnv = process.env,
): { ok: true; resetKeys: string[] } | { ok: false; error: string } {
	const saved = readSavedSettings(filePath);
	if (key) {
		const spec = findSettingSpec(key);
		if (!spec) {
			return { ok: false, error: `Unknown setting "${key}".` };
		}
		delete saved[spec.key];
		delete env[spec.envVar];
		if (spec.key === "cacheTtl") delete env.PI_CACHE_RETENTION;
		writeSavedSettings(filePath, saved);
		if (PREFIX_CACHE_SETTING_KEYS.has(spec.key)) {
			clearLegacyPrefixCacheFallback(filePath, [spec.key]);
		}
		return { ok: true, resetKeys: [spec.key] };
	}
	for (const spec of SETTINGS_SPECS) {
		delete env[spec.envVar];
	}
	delete env.PI_CACHE_RETENTION;
	writeSavedSettings(filePath, {});
	clearLegacyPrefixCacheFallback(filePath);
	return { ok: true, resetKeys: SETTINGS_SPECS.map((s) => s.key) };
}

export function formatSettingValue(value: string | boolean | number): string {
	if (typeof value === "boolean") return value ? "on" : "off";
	return String(value);
}

export function formatSettingsSummary(
	filePath = defaultSettingsPath(),
	env: NodeJS.ProcessEnv = process.env,
): string {
	const saved = readSavedSettings(filePath);
	const legacy = readLegacyPrefixCacheFallback(filePath);
	const lines = [`Pi Black Settings (${filePath}):`];
	for (const spec of SETTINGS_SPECS) {
		const eff = getEffectiveSettingValue(spec, saved, env, legacy);
		const tag = eff.source === "default" ? "" : ` [${eff.source}]`;
		lines.push(
			`  ${spec.key}: ${formatSettingValue(eff.value)}${tag} — ${spec.description}`,
		);
	}
	lines.push(
		"Tip: /pi-black settings (interactive) · /pi-black settings <key> <value> · /pi-black settings reset [key]",
	);
	return lines.join("\n");
}

export interface SettingsDialogUI {
	select?(title: string, options: string[]): Promise<string | undefined>;
	input?(title: string, placeholder?: string): Promise<string | undefined>;
	notify(message: string, type?: "info" | "warning" | "error"): void;
}

/**
 * Interactive TUI settings picker driven by Pi's `ctx.ui.select` and
 * `ctx.ui.input`. Persists changes to `~/.pi/agent/pi-black.json` and updates
 * live runtime env immediately without requiring a restart.
 */
export async function runInteractiveSettingsMenu(
	ui: SettingsDialogUI,
	filePath = defaultSettingsPath(),
	env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
	if (typeof ui.select !== "function") {
		ui.notify(formatSettingsSummary(filePath, env), "info");
		return;
	}

	const changed: string[] = [];
	const RESET_LABEL = "[Reset all to defaults]";
	const DONE_LABEL = "[Done]";

	for (;;) {
		const saved = readSavedSettings(filePath);
		const legacy = readLegacyPrefixCacheFallback(filePath);
		const labelToSpec = new Map<string, SettingSpec>();
		const options: string[] = [];
		for (const spec of SETTINGS_SPECS) {
			const eff = getEffectiveSettingValue(spec, saved, env, legacy);
			const tag = eff.source === "default" ? "" : ` (${eff.source})`;
			const label = `${spec.key}: ${formatSettingValue(eff.value)}${tag} — ${spec.description}`;
			labelToSpec.set(label, spec);
			options.push(label);
		}
		options.push(RESET_LABEL, DONE_LABEL);

		const picked = await ui.select("Pi Black Settings", options);
		if (!picked || picked === DONE_LABEL) break;

		if (picked === RESET_LABEL) {
			resetSavedSettings(undefined, filePath, env);
			changed.push("reset all");
			continue;
		}

		const spec = labelToSpec.get(picked);
		if (!spec) break;
		const current = getEffectiveSettingValue(spec, saved, env, legacy).value;

		if (spec.type === "boolean") {
			const next = !current;
			const res = updateSavedSetting(spec.key, next, filePath, env);
			if (res.ok) {
				changed.push(`${spec.key}=${formatSettingValue(res.value)}`);
			}
			continue;
		}

		if (spec.type === "enum" && spec.options) {
			const enumChoices = spec.options.map((opt) =>
				opt === current ? `${opt} (current)` : opt,
			);
			const chosen = await ui.select(
				`${spec.key} — ${spec.description}`,
				enumChoices,
			);
			if (!chosen) continue;
			const rawOpt = chosen.replace(/ \(current\)$/u, "");
			const res = updateSavedSetting(spec.key, rawOpt, filePath, env);
			if (res.ok) {
				changed.push(`${spec.key}=${formatSettingValue(res.value)}`);
			}
			continue;
		}

		if (spec.type === "number" && typeof ui.input === "function") {
			const entered = await ui.input(
				`${spec.key} (${spec.description})`,
				String(current),
			);
			if (entered === undefined || entered.trim() === "") continue;
			const res = updateSavedSetting(spec.key, entered, filePath, env);
			if (res.ok) {
				changed.push(`${spec.key}=${formatSettingValue(res.value)}`);
			} else {
				ui.notify(res.error, "error");
			}
		}
	}

	if (changed.length > 0) {
		ui.notify(
			`Pi Black settings updated (${changed.join(", ")}) and saved to ${filePath}.`,
			"info",
		);
	}
}
