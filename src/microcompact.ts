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
import { resolveContextManagementMode } from "./claude-code-protocol.ts";
import {
	type PiBlackTelemetry,
	readWarmthState,
} from "./telemetry.ts";
import { isDisabledFlag, isObject as isRecord } from "./utils.ts";

export const DEFAULT_WARM_BREAKEVEN_MIN_TOKENS = 40_000;

export function resolveWarmMicrocompactEnabled(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	const raw = env.PI_BLACK_WARM_MICROCOMPACT?.trim().toLowerCase();
	if (!raw) return false;
	return (
		raw === "1" ||
		raw === "true" ||
		raw === "yes" ||
		raw === "on" ||
		raw === "breakeven" ||
		raw === "break-even"
	);
}

export function resolveWarmMinReclaimTokens(
	env: NodeJS.ProcessEnv = process.env,
): number {
	const raw = env.PI_BLACK_WARM_MIN_RECLAIM_TOKENS?.trim();
	if (raw) {
		const parsed = Number(raw);
		if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
	}
	return DEFAULT_WARM_BREAKEVEN_MIN_TOKENS;
}

export const MICROCOMPACT_ENTRY_TYPE = "pi-black:microcompact";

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

export function resolveDedupImagesEnabled(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return !isDisabledFlag(env.PI_BLACK_DEDUP_IMAGES);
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

function imageBase64Data(block: ContentBlockLike): string {
	return typeof block.data === "string"
		? block.data
		: isRecord(block.source) && typeof block.source.data === "string"
			? block.source.data
			: "";
}

function estimateImageBytes(block: ContentBlockLike): number {
	const data = imageBase64Data(block);
	// Base64 expands raw bytes by 4/3.
	return Math.floor((data.length * 3) / 4);
}

/**
 * Estimates Anthropic vision tokens for an image block. For PNGs, parses IHDR
 * width/height from the first 24 decoded bytes and applies Anthropic's 1568px
 * long-edge cap and `width * height / 750` formula. Falls back to 1,600 tokens.
 */
export function estimateImageTokens(block: ContentBlockLike): number {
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
	/** Only evict messages at or after this index (used for suffix-only warm sweeps). */
	minIndex?: number;
	/** In warm mode, preserve unmodified file reads (evict superseded reads, errors, images, and bash/codemode first). */
	preserveUnmodifiedReads?: boolean;
}

export interface WarmBreakevenEvaluation {
	worthIt: boolean;
	earliestEditIndex: number;
	suffixTokensAfterEdit: number;
	estimatedSavings: number;
	estimatedRewriteCost: number;
	netGain: number;
}

const DEFAULT_WARM_EXPECTED_REMAINING_TURNS = 25;

function estimateMessageTokens(msg: AgentMessageLike): number {
	let tokens = Math.ceil(measureMessageTextChars(msg.content) / 4);
	if (Array.isArray(msg.content)) {
		for (const block of msg.content as ContentBlockLike[]) {
			if (isRecord(block) && block.type === "image") {
				tokens += estimateImageTokens(block);
			}
		}
	}
	return tokens;
}

/**
 * Evaluates whether a warm microcompact sweep pays back its cache-rewrite cost:
 * `reclaimedTokens * expectedRemainingTurns * 0.1 > suffixTokensAfterEdit * (writeMultiplier - 0.1)`.
 */
export function evaluateWarmBreakeven<T extends AgentMessageLike>(
	originalMessages: readonly T[],
	result: MicrocompactResult<T>,
	options: {
		ttlMs?: number;
		expectedRemainingTurns?: number;
		minReclaimTokens?: number;
	} = {},
): WarmBreakevenEvaluation {
	let earliestEditIndex = originalMessages.length;
	for (let i = 0; i < originalMessages.length; i++) {
		if (originalMessages[i] !== result.messages[i]) {
			earliestEditIndex = i;
			break;
		}
	}
	let suffixTokensAfterEdit = 0;
	for (let i = earliestEditIndex; i < result.messages.length; i++) {
		suffixTokensAfterEdit += estimateMessageTokens(result.messages[i]);
	}
	const writeMultiplier =
		(options.ttlMs ?? DEFAULT_TTL_FALLBACK_MS) >= 60 * 60 * 1000 ? 2.0 : 1.25;
	const expectedTurns =
		options.expectedRemainingTurns ?? DEFAULT_WARM_EXPECTED_REMAINING_TURNS;
	const estimatedSavings = result.estimatedTokensSaved * expectedTurns * 0.1;
	const estimatedRewriteCost = suffixTokensAfterEdit * (writeMultiplier - 0.1);
	const netGain = estimatedSavings - estimatedRewriteCost;
	const minFloor = options.minReclaimTokens ?? 0;
	return {
		worthIt: result.estimatedTokensSaved >= minFloor && netGain > 0,
		earliestEditIndex,
		suffixTokensAfterEdit,
		estimatedSavings,
		estimatedRewriteCost,
		netGain,
	};
}

export interface MicrocompactClearedEntry {
	toolCallId: string;
	tombstone?: string;
	evictImages?: boolean;
}

export interface PersistedMicrocompactState {
	version: 1;
	cleared: Record<string, { tombstone?: string; evictImages?: boolean }>;
}

export function readMicrocompactState(
	branch: readonly unknown[],
): Map<string, { tombstone?: string; evictImages?: boolean }> {
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (
			!isRecord(entry) ||
			entry.type !== "custom" ||
			entry.customType !== MICROCOMPACT_ENTRY_TYPE ||
			!isRecord(entry.data) ||
			entry.data.version !== 1 ||
			!isRecord(entry.data.cleared)
		) {
			continue;
		}
		const map = new Map<string, { tombstone?: string; evictImages?: boolean }>();
		for (const [id, rec] of Object.entries(entry.data.cleared)) {
			if (!isRecord(rec)) continue;
			const tombstone =
				typeof rec.tombstone === "string" ? rec.tombstone : undefined;
			const evictImages = rec.evictImages === true ? true : undefined;
			if (tombstone || evictImages) {
				map.set(id, {
					...(tombstone ? { tombstone } : {}),
					...(evictImages ? { evictImages } : {}),
				});
			}
		}
		return map;
	}
	return new Map();
}

/**
 * Re-applies previously persisted microcompaction tombstones/image evictions
 * deterministically on every `context` call. Because Pi's `context` hook is
 * ephemeral (operates on a per-request clone), replaying prior clears ensures
 * Turn N+1 stays byte-identical to the tombstoned prefix cached on Turn N.
 */
export function applyPersistedMicrocompact<T extends AgentMessageLike>(
	messages: readonly T[],
	cleared: ReadonlyMap<string, { tombstone?: string; evictImages?: boolean }>,
): { messages: T[]; applied: number } {
	if (cleared.size === 0) return { messages: [...messages], applied: 0 };
	let applied = 0;
	const next = messages.map((msg) => {
		if (msg.role !== "toolResult" || typeof msg.toolCallId !== "string") {
			return msg;
		}
		const rec = cleared.get(msg.toolCallId);
		if (!rec) return msg;

		if (rec.evictImages && Array.isArray(msg.content) && hasImageBlock(msg.content)) {
			let touched = false;
			const nextContent = (msg.content as ContentBlockLike[]).map((block) => {
				if (isRecord(block) && block.type === "image") {
					touched = true;
					const bytes = estimateImageBytes(block);
					const mime = imageMimeType(block);
					const kb = Math.max(1, Math.round(bytes / 1024));
					return {
						type: "text",
						text: `[Earlier tool image omitted after cache expiry: ${mime}, ~${kb} KB. Re-capture if needed.]`,
					};
				}
				return block;
			});
			if (touched) {
				applied++;
				return { ...msg, content: nextContent };
			}
		}

		if (rec.tombstone && !alreadyCleared(msg.content)) {
			applied++;
			if (typeof msg.content === "string") {
				return { ...msg, content: rec.tombstone };
			}
			return { ...msg, content: [{ type: "text", text: rec.tombstone }] };
		}
		return msg;
	});
	return { messages: next, applied };
}

export interface MicrocompactResult<T> {
	messages: T[];
	clearedCount: number;
	supersededCount: number;
	clearedToolCallIds: string[];
	clearedEntries: MicrocompactClearedEntry[];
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
	const minIndex = options.minIndex ?? 0;
	const preserveUnmodifiedReads = options.preserveUnmodifiedReads ?? false;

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
	const clearedEntries: MicrocompactClearedEntry[] = [];
	let imagesEvicted = 0;
	let imageBytesSaved = 0;
	let imageTokensSaved = 0;
	let charsSaved = 0;

	const next = messages.map((msg, index) => {
		if (index < minIndex || msg.role !== "toolResult") return msg;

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
					imageTokensSaved += estimateImageTokens(block);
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
					clearedEntries.push({
						toolCallId: msg.toolCallId,
						evictImages: true,
					});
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

		if (
			preserveUnmodifiedReads &&
			isFileReadTool(name) &&
			!isSupersededRead &&
			!msg.isError
		) {
			return msg;
		}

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
			clearedEntries.push({
				toolCallId: msg.toolCallId,
				tombstone,
			});
		}
		charsSaved += chars - tombstone.length;

		if (typeof msg.content === "string") {
			return { ...msg, content: tombstone };
		}
		return { ...msg, content: [{ type: "text", text: tombstone }] };
	});

	if (clearedCount === 0 && imagesEvicted === 0) return undefined;
	const estimatedTokensSaved = Math.ceil(charsSaved / 4) + imageTokensSaved;
	return {
		messages: next,
		clearedCount,
		supersededCount,
		clearedToolCallIds,
		clearedEntries,
		imagesEvicted,
		imageBytesSaved,
		charsSaved,
		estimatedTokensSaved,
	};
}

interface ActiveReadRecord {
	sha256: string;
	toolCallId: string;
	filePath: string;
	lineCount: number;
	chars: number;
	text: string;
}

interface ActiveImageRecord {
	toolCallId: string;
	toolName: string;
	kb: number;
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
	// Active byte-exact images currently live in context per session (sha256 -> record).
	const activeImagesBySession = new Map<string, Map<string, ActiveImageRecord>>();
	// Persisted tombstones/evictions per session so ephemeral `context` hooks
	// stay byte-identical across subsequent turns without causing cache misses.
	const clearedBySession = new Map<
		string,
		Map<string, { tombstone?: string; evictImages?: boolean }>
	>();

	const resetSession = (sessionId?: string) => {
		if (sessionId) {
			seenSessions.delete(sessionId);
			activeReadsBySession.delete(sessionId);
			activeImagesBySession.delete(sessionId);
			clearedBySession.delete(sessionId);
		} else {
			seenSessions.clear();
			activeReadsBySession.clear();
			activeImagesBySession.clear();
			clearedBySession.clear();
		}
		pendingReads.clear();
	};

	const forgetClearedToolCallIds = (
		sessionId: string,
		ids: readonly string[],
	) => {
		if (ids.length === 0) return;
		const idSet = new Set(ids);
		const map = activeReadsBySession.get(sessionId);
		if (map) {
			for (const [key, rec] of map.entries()) {
				if (idSet.has(rec.toolCallId)) map.delete(key);
			}
		}
		const imgMap = activeImagesBySession.get(sessionId);
		if (imgMap) {
			for (const [hash, rec] of imgMap.entries()) {
				if (idSet.has(rec.toolCallId)) imgMap.delete(hash);
			}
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
			parentToolCallId?: string;
			toolName?: string;
			input?: unknown;
		};
		// Nested calls (e.g. tools.read() inside a codemode script) do not enter
		// the model's conversation context directly; only the outer tool result does.
		if (call.parentToolCallId) return;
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
			parentToolCallId?: string;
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

		// Nested tool results (e.g. tools.read/tools.bash inside a codemode script)
		// return to the parent tool's runtime rather than the model's transcript.
		// Never record them as "in context", dedup them, or spill/sanitize them.
		if (toolEvent.parentToolCallId) return;

		const pending =
			typeof toolEvent.toolCallId === "string"
				? pendingReads.get(toolEvent.toolCallId)
				: undefined;
		if (typeof toolEvent.toolCallId === "string") {
			pendingReads.delete(toolEvent.toolCallId);
		}

		// 0. Ingestion-time byte-identical image deduplication (0% cache invalidation).
		// Skip when server-side clearing/compaction (`aggressive` or `compact`) is active
		// because Anthropic's server may have already dropped the earlier image.
		const cmMode = resolveContextManagementMode(env);
		const serverMayDropHistory = cmMode === "aggressive" || cmMode === "compact";
		let contentAfterImageDedup = toolEvent.content;
		let imageDedupChanged = false;
		if (
			!toolEvent.isError &&
			resolveDedupImagesEnabled(env) &&
			!serverMayDropHistory &&
			Array.isArray(toolEvent.content) &&
			hasImageBlock(toolEvent.content)
		) {
			let sessionImages = activeImagesBySession.get(sessionId);
			if (!sessionImages) {
				sessionImages = new Map();
				activeImagesBySession.set(sessionId, sessionImages);
			}
			const nextBlocks = (toolEvent.content as ContentBlockLike[]).map((block) => {
				if (!isRecord(block) || block.type !== "image") return block;
				const b64 = imageBase64Data(block);
				if (b64.length === 0) return block;
				const digest = createHash("sha256").update(b64).digest("hex");
				const existingImg = sessionImages.get(digest);
				const kb = Math.max(1, Math.round(estimateImageBytes(block) / 1024));
				if (existingImg) {
					imageDedupChanged = true;
					const mime = imageMimeType(block);
					const tokensSaved = estimateImageTokens(block);
					telemetry?.recordDuplicateReadCollapsed(tokensSaved);
					return {
						type: "text",
						text: `[Identical image to earlier ${existingImg.toolName} result (${mime}, ~${kb} KB, sha256:${digest.slice(0, 12)}) already in context.]`,
					};
				}
				sessionImages.set(digest, {
					toolCallId:
						toolEvent.toolCallId ?? `img:${digest.slice(0, 12)}@${nowFn()}`,
					toolName: toolEvent.toolName ?? "tool",
					kb,
				});
				return block;
			});
			if (imageDedupChanged) {
				contentAfterImageDedup = nextBlocks;
			}
		}

		// 1. Byte-exact & subset-range duplicate `read` short-circuiting (zero stale-data risk).
		// Skip when server-side clearing/compaction (`aggressive` or `compact`) is active
		// because the server may have already dropped the earlier read.
		if (
			isRead &&
			!toolEvent.isError &&
			resolveDedupReadsEnabled(env) &&
			!serverMayDropHistory &&
			Array.isArray(contentAfterImageDedup) &&
			contentAfterImageDedup.every(
				(b) => isRecord(b) && b.type === "text" && typeof b.text === "string",
			)
		) {
			const fallbackKey = isRecord(toolEvent.input)
				? readDedupeKey(toolEvent.input)
				: undefined;
			const key = pending?.key ?? fallbackKey;
			const filePath = pending?.path ?? fallbackKey?.split("::")[0];

			if (key && filePath && !imageDedupChanged) {
				const fullText = (contentAfterImageDedup as Array<{ text: string }>)
					.map((b) => b.text)
					.join("\n");
				if (fullText.length >= DEDUP_READ_MIN_CHARS) {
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
						// Check if any larger active read of the exact same file already
						// contains this slice verbatim (subset-range deduplication).
						let coveredBySuperset: ActiveReadRecord | undefined;
						for (const rec of sessionReads.values()) {
							if (
								rec.filePath === filePath &&
								rec.chars > fullText.length &&
								rec.text.includes(fullText)
							) {
								coveredBySuperset = rec;
								break;
							}
						}
						if (coveredBySuperset) {
							const pointer = `[Unchanged — slice of ${filePath} (${lineCount} lines, ${fullText.length.toLocaleString()} chars) already covered by earlier read still in context.]`;
							if (pointer.length < fullText.length) {
								telemetry?.recordDuplicateReadCollapsed(
									Math.ceil((fullText.length - pointer.length) / 4),
								);
								return {
									content: [
										{ type: "text", text: pointer },
									] as typeof event.content,
								};
							}
						}
						sessionReads.set(key, {
							sha256: digest,
							toolCallId: toolEvent.toolCallId ?? `${key}@${nowFn()}`,
							filePath,
							lineCount,
							chars: fullText.length,
							text: fullText,
						});
					}
				}
			}
			// Never alter whitespace/newlines of non-duplicate `read` file contents.
			if (imageDedupChanged) {
				return { content: contentAfterImageDedup as typeof event.content };
			}
			return;
		}

		// 2. Ingestion-time terminal noise hygiene + runaway output spill for non-read tools.
		const hygieneEnabled = resolveToolHygieneEnabled(env);
		const maxChars = resolveMaxToolResultChars(env);
		if (isRead || !Array.isArray(contentAfterImageDedup)) {
			return imageDedupChanged
				? { content: contentAfterImageDedup as typeof event.content }
				: undefined;
		}
		if (!hygieneEnabled && maxChars <= 0) {
			return imageDedupChanged
				? { content: contentAfterImageDedup as typeof event.content }
				: undefined;
		}

		let changed = imageDedupChanged;
		let hygieneSaved = 0;
		const nextContent = contentAfterImageDedup.map((block) => {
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
		const rawMessages = event.messages as unknown as AgentMessageLike[];
		const branch =
			typeof ctx.sessionManager.getBranch === "function"
				? ctx.sessionManager.getBranch()
				: [];

		// Hydrate persisted tombstones from session branch if not yet in memory.
		let sessionCleared = clearedBySession.get(sessionId);
		if (!sessionCleared) {
			sessionCleared = readMicrocompactState(branch);
			clearedBySession.set(sessionId, sessionCleared);
		}

		// Always replay previously cleared tombstones first so Turn N+1 stays
		// byte-identical to the compacted prefix cached on Turn N.
		const replayed = applyPersistedMicrocompact(rawMessages, sessionCleared);
		const messages = replayed.messages;

		const persistedWarmth = readWarmthState(branch);
		const memWarmth = telemetry?.getSessionWarmth(sessionId);
		const effectiveLastAt =
			memWarmth?.lastResponseAt !== undefined &&
			persistedWarmth?.lastResponseAt !== undefined
				? Math.max(memWarmth.lastResponseAt, persistedWarmth.lastResponseAt)
				: (memWarmth?.lastResponseAt ?? persistedWarmth?.lastResponseAt);
		const effectiveTtlMs =
			memWarmth?.lastResponseAt !== undefined
				? memWarmth.lastCacheTtlMs
				: (persistedWarmth?.lastCacheTtlMs ?? DEFAULT_TTL_FALLBACK_MS);

		const isFirstSighting = !seenSessions.has(sessionId);
		seenSessions.add(sessionId);

		// If we have a warmth timestamp (in-memory or persisted across /reload & pi -c),
		// trust it strictly: NEVER trigger new microcompaction while cache is warm!
		const cacheExpired =
			effectiveLastAt !== undefined
				? nowFn() - effectiveLastAt > effectiveTtlMs
				: false;
		const legacyResumeCold =
			effectiveLastAt === undefined &&
			isFirstSighting &&
			messages.length >= RESUME_MIN_MESSAGES;

		const allowWarmBreakeven = resolveWarmMicrocompactEnabled(env);
		const shouldRun =
			forceNext || cacheExpired || legacyResumeCold || allowWarmBreakeven;
		if (!shouldRun) {
			return replayed.applied > 0
				? { messages: messages as typeof event.messages }
				: undefined;
		}
		const wasForcedOrCold = forceNext || cacheExpired || legacyResumeCold;
		forceNext = false;

		const evictColdImages = resolveColdImageEvictionEnabled(env);
		let result: MicrocompactResult<AgentMessageLike> | undefined;
		if (wasForcedOrCold) {
			result = microcompactMessages(messages, { evictColdImages });
		} else {
			// Warm breakeven mode: compare a suffix-only sweep (keeping the older
			// cached prefix untouched) and a value-scored full sweep, picking the
			// best positive net-gain option.
			const minFloor = env.PI_BLACK_WARM_MIN_RECLAIM_TOKENS?.trim()
				? resolveWarmMinReclaimTokens(env)
				: 8_000;
			const candidates: Array<MicrocompactResult<AgentMessageLike>> = [];
			const suffixStart = Math.floor(messages.length / 2);
			if (suffixStart > 0) {
				const suffixSweep = microcompactMessages(messages, {
					evictColdImages,
					minIndex: suffixStart,
					preserveUnmodifiedReads: true,
				});
				if (suffixSweep) candidates.push(suffixSweep);
			}
			const valueFull = microcompactMessages(messages, {
				evictColdImages,
				preserveUnmodifiedReads: true,
			});
			if (valueFull) candidates.push(valueFull);
			const full = microcompactMessages(messages, { evictColdImages });
			if (full) candidates.push(full);

			let bestNet = 0;
			for (const candidate of candidates) {
				const evalRes = evaluateWarmBreakeven(messages, candidate, {
					ttlMs: effectiveTtlMs,
					minReclaimTokens: minFloor,
				});
				if (evalRes.worthIt && evalRes.netGain > bestNet) {
					bestNet = evalRes.netGain;
					result = candidate;
				}
			}
		}
		if (!result) {
			return replayed.applied > 0
				? { messages: messages as typeof event.messages }
				: undefined;
		}
		for (const entry of result.clearedEntries) {
			const prev = sessionCleared.get(entry.toolCallId) ?? {};
			sessionCleared.set(entry.toolCallId, {
				...prev,
				...(entry.tombstone ? { tombstone: entry.tombstone } : {}),
				...(entry.evictImages ? { evictImages: true } : {}),
			});
		}
		if (
			result.clearedEntries.length > 0 &&
			typeof pi.appendEntry === "function"
		) {
			const persisted: PersistedMicrocompactState = {
				version: 1,
				cleared: Object.fromEntries(sessionCleared.entries()),
			};
			pi.appendEntry(MICROCOMPACT_ENTRY_TYPE, persisted);
		}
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
