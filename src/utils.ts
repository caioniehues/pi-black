export const AGENT_SDK_SYSTEM_PROMPT =
	"You are a Claude agent, built on Anthropic's Claude Agent SDK.";
export const LEGACY_PI_OAUTH_SYSTEM_PROMPT =
	"You are Claude Code, Anthropic's official CLI for Claude.";

export type JsonObject = Record<string, unknown>;

export function isObject(value: unknown): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isEnabledFlag(value: string | undefined): boolean {
	const normalized = value?.trim().toLowerCase();
	return (
		normalized === "1" ||
		normalized === "true" ||
		normalized === "yes" ||
		normalized === "on"
	);
}

export function isDisabledFlag(value: string | undefined): boolean {
	const normalized = value?.trim().toLowerCase();
	return (
		normalized === "0" ||
		normalized === "false" ||
		normalized === "no" ||
		normalized === "off"
	);
}

export function stripCacheControl(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(stripCacheControl);
	if (!isObject(value)) return value;
	const out: JsonObject = {};
	for (const [key, entry] of Object.entries(value)) {
		if (key === "cache_control") continue;
		out[key] = stripCacheControl(entry);
	}
	return out;
}
