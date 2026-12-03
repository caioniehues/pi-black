import { createHash } from "node:crypto";
import {
	mkdirSync,
	readdirSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	type PiBlackTelemetry,
	readWarmthState,
} from "./telemetry.ts";

export const DEFAULT_KEEP_RECENT_TOOL_RESULTS = 4;
export const DEFAULT_MICROCOMPACT_MIN_CHARS = 800;
export const DEFAULT_KEEP_RECENT_IMAGES = 2;
export const DEFAULT_MAX_TOOL_RESULT_CHARS = 24_000;
const SPILL_OUTPUT_TTL_MS = 7 * 24 * 3600_000;
const SUPERSEDED_MIN_CHARS = 200;
const ERROR_MIN_CHARS = 4_000;
const DEDUP_READ_MIN_CHARS = 300;
const RESUME_MIN_MESSAGES = 6;
const DEFAULT_TTL_FALLBACK_MS = 5 * 60 * 1000;
let spillCleanupDone = false;

interface ContentBlockLike {
	type?: string;
	text?: string;
	data?: string;
	mimeType?: string;
	source?: { media_type?: string; data?: string };
	id?: string;
	name?: string;
	arguments?: Record<string, unknown>;
	[key: string]: unknown;
}

interface NestedCallLike {
	name?: string;
	arguments?: Record<string, unknown>;
}

interface AgentMessageLike {
	role?: string;
	toolCallId?: string;
	toolName?: string;
	isError?: boolean;
	content?: unknown;
	nestedCalls?: { calls?: NestedCallLike[] };
	[key: string]: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDisabledFlag(value: string | undefined): boolean {
	const normalized = value?.trim().toLowerCase();
	return (
		normalized === "0" ||
		normalized === "false" ||
		normalized === "no" ||
		normalized === "off"
	);
}

export function resolveMicrocompactEnabled(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return !isDisabledFlag(env.PI_BLACK_MICROCOMPACT);
}

export function resolveToolHygieneEnabled(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return !isDisabledFlag(env.PI_BLACK_TOOL_HYGIENE);
}

export function resolveDedupReadsEnabled(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return !isDisabledFlag(env.PI_BLACK_DEDUP_READS);
}

export function resolveColdImageEvictionEnabled(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return !isDisabledFlag(env.PI_BLACK_EVICT_COLD_IMAGES);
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
	const agentDir = env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
	return join(agentDir, "cache", "pi-black", "outputs");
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
	const safeTool = toolName.replace(/[^a-zA-Z0-9_-]/gu, "_").slice(0, 24) || "tool";
	const spillPath = join(dir, `${safeTool}-${digest}.log`);

	try {
		mkdirSync(dir, { recursive: true });
		pruneOldSpillFiles(dir, now);
		const tmp = `${spillPath}.${process.pid}.${now}.tmp`;
		writeFileSync(tmp, text, "utf8");
		renameSync(tmp, spillPath);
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

function extractTargetFromArgs(
	toolName: string | undefined,
	args: Record<string, unknown> | undefined,
): { filePath?: string; summary?: string } {
	if (!args) return {};
	const rawPath =
		typeof args.path === "string"
			? args.path
			: typeof args.file_path === "string"
				? args.file_path
				: typeof args.filePath === "string"
					? args.filePath
					: undefined;
	if (rawPath) {
		return { filePath: rawPath, summary: rawPath };
	}
	if (typeof args.command === "string") {
		const oneLine = args.command.trim().replace(/\s+/gu, " ");
		return {
			summary: oneLine.length > 60 ? `${oneLine.slice(0, 57)}...` : oneLine,
		};
	}
	if (typeof args.pattern === "string") {
		return { summary: `pattern="${args.pattern.slice(0, 40)}"` };
	}
	if (typeof args.query === "string") {
		return { summary: `query="${args.query.slice(0, 40)}"` };
	}
	if (toolName) return { summary: toolName };
	return {};
}

function isFileReadTool(name: string | undefined): boolean {
	const lower = name?.toLowerCase();
	return lower === "read" || lower === "read_file";
}

function isFileWriteTool(name: string | undefined): boolean {
	const lower = name?.toLowerCase();
	return (
		lower === "edit" ||
		lower === "write" ||
		lower === "edit_file" ||
		lower === "write_file"
	);
}

function measureMessageTextChars(content: unknown): number {
	if (typeof content === "string") return content.length;
	if (!Array.isArray(content)) return 0;
	let total = 0;
	for (const block of content) {
		if (
			isRecord(block) &&
			block.type === "text" &&
			typeof block.text === "string"
		) {
			total += block.text.length;
		}
	}
	return total;
}

function hasImageBlock(content: unknown): boolean {
	if (!Array.isArray(content)) return false;
	return content.some((block) => isRecord(block) && block.type === "image");
}

function hasOtherNonTextBlock(content: unknown): boolean {
	if (!Array.isArray(content)) return false;
	return content.some(
		(block) =>
			isRecord(block) && block.type !== "text" && block.type !== "image",
	);
}

function alreadyCleared(content: unknown): boolean {
	if (typeof content === "string") {
		return content.startsWith("[Tool output cleared");
	}
	if (
		Array.isArray(content) &&
		content.length === 1 &&
		isRecord(content[0]) &&
		content[0].type === "text" &&
		typeof content[0].text === "string"
	) {
		return content[0].text.startsWith("[Tool output cleared");
	}
	return false;
}

function estimateImageBytes(block: ContentBlockLike): number {
	const data =
		typeof block.data === "string"
			? block.data
			: isRecord(block.source) && typeof block.source.data === "string"
				? block.source.data
				: "";
	// Base64 expands raw bytes by 4/3.
	return Math.floor((data.length * 3) / 4);
}

function imageMimeType(block: ContentBlockLike): string {
	if (typeof block.mimeType === "string") return block.mimeType;
	if (isRecord(block.source) && typeof block.source.media_type === "string") {
		return block.source.media_type;
	}
	return "image";
}

export interface MicrocompactOptions {
	keepRecentToolResults?: number;
	minChars?: number;
	evictColdImages?: boolean;
	keepRecentImages?: number;
}

export interface MicrocompactResult<T> {
	messages: T[];
	clearedCount: number;
	supersededCount: number;
	clearedToolCallIds: string[];
	imagesEvicted: number;
	imageBytesSaved: number;
	charsSaved: number;
	estimatedTokensSaved: number;
}

/**
 * Surgically replaces stale bulky `toolResult` payloads (and older tool-generated
 * base64 screenshots) with compact tombstones when prompt cache is already cold
 * (zero extra cache misses). Prioritizes clearing superseded file reads while
 * keeping the most recent `keepRecentToolResults` results and `keepRecentImages`
 * image-bearing tool results intact.
 */
export function microcompactMessages<T extends AgentMessageLike>(
	messages: readonly T[],
	options: MicrocompactOptions = {},
): MicrocompactResult<T> | undefined {
	const keepRecent =
		options.keepRecentToolResults ?? DEFAULT_KEEP_RECENT_TOOL_RESULTS;
	const minChars = options.minChars ?? DEFAULT_MICROCOMPACT_MIN_CHARS;
	const evictImages = options.evictColdImages ?? true;
	const keepRecentImages =
		options.keepRecentImages ?? DEFAULT_KEEP_RECENT_IMAGES;

	const callMeta = new Map<
		string,
		{ name: string; filePath?: string; summary?: string }
	>();
	const latestTouchByPath = new Map<string, number>();
	const toolResultIndices: number[] = [];
	const imageToolResultIndices: number[] = [];

	for (let i = 0; i < messages.length; i++) {
		const msg = messages[i];
		if (msg.role === "assistant" && Array.isArray(msg.content)) {
			for (const block of msg.content as ContentBlockLike[]) {
				if (
					isRecord(block) &&
					(block.type === "toolCall" || block.type === "tool_use") &&
					typeof block.id === "string" &&
					typeof block.name === "string"
				) {
					const args = isRecord(block.arguments)
						? block.arguments
						: isRecord(block.input)
							? block.input
							: undefined;
					const target = extractTargetFromArgs(block.name, args);
					callMeta.set(block.id, { name: block.name, ...target });
				}
			}
		} else if (msg.role === "toolResult") {
			toolResultIndices.push(i);
			if (hasImageBlock(msg.content)) {
				imageToolResultIndices.push(i);
			}
			const meta =
				typeof msg.toolCallId === "string"
					? callMeta.get(msg.toolCallId)
					: undefined;
			const name = msg.toolName ?? meta?.name;
			if (meta?.filePath && (isFileReadTool(name) || isFileWriteTool(name))) {
				latestTouchByPath.set(meta.filePath, i);
			}
			// Also inspect Pi codemode nested tool calls so edits/reads made inside
			// codemode scripts properly mark earlier reads as superseded.
			for (const nested of msg.nestedCalls?.calls ?? []) {
				if (!isRecord(nested) || !isRecord(nested.arguments)) continue;
				const nestedName =
					typeof nested.name === "string" ? nested.name : undefined;
				const nestedTarget = extractTargetFromArgs(
					nestedName,
					nested.arguments,
				);
				if (
					nestedTarget.filePath &&
					(isFileReadTool(nestedName) || isFileWriteTool(nestedName))
				) {
					latestTouchByPath.set(nestedTarget.filePath, i);
				}
			}
		}
	}

	const protectedTextStart =
		toolResultIndices.length > keepRecent
			? (toolResultIndices[toolResultIndices.length - keepRecent] ??
				messages.length)
			: 0;
	const protectedImageStart =
		imageToolResultIndices.length > keepRecentImages
			? (imageToolResultIndices[
					imageToolResultIndices.length - keepRecentImages
				] ?? messages.length)
			: 0;

	let clearedCount = 0;
	let supersededCount = 0;
	const clearedToolCallIds: string[] = [];
	let imagesEvicted = 0;
	let imageBytesSaved = 0;
	let charsSaved = 0;

	const next = messages.map((msg, index) => {
		if (msg.role !== "toolResult") return msg;

		// Evict old tool-generated base64 images beyond the recent image window.
		if (
			evictImages &&
			index < protectedImageStart &&
			Array.isArray(msg.content) &&
			hasImageBlock(msg.content)
		) {
			let msgImagesEvicted = 0;
			const nextContent = (msg.content as ContentBlockLike[]).map((block) => {
				if (isRecord(block) && block.type === "image") {
					const bytes = estimateImageBytes(block);
					const mime = imageMimeType(block);
					msgImagesEvicted++;
					imagesEvicted++;
					imageBytesSaved += bytes;
					const kb = Math.max(1, Math.round(bytes / 1024));
					return {
						type: "text",
						text: `[Earlier tool image omitted after cache expiry: ${mime}, ~${kb} KB. Re-capture if needed.]`,
					};
				}
				return block;
			});
			if (msgImagesEvicted > 0) {
				if (typeof msg.toolCallId === "string") {
					clearedToolCallIds.push(msg.toolCallId);
				}
				return { ...msg, content: nextContent };
			}
		}

		if (index >= protectedTextStart) return msg;
		if (
			alreadyCleared(msg.content) ||
			hasImageBlock(msg.content) ||
			hasOtherNonTextBlock(msg.content)
		) {
			return msg;
		}

		const chars = measureMessageTextChars(msg.content);
		const meta =
			typeof msg.toolCallId === "string"
				? callMeta.get(msg.toolCallId)
				: undefined;
		const name = msg.toolName ?? meta?.name ?? "tool";
		const isSupersededRead =
			Boolean(meta?.filePath) &&
			isFileReadTool(name) &&
			(latestTouchByPath.get(meta?.filePath ?? "") ?? -1) > index;

		const threshold = isSupersededRead
			? SUPERSEDED_MIN_CHARS
			: msg.isError
				? ERROR_MIN_CHARS
				: minChars;
		if (chars < threshold) return msg;

		const targetLabel = meta?.summary ? ` (${meta.summary})` : "";
		const reason = isSupersededRead
			? "superseded by a newer read/edit"
			: "older than active cache window";
		const tombstone = `[Tool output cleared — ${name}${targetLabel}, ${chars.toLocaleString()} chars, ${reason}. Re-run if needed.]`;

		if (tombstone.length >= chars) return msg;
		clearedCount++;
		if (isSupersededRead) supersededCount++;
		if (typeof msg.toolCallId === "string") {
			clearedToolCallIds.push(msg.toolCallId);
		}
		charsSaved += chars - tombstone.length;

		if (typeof msg.content === "string") {
			return { ...msg, content: tombstone };
		}
		return { ...msg, content: [{ type: "text", text: tombstone }] };
	});

	if (clearedCount === 0 && imagesEvicted === 0) return undefined;
	// Estimate ~1,600 tokens per evicted screenshot in addition to text chars/4.
	const estimatedTokensSaved =
		Math.ceil(charsSaved / 4) + imagesEvicted * 1_600;
	return {
		messages: next,
		clearedCount,
		supersededCount,
		clearedToolCallIds,
		imagesEvicted,
		imageBytesSaved,
		charsSaved,
		estimatedTokensSaved,
	};
}

interface ActiveReadRecord {
	sha256: string;
	toolCallId: string;
	lineCount: number;
	chars: number;
}

function readDedupeKey(args: Record<string, unknown> | undefined): string | undefined {
	if (!args) return undefined;
	const filePath =
		typeof args.path === "string"
			? args.path
			: typeof args.file_path === "string"
				? args.file_path
				: typeof args.filePath === "string"
					? args.filePath
					: undefined;
	if (!filePath) return undefined;
	const offset = args.offset ?? args.startLine ?? args.StartLine ?? "";
	const limit = args.limit ?? args.endLine ?? args.EndLine ?? "";
	return `${filePath}::${String(offset)}::${String(limit)}`;
}

export interface MicrocompactController {
	requestNextTurn(): void;
	resetSession(sessionId?: string): void;
}

/**
 * Registers:
 * - Cold-cache microcompaction + stale screenshot eviction (`context` hook)
 * - Ingestion-time `tool_result` terminal-noise hygiene (`tool_result` hook)
 * - Byte-exact duplicate `read` short-circuiting (`tool_call` + `tool_result`)
 */
export function registerMicrocompact(
	pi: ExtensionAPI,
	telemetry?: PiBlackTelemetry,
	env: NodeJS.ProcessEnv = process.env,
	nowFn: () => number = Date.now,
): MicrocompactController {
	let forceNext = false;
	const seenSessions = new Set<string>();
	// Pending read calls waiting for their tool_result: toolCallId -> { key, path }.
	const pendingReads = new Map<string, { key: string; path: string }>();
	// Active byte-exact reads currently live in context per session.
	const activeReadsBySession = new Map<string, Map<string, ActiveReadRecord>>();

	const resetSession = (sessionId?: string) => {
		if (sessionId) {
			seenSessions.delete(sessionId);
			activeReadsBySession.delete(sessionId);
		} else {
			seenSessions.clear();
			activeReadsBySession.clear();
		}
		pendingReads.clear();
	};

	const forgetClearedToolCallIds = (
		sessionId: string,
		ids: readonly string[],
	) => {
		if (ids.length === 0) return;
		const map = activeReadsBySession.get(sessionId);
		if (!map) return;
		const idSet = new Set(ids);
		for (const [key, rec] of map.entries()) {
			if (idSet.has(rec.toolCallId)) map.delete(key);
		}
	};

	const invalidatePathsForSession = (
		sessionId: string,
		paths: readonly string[],
	) => {
		if (paths.length === 0) return;
		const map = activeReadsBySession.get(sessionId);
		if (!map) return;
		const pathSet = new Set(paths);
		for (const key of [...map.keys()]) {
			const filePath = key.split("::")[0];
			if (filePath && pathSet.has(filePath)) map.delete(key);
		}
	};

	pi.on("tool_call", (event) => {
		if (!resolveDedupReadsEnabled(env)) return;
		const call = event as {
			toolCallId?: string;
			toolName?: string;
			input?: unknown;
		};
		if (!isFileReadTool(call.toolName) || typeof call.toolCallId !== "string") {
			return;
		}
		const args = isRecord(call.input) ? call.input : undefined;
		const key = readDedupeKey(args);
		const filePath = key?.split("::")[0];
		if (key && filePath) {
			pendingReads.set(call.toolCallId, { key, path: filePath });
		}
	});

	pi.on("tool_result", (event, ctx) => {
		const toolEvent = event as {
			toolCallId?: string;
			toolName?: string;
			isError?: boolean;
			input?: unknown;
			content?: unknown;
			nestedCalls?: { calls?: NestedCallLike[] };
		};
		const lowerName = toolEvent.toolName?.toLowerCase();
		const isRead = isFileReadTool(lowerName);
		const sessionId = ctx?.sessionManager?.getSessionId?.() ?? "default";

		// Proactively invalidate active read entries when a top-level edit/write
		// or codemode nestedCall modifies a file.
		const modifiedPaths: string[] = [];
		if (isFileWriteTool(lowerName) && isRecord(toolEvent.input)) {
			const target = extractTargetFromArgs(lowerName, toolEvent.input);
			if (target.filePath) modifiedPaths.push(target.filePath);
		}
		for (const nested of toolEvent.nestedCalls?.calls ?? []) {
			if (!isRecord(nested) || !isRecord(nested.arguments)) continue;
			const nestedName =
				typeof nested.name === "string" ? nested.name : undefined;
			if (isFileWriteTool(nestedName)) {
				const target = extractTargetFromArgs(nestedName, nested.arguments);
				if (target.filePath) modifiedPaths.push(target.filePath);
			}
		}
		if (modifiedPaths.length > 0) {
			invalidatePathsForSession(sessionId, modifiedPaths);
		}

		// 1. Byte-exact duplicate `read` short-circuiting (zero stale-data risk).
		if (
			isRead &&
			!toolEvent.isError &&
			resolveDedupReadsEnabled(env) &&
			Array.isArray(toolEvent.content) &&
			toolEvent.content.every(
				(b) => isRecord(b) && b.type === "text" && typeof b.text === "string",
			)
		) {
			const pending =
				typeof toolEvent.toolCallId === "string"
					? pendingReads.get(toolEvent.toolCallId)
					: undefined;
			if (typeof toolEvent.toolCallId === "string") {
				pendingReads.delete(toolEvent.toolCallId);
			}
			const fallbackKey = isRecord(toolEvent.input)
				? readDedupeKey(toolEvent.input)
				: undefined;
			const key = pending?.key ?? fallbackKey;
			const filePath = pending?.path ?? fallbackKey?.split("::")[0];

			if (key && filePath) {
				const fullText = (toolEvent.content as Array<{ text: string }>)
					.map((b) => b.text)
					.join("\n");
				if (fullText.length >= DEDUP_READ_MIN_CHARS) {
					const sessionId =
						ctx?.sessionManager?.getSessionId?.() ?? "default";
					let sessionReads = activeReadsBySession.get(sessionId);
					if (!sessionReads) {
						sessionReads = new Map();
						activeReadsBySession.set(sessionId, sessionReads);
					}
					const digest = createHash("sha256").update(fullText).digest("hex");
					const existing = sessionReads.get(key);
					const lineCount = fullText.split("\n").length;

					if (existing && existing.sha256 === digest) {
						const pointer = `[Unchanged — byte-identical to earlier read of ${filePath} (${lineCount} lines, ${fullText.length.toLocaleString()} chars) still in context.]`;
						if (pointer.length < fullText.length) {
							telemetry?.recordDuplicateReadCollapsed(
								Math.ceil((fullText.length - pointer.length) / 4),
							);
							return {
								content: [{ type: "text", text: pointer }] as typeof event.content,
							};
						}
					} else {
						sessionReads.set(key, {
							sha256: digest,
							toolCallId: toolEvent.toolCallId ?? `${key}@${nowFn()}`,
							lineCount,
							chars: fullText.length,
						});
					}
				}
			}
			// Never alter whitespace/newlines of non-duplicate `read` file contents.
			return;
		}

		// 2. Ingestion-time terminal noise hygiene + runaway output spill for non-read tools.
		const hygieneEnabled = resolveToolHygieneEnabled(env);
		const maxChars = resolveMaxToolResultChars(env);
		if (isRead || !Array.isArray(toolEvent.content)) return;
		if (!hygieneEnabled && maxChars <= 0) return;

		let changed = false;
		let hygieneSaved = 0;
		const nextContent = toolEvent.content.map((block) => {
			if (
				isRecord(block) &&
				block.type === "text" &&
				typeof block.text === "string"
			) {
				let text = block.text;
				if (hygieneEnabled) {
					const cleaned = sanitizeToolResultText(text);
					if (cleaned !== text) {
						changed = true;
						hygieneSaved += Math.max(0, text.length - cleaned.length);
						text = cleaned;
					}
				}
				if (maxChars > 0 && text.length > maxChars) {
					const spilled = spillOversizedToolResult(
						text,
						toolEvent.toolName ?? "tool",
						{ maxChars, now: nowFn(), env },
					);
					if (spilled) {
						changed = true;
						telemetry?.recordOversizedOutputSpilled(
							Math.ceil(spilled.charsSaved / 4),
						);
						text = spilled.text;
					}
				}
				if (text !== block.text) {
					return { ...block, text };
				}
			}
			return block;
		});
		if (!changed) return;
		if (hygieneSaved > 0) telemetry?.recordToolHygieneSaved(hygieneSaved);
		return { content: nextContent as typeof event.content };
	});

	pi.on("context", (event, ctx) => {
		if (!resolveMicrocompactEnabled(env)) return;
		if (ctx.model?.api !== "anthropic-messages") return;

		const sessionId = ctx.sessionManager.getSessionId();
		const messages = event.messages as unknown as AgentMessageLike[];
		const branch =
			typeof ctx.sessionManager.getBranch === "function"
				? ctx.sessionManager.getBranch()
				: [];
		const persistedWarmth = readWarmthState(branch);

		const snap = telemetry?.snapshot();
		const effectiveLastAt =
			snap?.lastResponseAt !== undefined &&
			persistedWarmth?.lastResponseAt !== undefined
				? Math.max(snap.lastResponseAt, persistedWarmth.lastResponseAt)
				: (snap?.lastResponseAt ?? persistedWarmth?.lastResponseAt);
		const effectiveTtlMs =
			snap?.lastResponseAt !== undefined
				? snap.lastCacheTtlMs
				: (persistedWarmth?.lastCacheTtlMs ?? DEFAULT_TTL_FALLBACK_MS);

		const isFirstSighting = !seenSessions.has(sessionId);
		seenSessions.add(sessionId);

		// If we have a warmth timestamp (in-memory or persisted across /reload & pi -c),
		// trust it strictly: NEVER microcompact while the cache is still warm!
		const cacheExpired =
			effectiveLastAt !== undefined
				? nowFn() - effectiveLastAt > effectiveTtlMs
				: false;
		const legacyResumeCold =
			effectiveLastAt === undefined &&
			isFirstSighting &&
			messages.length >= RESUME_MIN_MESSAGES;

		const shouldRun = forceNext || cacheExpired || legacyResumeCold;
		if (!shouldRun) return;
		forceNext = false;

		const result = microcompactMessages(messages, {
			evictColdImages: resolveColdImageEvictionEnabled(env),
		});
		if (!result) return;
		forgetClearedToolCallIds(sessionId, result.clearedToolCallIds);
		if (result.clearedCount > 0) {
			telemetry?.recordMicrocompact(
				result.clearedCount,
				Math.ceil(result.charsSaved / 4),
			);
		}
		if (result.imagesEvicted > 0) {
			telemetry?.recordColdImagesEvicted(
				result.imagesEvicted,
				result.imageBytesSaved,
			);
		}
		return { messages: result.messages as typeof event.messages };
	});

	pi.on("session_compact", (_event, ctx) => {
		resetSession(ctx.sessionManager.getSessionId());
	});

	pi.on("session_tree", (_event, ctx) => {
		resetSession(ctx.sessionManager.getSessionId());
	});

	pi.on("session_shutdown", (_event, ctx) => {
		resetSession(ctx.sessionManager.getSessionId());
	});

	return {
		requestNextTurn() {
			forceNext = true;
		},
		resetSession,
	};
}
