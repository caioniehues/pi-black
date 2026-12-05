import {
	existsSync,
	readdirSync,
	readFileSync,
	statSync,
	unlinkSync,
} from "node:fs";
import { join } from "node:path";
import type { AssistantMessageEvent, Usage } from "@earendil-works/pi-ai";
import {
	buildSessionContext,
	convertToLlm,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
	parseAnthropicPayload,
	stripPayloadThinking,
} from "./thinking-binding.ts";
import {
	atomicWriteFile,
	isDisabledFlag,
	isEnabledFlag,
	isNonOAuthAnthropicContext,
	isObject,
	type JsonObject,
	resolvePiAgentDir,
} from "./utils.ts";

export interface PrefixCacheConfig {
	enabled: boolean;
	maxSummaryTokens: number;
	minSummaryTokens: number;
	promptOverheadTokens: number;
	warmup: boolean;
	notify: boolean;
	persist: boolean;
	background: boolean;
	backgroundAt: number;
	statusBar: boolean;
}

export const DEFAULT_PREFIX_CACHE_CONFIG: PrefixCacheConfig = {
	enabled: true,
	maxSummaryTokens: 16_000,
	minSummaryTokens: 4_000,
	promptOverheadTokens: 3_000,
	warmup: true,
	notify: true,
	persist: true,
	background: true,
	backgroundAt: 0.7,
	statusBar: true,
};

const CONFIG_FILE = "pi-black.json";
const CAPTURE_TTL_MS = 14 * 24 * 3600_000;
const STATUS_KEY = "pi-black";
export const BACKGROUND_MAX_AFTER = 0.6;
export const SUMMARIZER_SYSTEM_MARKER = "context summarization assistant";
export const CONVERSATION_TAG = "<conversation>";

export const PROMPT_AFFECTING_KEYS = [
	"system",
	"tools",
	"tool_choice",
	"messages",
	"thinking",
	"output_config",
	"model",
] as const;

export const SUMMARY_PROMPT = `STOP. Do not continue the task and do not call any tools.

Everything above is this session so far. Create a structured context checkpoint summary that another LLM will use to continue the work. If the conversation starts with an earlier checkpoint summary, merge it in: PRESERVE everything still relevant, move finished items to Done, update Next Steps.

Use this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise: aim for about 1,000-1,500 words in total and drop detail that is no longer needed to continue. Preserve exact file paths, function names, and error messages. Keep any reasoning brief. Output ONLY the summary.`;

const SUMMARY_STARTED_RE = /^\s*##\s+Goal\b/mu;

export class PrefixChangedError extends Error {}
export class SummaryError extends Error {}

export function mergePrefixCacheConfig(
	...layers: Array<Partial<PrefixCacheConfig> | undefined>
): PrefixCacheConfig {
	const out: PrefixCacheConfig = { ...DEFAULT_PREFIX_CACHE_CONFIG };
	for (const layer of layers) {
		if (!isObject(layer)) continue;
		if (typeof layer.enabled === "boolean") out.enabled = layer.enabled;
		if (
			typeof layer.maxSummaryTokens === "number" &&
			Number.isFinite(layer.maxSummaryTokens)
		) {
			out.maxSummaryTokens = layer.maxSummaryTokens;
		}
		if (
			typeof layer.minSummaryTokens === "number" &&
			Number.isFinite(layer.minSummaryTokens)
		) {
			out.minSummaryTokens = layer.minSummaryTokens;
		}
		if (
			typeof layer.promptOverheadTokens === "number" &&
			Number.isFinite(layer.promptOverheadTokens)
		) {
			out.promptOverheadTokens = layer.promptOverheadTokens;
		}
		if (typeof layer.warmup === "boolean") out.warmup = layer.warmup;
		if (typeof layer.notify === "boolean") out.notify = layer.notify;
		if (typeof layer.persist === "boolean") out.persist = layer.persist;
		if (typeof layer.background === "boolean")
			out.background = layer.background;
		if (
			typeof layer.backgroundAt === "number" &&
			Number.isFinite(layer.backgroundAt)
		) {
			out.backgroundAt = layer.backgroundAt;
		}
		if (typeof layer.statusBar === "boolean") out.statusBar = layer.statusBar;
	}
	return out;
}

function readConfigLayer(path: string): Partial<PrefixCacheConfig> | undefined {
	if (!existsSync(path)) return undefined;
	try {
		const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (!isObject(raw)) return undefined;
		const layer: Partial<PrefixCacheConfig> = {};
		let hasAny = false;
		const section = raw.prefixCacheCompaction;
		if (typeof section === "boolean") {
			layer.enabled = section;
			hasAny = true;
		} else if (isObject(section)) {
			Object.assign(layer, section as Partial<PrefixCacheConfig>);
			hasAny = true;
		}
		// Overlay keys written by `/pi-black settings` (`root.settings`) within this
		// same config file without letting global settings outrank project config.
		if (isObject(raw.settings)) {
			if (typeof raw.settings.prefixCacheCompaction === "boolean") {
				layer.enabled = raw.settings.prefixCacheCompaction;
				hasAny = true;
			}
			if (typeof raw.settings.prefixCacheBackground === "boolean") {
				layer.background = raw.settings.prefixCacheBackground;
				hasAny = true;
			}
			if (
				typeof raw.settings.prefixCacheBackgroundAt === "number" &&
				Number.isFinite(raw.settings.prefixCacheBackgroundAt)
			) {
				layer.backgroundAt = raw.settings.prefixCacheBackgroundAt;
				hasAny = true;
			}
		}
		return hasAny ? layer : undefined;
	} catch {
		return undefined;
	}
}

function parseEnvToggle(value: string | undefined): boolean | undefined {
	if (isEnabledFlag(value)) return true;
	if (isDisabledFlag(value)) return false;
	return undefined;
}

export function loadPrefixCacheConfig(
	cwd: string,
	env: NodeJS.ProcessEnv = process.env,
): PrefixCacheConfig {
	const agentDir = resolvePiAgentDir(env);
	const envEnabled = parseEnvToggle(env.PI_BLACK_PREFIX_CACHE_COMPACTION);
	const envWarmup = parseEnvToggle(env.PI_BLACK_PREFIX_CACHE_WARMUP);
	const envBackground = parseEnvToggle(env.PI_BLACK_PREFIX_CACHE_BACKGROUND);
	const envPersist = parseEnvToggle(env.PI_BLACK_PREFIX_CACHE_PERSIST);
	const parsedBgAt = Number(env.PI_BLACK_PREFIX_CACHE_BACKGROUND_AT?.trim());
	const envBackgroundAt =
		Number.isFinite(parsedBgAt) && parsedBgAt >= 0.3 && parsedBgAt <= 0.95
			? parsedBgAt
			: undefined;
	return mergePrefixCacheConfig(
		readConfigLayer(join(agentDir, CONFIG_FILE)),
		readConfigLayer(join(cwd, ".pi", CONFIG_FILE)),
		envEnabled !== undefined ||
			envWarmup !== undefined ||
			envBackground !== undefined ||
			envPersist !== undefined ||
			envBackgroundAt !== undefined
			? {
					...(envEnabled !== undefined ? { enabled: envEnabled } : {}),
					...(envWarmup !== undefined ? { warmup: envWarmup } : {}),
					...(envBackground !== undefined ? { background: envBackground } : {}),
					...(envPersist !== undefined ? { persist: envPersist } : {}),
					...(envBackgroundAt !== undefined
						? { backgroundAt: envBackgroundAt }
						: {}),
				}
			: undefined,
	);
}

function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((block) =>
			isObject(block) && typeof block.text === "string" ? block.text : "",
		)
		.join("\n");
}

function hasConversationTag(content: unknown): boolean {
	if (typeof content === "string") return content.includes(CONVERSATION_TAG);
	if (!Array.isArray(content)) return false;
	return content.some(
		(block) =>
			isObject(block) &&
			typeof block.text === "string" &&
			block.text.includes(CONVERSATION_TAG),
	);
}

export function isCapturableAnthropicPayload(
	payload: unknown,
): payload is JsonObject {
	if (!isObject(payload)) return false;
	if (!Array.isArray(payload.messages) || payload.messages.length === 0)
		return false;
	if (contentText(payload.system).includes(SUMMARIZER_SYSTEM_MARKER))
		return false;
	const conversation = payload.messages.filter(
		(message) => isObject(message) && message.role !== "system",
	);
	if (conversation.length === 0) return false;
	const first = conversation[0];
	return !(
		conversation.length === 1 &&
		isObject(first) &&
		hasConversationTag(first.content)
	);
}

function isTrailingEffortMarker(msg: unknown): boolean {
	return (
		isObject(msg) &&
		msg.role === "system" &&
		Array.isArray(msg.content) &&
		msg.content.length === 0 &&
		isObject(msg.output_config)
	);
}

export function assertPrefixPreserved(
	captured: JsonObject,
	body: JsonObject,
	appended: number,
): void {
	for (const key of PROMPT_AFFECTING_KEYS) {
		if (key === "messages") continue;
		if (JSON.stringify(captured[key]) !== JSON.stringify(body[key])) {
			throw new PrefixChangedError(
				`${key} differs from the captured request; that would miss the prefix cache`,
			);
		}
	}
	const capturedMessages = Array.isArray(captured.messages)
		? captured.messages
		: [];
	const bodyMessages = Array.isArray(body.messages) ? body.messages : [];
	if (bodyMessages.length !== capturedMessages.length + appended) {
		throw new PrefixChangedError(
			"message count changed beyond the appended instruction",
		);
	}
	const hasTrailingEffort =
		capturedMessages.length > 0 &&
		isTrailingEffortMarker(capturedMessages[capturedMessages.length - 1]) &&
		bodyMessages.length > 0 &&
		JSON.stringify(capturedMessages[capturedMessages.length - 1]) ===
			JSON.stringify(bodyMessages[bodyMessages.length - 1]);
	const prefixLength = hasTrailingEffort
		? capturedMessages.length - 1
		: capturedMessages.length;
	for (let index = 0; index < prefixLength; index++) {
		if (
			JSON.stringify(capturedMessages[index]) !==
			JSON.stringify(bodyMessages[index])
		) {
			throw new PrefixChangedError(
				`message ${index} changed; that would miss the prefix cache`,
			);
		}
	}
}

export function thinkingBudget(captured: JsonObject): number {
	const thinking = captured.thinking;
	if (isObject(thinking) && thinking.type === "enabled") {
		return Number(thinking.budget_tokens) || 0;
	}
	return 0;
}

export function summaryTokenBudget(
	contextWindow: number,
	tokensBefore: number,
	config: PrefixCacheConfig,
): number | undefined {
	const room = contextWindow - tokensBefore - config.promptOverheadTokens;
	const budget = Math.min(config.maxSummaryTokens, room);
	return budget >= config.minSummaryTokens ? budget : undefined;
}

export function backgroundStartTokens(
	contextWindow: number,
	config: PrefixCacheConfig,
): number {
	const fraction = Number.isFinite(config.backgroundAt)
		? Math.min(0.95, Math.max(0.3, config.backgroundAt))
		: DEFAULT_PREFIX_CACHE_CONFIG.backgroundAt;
	return Math.floor(contextWindow * fraction);
}

export function backgroundFits(
	contextWindow: number,
	tokensNow: number,
	tokensAtSummary: number,
	summaryChars: number,
): boolean {
	if (contextWindow <= 0) return false;
	const tail = Math.max(0, tokensNow - tokensAtSummary);
	return tail + Math.ceil(summaryChars / 4) <= contextWindow * BACKGROUND_MAX_AFTER;
}

export interface StoredCapture {
	v: 1;
	sessionId: string;
	modelKey: string;
	payload: JsonObject;
	savedAt: number;
}

export function captureFileName(sessionId: string): string {
	return `${sessionId.replace(/[^A-Za-z0-9_-]/gu, "_")}.json`;
}

const STRIPPED_CAPTURE_KEYS = new Set([
	"metadata",
	"authorization",
	"api_key",
	"apiKey",
]);

function stripCaptureMetadata(payload: JsonObject): JsonObject {
	const sanitized: JsonObject = {};
	for (const [key, value] of Object.entries(payload)) {
		if (STRIPPED_CAPTURE_KEYS.has(key)) continue;
		sanitized[key] = value;
	}
	return sanitized;
}

export function serializeStoredCapture(
	sessionId: string,
	capture: { payload: JsonObject; modelKey: string },
	now = Date.now(),
): string {
	const stored: StoredCapture = {
		v: 1,
		sessionId,
		modelKey: capture.modelKey,
		payload: stripCaptureMetadata(capture.payload),
		savedAt: now,
	};
	return JSON.stringify(stored);
}

export function parseStoredCapture(
	text: string,
	sessionId: string,
): StoredCapture | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (!isObject(parsed)) return undefined;
	if (
		parsed.v !== 1 ||
		parsed.sessionId !== sessionId ||
		typeof parsed.modelKey !== "string" ||
		typeof parsed.savedAt !== "number" ||
		!isCapturableAnthropicPayload(parsed.payload)
	) {
		return undefined;
	}
	return parsed as unknown as StoredCapture;
}

export function buildSummaryPayload(
	captured: JsonObject,
	maxTokens: number,
	customInstructions?: string,
): JsonObject {
	const prompt = customInstructions?.trim()
		? `${SUMMARY_PROMPT}\n\nAdditional focus instructions:\n${customInstructions.trim()}`
		: SUMMARY_PROMPT;
	const capturedMessages = Array.isArray(captured.messages)
		? captured.messages
		: [];
	const budget = thinkingBudget(captured);
	const capturedMax =
		typeof captured.max_tokens === "number"
			? captured.max_tokens
			: Number.POSITIVE_INFINITY;
	const resolvedMaxTokens =
		budget > 0 ? Math.min(maxTokens + budget, capturedMax) : maxTokens;
	const summaryUserMessage = {
		role: "user",
		content: [{ type: "text", text: prompt }],
	};
	// Keep trailing empty mid-conversation effort markers after the appended user
	// message so we never place a `role: "system"` message immediately before a
	// `role: "user"` message while keeping the cached prefix byte-identical.
	const hasTrailingEffort =
		capturedMessages.length > 0 &&
		isTrailingEffortMarker(capturedMessages[capturedMessages.length - 1]);
	const messages = hasTrailingEffort
		? [
				...capturedMessages.slice(0, -1),
				summaryUserMessage,
				capturedMessages[capturedMessages.length - 1],
			]
		: [...capturedMessages, summaryUserMessage];
	const body: JsonObject = {
		...captured,
		messages,
		max_tokens: resolvedMaxTokens,
		stream: true,
	};
	assertPrefixPreserved(captured, body, 1);
	return body;
}

export function buildWarmupPayload(
	captured: JsonObject,
	built: JsonObject,
): JsonObject {
	// Compaction replaces older turns with a summary, invalidating every kept
	// assistant message's thinking signature. Strip those stale thinking blocks
	// before warming so the warmed prefix matches Turn N's clean post-compaction
	// payload without triggering prefix_binding_mismatch.
	const parsedBuilt = parseAnthropicPayload(built);
	const warmupMessages = parsedBuilt
		? stripPayloadThinking(parsedBuilt).payload.messages
		: built.messages;
	const body: JsonObject = {
		...captured,
		messages: warmupMessages,
		max_tokens: 1,
		stream: built.stream ?? true,
	};
	for (const key of PROMPT_AFFECTING_KEYS) {
		if (key !== "messages") body[key] = captured[key];
	}
	return body;
}

export function fileListSuffix(
	fileOps:
		| {
				read?: Iterable<string>;
				edited?: Iterable<string>;
				written?: Iterable<string>;
		  }
		| undefined,
): string {
	if (!fileOps) return "";
	const modified = new Set<string>([
		...(fileOps.edited ?? []),
		...(fileOps.written ?? []),
	]);
	const read = [...(fileOps.read ?? [])]
		.filter((file) => !modified.has(file))
		.sort();
	const parts: string[] = [];
	if (read.length > 0) parts.push(`<read-files>\n${read.join("\n")}\n</read-files>`);
	if (modified.size > 0) {
		parts.push(
			`<modified-files>\n${[...modified].sort().join("\n")}\n</modified-files>`,
		);
	}
	return parts.length > 0 ? `\n\n${parts.join("\n\n")}` : "";
}

export interface CollectedSummary {
	text: string;
	stopReason: string;
	usage: Usage;
}

const EMPTY_USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

export async function collectSummaryStream(
	events: AsyncIterable<AssistantMessageEvent>,
	stop: () => void,
): Promise<CollectedSummary> {
	let text = "";
	let endedAtTool = false;
	let stopReason = "";
	let usage: Usage = EMPTY_USAGE;
	let finished = false;

	for await (const event of events) {
		if (event.type === "text_delta") {
			text += event.delta;
		} else if (event.type === "toolcall_start") {
			stop();
			if (!SUMMARY_STARTED_RE.test(text)) {
				throw new SummaryError("model tried to call a tool before summary");
			}
			endedAtTool = true;
			stopReason = "toolUse";
			usage = event.partial.usage ?? EMPTY_USAGE;
			finished = true;
			break;
		} else if (event.type === "done") {
			stopReason = event.message.stopReason;
			usage = event.message.usage ?? EMPTY_USAGE;
			finished = true;
		} else if (event.type === "error") {
			throw new SummaryError(
				event.error.errorMessage || `stop reason ${event.reason}`,
			);
		}
	}

	if (!finished) {
		throw new SummaryError("stream ended mid-summary (no done event)");
	}
	if (!endedAtTool && stopReason === "length") {
		throw new SummaryError("summary hit the token cap");
	}
	const trimmed = text.trim();
	if (!trimmed) throw new SummaryError("empty summary");
	return { text: trimmed, stopReason, usage };
}

interface SessionCapture {
	payload: JsonObject;
	modelKey: string;
	stale: boolean;
	leafId?: string | null;
	tokens?: number | null;
}

interface BackgroundJob {
	firstKeptEntryId: string;
	tokensAt: number;
	modelKey: string;
	abort: AbortController;
	done: Promise<void>;
	result?: CollectedSummary;
	error?: string;
}

function modelKey(
	model: { provider?: string; baseUrl?: string; id?: string } | undefined,
): string | undefined {
	if (!model) return undefined;
	return `${model.provider ?? ""}|${model.baseUrl ?? ""}|${model.id ?? ""}`;
}

function isAnthropicMessagesModel(
	model: { provider?: string; api?: string } | undefined,
): boolean {
	return model?.provider === "anthropic" && model?.api === "anthropic-messages";
}

interface StreamRegistry {
	streamSimple?: (
		model: unknown,
		context: unknown,
		options: Record<string, unknown>,
	) => AsyncIterable<AssistantMessageEvent> & {
		result?: () => Promise<{ stopReason?: string; errorMessage?: string }>;
	};
}

export function registerAnthropicPrefixCacheCompaction(
	pi: ExtensionAPI,
	resolveConfig: (cwd: string) => PrefixCacheConfig = loadPrefixCacheConfig,
	env: NodeJS.ProcessEnv = process.env,
): void {
	const captures = new Map<string, SessionCapture>();
	const jobs = new Map<string, BackgroundJob>();
	const warmAborts = new Map<string, AbortController>();
	const pendingWrites = new Map<string, ReturnType<typeof setTimeout>>();

	const captureDir = () =>
		join(resolvePiAgentDir(env), "cache", "pi-black");

	const writeCapture = (sessionId: string) => {
		pendingWrites.delete(sessionId);
		const capture = captures.get(sessionId);
		if (!capture || capture.stale) return;
		try {
			const file = join(captureDir(), captureFileName(sessionId));
			atomicWriteFile(file, serializeStoredCapture(sessionId, capture), {
				dirMode: 0o700,
				fileMode: 0o600,
			});
		} catch {
			// Best effort: missing cache file falls back cleanly.
		}
	};

	const scheduleWrite = (sessionId: string) => {
		clearTimeout(pendingWrites.get(sessionId));
		const timer = setTimeout(() => writeCapture(sessionId), 2_000);
		timer.unref?.();
		pendingWrites.set(sessionId, timer);
	};

	const dropStored = (sessionId: string) => {
		clearTimeout(pendingWrites.get(sessionId));
		pendingWrites.delete(sessionId);
		try {
			unlinkSync(join(captureDir(), captureFileName(sessionId)));
		} catch {
			// Absent file is fine.
		}
	};

	const loadStored = (sessionId: string): SessionCapture | undefined => {
		try {
			const text = readFileSync(
				join(captureDir(), captureFileName(sessionId)),
				"utf8",
			);
			const stored = parseStoredCapture(text, sessionId);
			return stored
				? {
						payload: stored.payload,
						modelKey: stored.modelKey,
						stale: false,
					}
				: undefined;
		} catch {
			return undefined;
		}
	};

	const dropJob = (sessionId: string) => {
		jobs.get(sessionId)?.abort.abort();
		jobs.delete(sessionId);
	};

	const setStatus = (
		ctx: ExtensionContext,
		config: PrefixCacheConfig,
		text: string | undefined,
	) => {
		if (!config.statusBar) return;
		try {
			ctx.ui.setStatus(STATUS_KEY, text);
		} catch {
			// Ignore stale UI context.
		}
	};

	const notify = (
		ctx: ExtensionContext,
		config: PrefixCacheConfig,
		message: string,
		kind: "info" | "warning" = "info",
	) => {
		if (!config.notify) return;
		try {
			ctx.ui.notify(message, kind);
		} catch {
			// Ignore stale UI context after reload/shutdown.
		}
	};

	pi.on("session_start", () => {
		try {
			const dir = captureDir();
			for (const entry of readdirSync(dir)) {
				if (!entry.endsWith(".json") || entry === "stats.json") continue;
				const full = join(dir, entry);
				try {
					const st = statSync(full);
					if (st.isFile() && Date.now() - st.mtimeMs > CAPTURE_TTL_MS) {
						unlinkSync(full);
					}
				} catch {
					// Best-effort per-file cleanup.
				}
			}
		} catch {
			// No cache directory yet.
		}
	});

	pi.on("before_provider_request", (event, ctx) => {
		const config = resolveConfig(ctx.cwd);
		if (!config.enabled || !isAnthropicMessagesModel(ctx.model)) return;
		if (isNonOAuthAnthropicContext(ctx)) return;
		if (!isCapturableAnthropicPayload(event.payload)) return;
		const key = modelKey(ctx.model);
		if (!key) return;
		const sessionId = ctx.sessionManager.getSessionId();
		captures.set(sessionId, {
			payload: structuredClone(event.payload),
			modelKey: key,
			stale: false,
			leafId: ctx.sessionManager.getLeafId(),
			tokens: ctx.getContextUsage?.()?.tokens,
		});
		if (config.persist) scheduleWrite(sessionId);
	});

	pi.on("turn_end", (event, ctx) => {
		if (isNonOAuthAnthropicContext(ctx)) return;
		const config = resolveConfig(ctx.cwd);
		if (!config.enabled || !config.background || !isAnthropicMessagesModel(ctx.model))
			return;
		const sessionId = ctx.sessionManager.getSessionId();
		const capture = captures.get(sessionId);
		const contextWindow = ctx.model?.contextWindow ?? 0;
		const key = modelKey(ctx.model);
		if (
			!capture ||
			capture.stale ||
			capture.modelKey !== key ||
			capture.tokens == null
		) {
			return;
		}
		if (capture.tokens < backgroundStartTokens(contextWindow, config)) return;

		const messageEntryId = (event as { messageEntryId?: string }).messageEntryId;
		if (!messageEntryId || !capture.leafId) return;
		const entry = ctx.sessionManager.getEntry?.(messageEntryId);
		if (entry && entry.parentId !== capture.leafId) return;

		const existing = jobs.get(sessionId);
		if (
			existing &&
			existing.modelKey === key &&
			!existing.error &&
			backgroundFits(
				contextWindow,
				capture.tokens,
				existing.tokensAt,
				existing.result?.text.length ?? 0,
			)
		) {
			return;
		}
		if (
			existing?.error &&
			capture.tokens - existing.tokensAt < contextWindow * 0.1
		) {
			return;
		}

		const budget = summaryTokenBudget(contextWindow, capture.tokens, config);
		if (!budget) return;

		const registry = ctx.modelRegistry as unknown as StreamRegistry;
		if (typeof registry?.streamSimple !== "function") return;

		dropJob(sessionId);
		const abort = new AbortController();
		const payload = capture.payload;
		const job: BackgroundJob = {
			firstKeptEntryId: messageEntryId,
			tokensAt: capture.tokens,
			modelKey: key,
			abort,
			done: Promise.resolve(),
		};
		setStatus(ctx, config, "pi-black: pre-summarizing…");

		job.done = (async () => {
			try {
				const summaryBody = buildSummaryPayload(payload, budget);
				const messages = convertToLlm(
					buildSessionContext(
						ctx.sessionManager.getEntries(),
						ctx.sessionManager.getLeafId(),
					).messages,
				);
				const model = ctx.model as unknown as Record<string, unknown>;
				const events = registry.streamSimple?.(
					{
						...model,
						compat: {
							...(isObject(model.compat) ? model.compat : {}),
							supportsMessageThreads: false,
						},
					},
					{ systemPrompt: "", messages, tools: [] },
					{
						maxTokens: summaryBody.max_tokens,
						sessionId,
						signal: abort.signal,
						onPayload: () => summaryBody,
					},
				);
				if (!events) throw new SummaryError("model registry cannot stream");
				job.result = await collectSummaryStream(events, () => abort.abort());
				setStatus(ctx, config, "pi-black: compaction ready");
			} catch (error) {
				job.result = undefined;
				job.error = abort.signal.aborted
					? "aborted"
					: error instanceof Error
						? error.message
						: String(error);
				setStatus(ctx, config, undefined);
			}
		})().catch(() => {});
		jobs.set(sessionId, job);
	});

	pi.on("session_before_compact", async (event, ctx) => {
		if (isNonOAuthAnthropicContext(ctx)) return;
		const config = resolveConfig(ctx.cwd);
		if (!config.enabled || !isAnthropicMessagesModel(ctx.model)) return;

		const sessionId = ctx.sessionManager.getSessionId();
		const key = modelKey(ctx.model);
		const job = jobs.get(sessionId);
		if (
			config.background &&
			job &&
			!event.customInstructions &&
			job.modelKey === key &&
			event.branchEntries.some((entry) => entry.id === job.firstKeptEntryId)
		) {
			if (!job.result && !job.error) {
				const onAbort = () => job.abort.abort();
				event.signal.addEventListener("abort", onAbort, { once: true });
				await job.done;
				event.signal.removeEventListener("abort", onAbort);
				if (event.signal.aborted) {
					jobs.delete(sessionId);
					setStatus(ctx, config, undefined);
					return { cancel: true };
				}
			}
			const contextWindow = ctx.model?.contextWindow ?? 0;
			if (
				job.result &&
				backgroundFits(
					contextWindow,
					event.preparation.tokensBefore,
					job.tokensAt,
					job.result.text.length,
				)
			) {
				jobs.delete(sessionId);
				setStatus(ctx, config, undefined);
				notify(
					ctx,
					config,
					`Pi Black used background summary (${job.result.usage.output} out)`,
				);
				return {
					compaction: {
						summary: job.result.text,
						firstKeptEntryId: job.firstKeptEntryId,
						tokensBefore: event.preparation.tokensBefore,
						usage: job.result.usage,
					},
				};
			}
			dropJob(sessionId);
		}

		if (event.reason === "overflow") return;

		let capture = captures.get(sessionId);
		if (!capture && config.persist) {
			capture = loadStored(sessionId);
			if (capture) captures.set(sessionId, capture);
		}
		if (!capture || capture.stale || capture.modelKey !== key) return;
		if (
			capture.leafId &&
			Array.isArray(event.branchEntries) &&
			!event.branchEntries.some((entry) => entry.id === capture.leafId)
		) {
			return;
		}

		const budget = summaryTokenBudget(
			ctx.model?.contextWindow ?? 0,
			event.preparation.tokensBefore,
			config,
		);
		if (!budget) return;

		const registry = ctx.modelRegistry as unknown as StreamRegistry;
		if (typeof registry?.streamSimple !== "function") return;

		try {
			const summaryBody = buildSummaryPayload(
				capture.payload,
				budget,
				event.customInstructions,
			);
			const localAbort = new AbortController();
			const signal = AbortSignal.any([event.signal, localAbort.signal]);
			const messages = convertToLlm(
				buildSessionContext(
					ctx.sessionManager.getEntries(),
					ctx.sessionManager.getLeafId(),
				).messages,
			);
			const model = ctx.model as unknown as Record<string, unknown>;
			const events = registry.streamSimple(
				{
					...model,
					compat: {
						...(isObject(model.compat) ? model.compat : {}),
						supportsMessageThreads: false,
					},
				},
				{ systemPrompt: "", messages, tools: [] },
				{
					maxTokens: summaryBody.max_tokens,
					sessionId,
					signal,
					onPayload: () => summaryBody,
				},
			);
			const result = await collectSummaryStream(events, () =>
				localAbort.abort(),
			);
			const cached = result.usage.cacheRead;
			notify(
				ctx,
				config,
				`Pi Black prefix-cache compaction complete (${result.usage.output} out${cached ? `, ${cached.toLocaleString()} cached` : ""})`,
			);
			return {
				compaction: {
					summary: result.text + fileListSuffix(event.preparation.fileOps),
					firstKeptEntryId: event.preparation.firstKeptEntryId,
					tokensBefore: event.preparation.tokensBefore,
					usage: result.usage,
				},
			};
		} catch (error) {
			if (event.signal.aborted) return { cancel: true };
			const message = error instanceof Error ? error.message : String(error);
			notify(
				ctx,
				config,
				`Pi Black prefix-cache compaction skipped (${message}); using Pi default`,
				"warning",
			);
			return undefined;
		}
	});

	pi.on("session_compact", async (event, ctx) => {
		if (isNonOAuthAnthropicContext(ctx)) return;
		const config = resolveConfig(ctx.cwd);
		const sessionId = ctx.sessionManager.getSessionId();
		const capture = captures.get(sessionId);
		if (capture && !event.fromExtension) capture.stale = true;
		dropStored(sessionId);
		dropJob(sessionId);
		setStatus(ctx, config, undefined);
		if (!config.enabled || !config.warmup || event.willRetry) return;
		if (!capture || !isAnthropicMessagesModel(ctx.model)) return;
		if (capture.modelKey !== modelKey(ctx.model)) return;
		if (thinkingBudget(capture.payload) > 0) return;

		const registry = ctx.modelRegistry as unknown as StreamRegistry;
		if (typeof registry?.streamSimple !== "function") return;

		warmAborts.get(sessionId)?.abort();
		const abort = new AbortController();
		warmAborts.set(sessionId, abort);

		try {
			const messages = convertToLlm(
				buildSessionContext(
					ctx.sessionManager.getEntries(),
					ctx.sessionManager.getLeafId(),
				).messages,
			);
			const stream = registry.streamSimple(
				ctx.model,
				{ systemPrompt: "", messages, tools: [] },
				{
					maxTokens: 1,
					sessionId,
					signal: abort.signal,
					onPayload: (built: unknown) =>
						isObject(built)
							? buildWarmupPayload(capture.payload, built)
							: capture.payload,
				},
			);
			if (typeof stream.result === "function") {
				await stream.result();
			} else {
				for await (const _event of stream) {
					// Drain stream to complete warm-up.
				}
			}
		} catch {
			// Best effort: the next real turn will simply prefill normally.
		}
	});

	pi.on("session_tree", (_event, ctx) => {
		const config = resolveConfig(ctx.cwd);
		const sessionId = ctx.sessionManager.getSessionId();
		captures.delete(sessionId);
		dropStored(sessionId);
		dropJob(sessionId);
		warmAborts.get(sessionId)?.abort();
		warmAborts.delete(sessionId);
		setStatus(ctx, config, undefined);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		const config = resolveConfig(ctx.cwd);
		const sessionId = ctx.sessionManager.getSessionId();
		if (pendingWrites.has(sessionId)) {
			clearTimeout(pendingWrites.get(sessionId));
			writeCapture(sessionId);
		}
		captures.delete(sessionId);
		dropJob(sessionId);
		warmAborts.get(sessionId)?.abort();
		warmAborts.delete(sessionId);
		setStatus(ctx, config, undefined);
	});
}
