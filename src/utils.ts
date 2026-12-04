import {
	chmodSync,
	mkdirSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const AGENT_SDK_SYSTEM_PROMPT =
	"You are a Claude agent, built on Anthropic's Claude Agent SDK.";
export const LEGACY_PI_OAUTH_SYSTEM_PROMPT =
	"You are Claude Code, Anthropic's official CLI for Claude.";
export const BILLING_HEADER_PREFIX = "x-anthropic-billing-header: ";

export type JsonObject = Record<string, unknown>;

export function isObject(value: unknown): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isBillingHeaderBlock(block: unknown): boolean {
	return (
		isObject(block) &&
		typeof block.text === "string" &&
		block.text.startsWith(BILLING_HEADER_PREFIX)
	);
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

/**
 * True when a hook must leave the request untouched because Pi Black only
 * transforms Anthropic OAuth-token requests. Returns false (transform) when the
 * credential type cannot be resolved, so unit tests with a minimal context keep
 * exercising the transform logic; a real Pi session always resolves it.
 */
export function isNonOAuthAnthropicContext(ctx?: {
	model?: { api?: unknown } | null;
	modelRegistry?: { isUsingOAuth?(model: never): boolean } | null;
}): boolean {
	if (!ctx) return false;
	const { model, modelRegistry } = ctx;
	if (
		!model ||
		!modelRegistry ||
		typeof modelRegistry.isUsingOAuth !== "function"
	) {
		return false;
	}
	if ((model as { api?: unknown }).api !== "anthropic-messages") return true;
	return !modelRegistry.isUsingOAuth(model as never);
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

export function resolvePiAgentDir(
	env: NodeJS.ProcessEnv = process.env,
): string {
	return env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

export function atomicWriteFile(
	filePath: string,
	content: string,
	options?: { dirMode?: number; fileMode?: number },
): void {
	const dir = dirname(filePath);
	mkdirSync(dir, {
		recursive: true,
		...(options?.dirMode !== undefined ? { mode: options.dirMode } : {}),
	});
	if (options?.dirMode !== undefined) {
		try {
			chmodSync(dir, options.dirMode);
		} catch {
			// Best-effort permission hardening (e.g. non-POSIX filesystems).
		}
	}
	const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
	try {
		writeFileSync(tmp, content, {
			encoding: "utf8",
			...(options?.fileMode !== undefined ? { mode: options.fileMode } : {}),
		});
		if (options?.fileMode !== undefined) {
			try {
				chmodSync(tmp, options.fileMode);
			} catch {
				// Best-effort permission hardening.
			}
		}
		renameSync(tmp, filePath);
	} catch (error) {
		try {
			unlinkSync(tmp);
		} catch {
			// Ignore cleanup failure.
		}
		throw error;
	}
}

export function ensurePayloadBeta(payload: JsonObject, beta: string): void {
	const current = Array.isArray(payload.betas)
		? payload.betas.filter((item): item is string => typeof item === "string")
		: [];
	if (!current.includes(beta)) {
		payload.betas = [...current, beta];
	}
}

export function ensureHeaderBeta(headers: Headers, beta: string): void {
	const existing = headers.get("anthropic-beta") ?? "";
	const betas = new Set(
		existing
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean),
	);
	betas.add(beta);
	headers.set("anthropic-beta", [...betas].join(","));
}

export function imageBase64Data(block: unknown): string {
	if (!isObject(block)) return "";
	if (typeof block.data === "string") return block.data;
	if (isObject(block.source) && typeof block.source.data === "string") {
		return block.source.data;
	}
	return "";
}

export function estimateImageBytes(block: unknown): number {
	const data = imageBase64Data(block);
	// Base64 expands raw bytes by 4/3.
	return Math.floor((data.length * 3) / 4);
}

/**
 * Estimates Anthropic vision tokens for an image block. For PNGs, parses IHDR
 * width/height from the first 24 decoded bytes and applies Anthropic's 1568px
 * long-edge cap and `width * height / 750` formula. Falls back to 1,600 tokens.
 */
export function estimateImageTokens(block: unknown): number {
	const data = imageBase64Data(block);
	if (data.length >= 32) {
		try {
			const header = Buffer.from(data.slice(0, 48), "base64");
			if (
				header.length >= 24 &&
				header[0] === 0x89 &&
				header[1] === 0x50 &&
				header[2] === 0x4e &&
				header[3] === 0x47
			) {
				const w = header.readUInt32BE(16);
				const h = header.readUInt32BE(20);
				if (w > 0 && h > 0 && w <= 32768 && h <= 32768) {
					const scale = Math.min(1, 1568 / Math.max(w, h));
					return Math.max(1, Math.round((w * scale * h * scale) / 750));
				}
			}
		} catch {
			// Fall back to default estimate on malformed base64.
		}
	}
	return 1_600;
}

export function estimateValueTokens(value: unknown): number {
	if (value === undefined || value === null) return 0;
	if (typeof value === "string") return Math.ceil(value.length / 4);
	if (isObject(value)) {
		if (value.type === "image") {
			return estimateImageTokens(value);
		}
		if (value.type === "tool_result" && Array.isArray(value.content)) {
			let sum = 20;
			for (const sub of value.content) {
				sum += estimateValueTokens(sub);
			}
			return sum;
		}
	}
	try {
		return Math.ceil(JSON.stringify(value).length / 4);
	} catch {
		return 0;
	}
}
