import { createHash } from "node:crypto";
import { readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { atomicWriteFile, isDisabledFlag, resolvePiAgentDir } from "./utils.ts";

export const DEFAULT_MAX_TOOL_RESULT_CHARS = 24_000;
const SPILL_OUTPUT_TTL_MS = 7 * 24 * 3600_000;
let spillCleanupDone = false;

export function resolveToolHygieneEnabled(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return !isDisabledFlag(env.PI_BLACK_TOOL_HYGIENE);
}

export function resolveMaxToolResultChars(
	env: NodeJS.ProcessEnv = process.env,
): number {
	const raw = env.PI_BLACK_MAX_TOOL_RESULT_CHARS?.trim();
	if (!raw) return DEFAULT_MAX_TOOL_RESULT_CHARS;
	if (isDisabledFlag(raw)) return 0;
	const parsed = Number(raw);
	return Number.isFinite(parsed) && parsed > 0
		? Math.floor(parsed)
		: DEFAULT_MAX_TOOL_RESULT_CHARS;
}

function defaultSpillDir(env: NodeJS.ProcessEnv = process.env): string {
	return join(resolvePiAgentDir(env), "cache", "pi-black", "outputs");
}

function pruneOldSpillFiles(dir: string, now: number): void {
	if (spillCleanupDone) return;
	spillCleanupDone = true;
	try {
		for (const name of readdirSync(dir)) {
			if (!name.endsWith(".log")) continue;
			const full = join(dir, name);
			try {
				if (now - statSync(full).mtimeMs > SPILL_OUTPUT_TTL_MS) {
					unlinkSync(full);
				}
			} catch {
				// Best-effort cleanup.
			}
		}
	} catch {
		// Directory may not exist yet.
	}
}

/**
 * Spills runaway non-`read` tool output (such as large MCP or bash dumps) to
 * disk at ingestion time and replaces the middle with a head+tail preview
 * pointing to the exact saved file. Zero cache invalidation.
 */
export function spillOversizedToolResult(
	text: string,
	toolName: string,
	options?: {
		maxChars?: number;
		spillDir?: string;
		now?: number;
		env?: NodeJS.ProcessEnv;
	},
): { text: string; spillPath: string; charsSaved: number } | undefined {
	const env = options?.env ?? process.env;
	const maxChars = options?.maxChars ?? resolveMaxToolResultChars(env);
	if (maxChars <= 0 || text.length <= maxChars) return undefined;

	const dir = options?.spillDir ?? defaultSpillDir(env);
	const now = options?.now ?? Date.now();
	const digest = createHash("sha256").update(text).digest("hex").slice(0, 16);
	const safeTool =
		toolName.replace(/[^a-zA-Z0-9_-]/gu, "_").slice(0, 24) || "tool";
	const spillPath = join(dir, `${safeTool}-${digest}.log`);

	try {
		pruneOldSpillFiles(dir, now);
		atomicWriteFile(spillPath, text, { dirMode: 0o700, fileMode: 0o600 });
	} catch {
		return undefined;
	}

	const headBudget = Math.max(200, Math.floor(maxChars * 0.55));
	const tailBudget = Math.max(200, Math.floor(maxChars * 0.35));
	const head = text.slice(0, headBudget);
	const tail = text.slice(text.length - tailBudget);
	const omitted = text.length - head.length - tail.length;
	const preview = `${head}\n\n[... ${omitted.toLocaleString()} chars omitted by Pi Black (${text.length.toLocaleString()} total -> ${head.length.toLocaleString()} head + ${tail.length.toLocaleString()} tail). Full output saved at ${spillPath} — use read with offset/limit if needed ...]\n\n${tail}`;
	if (preview.length >= text.length) return undefined;
	return {
		text: preview,
		spillPath,
		charsSaved: text.length - preview.length,
	};
}

/**
 * Cleans terminal noise from non-file tool output BEFORE it enters conversation
 * history/cache (zero cache invalidation):
 * - Strips ANSI CSI/OSC/VT control sequences via Node's built-in helper
 * - Collapses carriage-return (`\r`) spinner/progress-bar overwrite frames
 * - Normalizes CRLF and collapses runs of 3+ consecutive blank lines
 */
export function sanitizeToolResultText(text: string): string {
	if (!text) return text;
	// Normalize CRLF to LF first so bare `\r` exclusively represents terminal
	// line-overwrite progress bars / spinners.
	let cleaned = stripVTControlCharacters(text.replace(/\r\n/gu, "\n"));

	if (cleaned.includes("\r")) {
		cleaned = cleaned
			.split("\n")
			.map((line) => {
				if (!line.includes("\r")) return line;
				const frames = line.split("\r");
				// Keep the last non-empty overwrite frame on that line.
				for (let i = frames.length - 1; i >= 0; i--) {
					if (frames[i].length > 0) return frames[i];
				}
				return "";
			})
			.join("\n");
	}

	cleaned = cleaned.replace(/[ \t]+$/gmu, "");
	cleaned = cleaned.replace(/\n{3,}/gu, "\n\n");
	return cleaned;
}
