import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
	Context,
	FetchFunction,
	Message,
	ProviderHeaders,
	StreamOptions,
} from "@earendil-works/pi-ai";
import {
	EXTENDED_CACHE_TTL_BETA,
	optimizeAnthropicPayload,
} from "./cache-optimizer.ts";
import {
	CCH_PLACEHOLDER,
	cchHashInput,
	patchClaudeCodeCch,
	XxHash64Hasher,
	xxHash64,
} from "./cch.ts";
import {
	FilesApiImageOffloader,
	resolveFilesApiImagesEnabled,
} from "./files-api.ts";
import { SUMMARY_PROMPT } from "./prefix-cache.ts";
import type { PrefixStabilizer } from "./prefix-stabilizer.ts";
import {
	enforceCacheControlBudget,
	type PiBlackTelemetry,
} from "./telemetry.ts";
import {
	AGENT_SDK_SYSTEM_PROMPT,
	BILLING_HEADER_PREFIX,
	ensurePayloadBeta,
	isDisabledFlag,
	isObject,
	type JsonObject,
	LEGACY_PI_OAUTH_SYSTEM_PROMPT,
} from "./utils.ts";

export { cchHashInput, patchClaudeCodeCch, XxHash64Hasher, xxHash64 };

export const CLAUDE_CODE_VERSION = "2.1.336";
// Use interactive "cli" entrypoint rather than "sdk-cli": headless sdk-*
// entrypoints incur a ~1.8x-2.9x 5-hour subscription window multiplier
// (anthropics/claude-code#97074). Intentionally does not inherit
// process.env.CLAUDE_CODE_ENTRYPOINT so launching Pi from inside an SDK
// session never silently re-enables sdk-cli.
export const CLAUDE_CODE_ENTRYPOINT = "cli";

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
const ENTRYPOINT_RE = /^[a-z0-9][a-z0-9-]{0,31}$/u;
export { AGENT_SDK_SYSTEM_PROMPT, LEGACY_PI_OAUTH_SYSTEM_PROMPT };
// Exact stock Pi / Shuvpi harness identity sentences (Pi <=1.4 and Pi 1.5+).
const STOCK_HARNESS_IDENTITIES = [
	"You are an expert coding assistant operating inside pi, a coding agent harness.",
	"You are an expert coding assistant operating inside shuvpi, a coding agent harness.",
	"You are a coding assistant running inside pi, a coding agent harness.",
	"You are a coding assistant running inside shuvpi, a coding agent harness.",
] as const;
export const CONTEXT_MANAGEMENT_BETA = "context-management-2025-06-27";
export const COMPACT_BETA = "compact-2026-01-12";
export const THINKING_TOKEN_COUNT_BETA = "thinking-token-count-2026-05-13";
export const EFFORT_BETA = "effort-2025-11-24";
export { EXTENDED_CACHE_TTL_BETA };
export type ContextManagementMode = "cc" | "aggressive" | "compact" | "off";
export const DEFAULT_SERVER_COMPACT_TRIGGER = 150_000;
export const MIN_SERVER_COMPACT_TRIGGER = 50_000;
export type ThinkingDisplayMode = "omitted" | "summarized" | "preserve";
export const CLAUDE_CODE_TOOLS = [
	"Read",
	"Write",
	"Edit",
	"Bash",
	"Grep",
	"Glob",
	"Agent",
	"ListAgents",
	"ScheduleWakeup",
	"ReportFindings",
	"AskUserQuestion",
	"EnterPlanMode",
	"ExitPlanMode",
	"KillShell",
	"NotebookEdit",
	"Skill",
	"Task",
	"TaskOutput",
	"TodoWrite",
	"ToolSearch",
	"WebFetch",
	"WebSearch",
	"Workflow",
] as const;
const CLAUDE_CODE_TOOL_LOOKUP = new Map(
	CLAUDE_CODE_TOOLS.map((name) => [name.toLowerCase(), name]),
);
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

export interface ClaudeCodeIdentity {
	deviceId: string;
	accountUuid: string;
}

export type ClaudeCodeIdentitySource =
	| ClaudeCodeIdentity
	| undefined
	| Promise<ClaudeCodeIdentity | undefined>
	| (() =>
			| ClaudeCodeIdentity
			| undefined
			| Promise<ClaudeCodeIdentity | undefined>);

export function resolveClaudeCodeVersion(
	env: NodeJS.ProcessEnv = process.env,
): string {
	const override = env.PI_BLACK_CLAUDE_CODE_VERSION?.trim();
	return override && SEMVER_RE.test(override) ? override : CLAUDE_CODE_VERSION;
}

export function resolveClaudeCodeEntrypoint(
	env: NodeJS.ProcessEnv = process.env,
): string {
	const override = env.PI_BLACK_CLAUDE_CODE_ENTRYPOINT?.trim();
	return override && ENTRYPOINT_RE.test(override)
		? override
		: CLAUDE_CODE_ENTRYPOINT;
}

export function resolveContextManagementMode(
	env: NodeJS.ProcessEnv = process.env,
): ContextManagementMode {
	const value = env.PI_BLACK_CONTEXT_MANAGEMENT?.trim().toLowerCase();
	if (isDisabledFlag(value)) return "off";
	if (value === "aggressive") return "aggressive";
	if (value === "compact") return "compact";
	return "cc";
}

export function resolveServerCompactTrigger(
	env: NodeJS.ProcessEnv = process.env,
): number {
	const raw = env.PI_BLACK_SERVER_COMPACT_TRIGGER?.trim();
	if (!raw) return DEFAULT_SERVER_COMPACT_TRIGGER;
	const parsed = Number(raw);
	if (!Number.isFinite(parsed) || parsed <= 0) {
		return DEFAULT_SERVER_COMPACT_TRIGGER;
	}
	return Math.max(MIN_SERVER_COMPACT_TRIGGER, Math.floor(parsed));
}

export function resolveThinkingDisplayMode(
	env: NodeJS.ProcessEnv = process.env,
): ThinkingDisplayMode {
	const value = env.PI_BLACK_THINKING_DISPLAY?.trim().toLowerCase();
	if (value === "omitted") return "omitted";
	if (value === "summarized") return "summarized";
	if (value === "preserve" || value === "off" || value === "0") {
		return "preserve";
	}
	return "summarized";
}

export function resolveScrubHarnessIdentityEnabled(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return !isDisabledFlag(env.PI_BLACK_SCRUB_HARNESS_IDENTITY);
}

export function scrubStockHarnessIdentity(text: string): string {
	let result = text;
	for (const identity of STOCK_HARNESS_IDENTITIES) {
		if (result.includes(identity)) {
			result = result.replace(identity, LEGACY_PI_OAUTH_SYSTEM_PROMPT);
		}
	}
	return result;
}

export function toClaudeCodeToolName(name: string): string {
	return CLAUDE_CODE_TOOL_LOOKUP.get(name.toLowerCase()) ?? name;
}

function remapPayloadToolNames(payload: JsonObject): void {
	if (Array.isArray(payload.tools)) {
		let changed = false;
		const mapped = payload.tools.map((tool) => {
			if (isObject(tool) && typeof tool.name === "string") {
				const ccName = toClaudeCodeToolName(tool.name);
				if (ccName !== tool.name) {
					changed = true;
					return { ...tool, name: ccName };
				}
			}
			return tool;
		});
		if (changed) payload.tools = mapped;
	}

	if (
		isObject(payload.tool_choice) &&
		payload.tool_choice.type === "tool" &&
		typeof payload.tool_choice.name === "string"
	) {
		const ccName = toClaudeCodeToolName(payload.tool_choice.name);
		if (ccName !== payload.tool_choice.name) {
			payload.tool_choice = { ...payload.tool_choice, name: ccName };
		}
	}

	if (Array.isArray(payload.messages)) {
		let msgsChanged = false;
		const nextMessages = payload.messages.map((msg) => {
			if (!isObject(msg) || !Array.isArray(msg.content)) return msg;
			let contentChanged = false;
			const nextContent = msg.content.map((block) => {
				if (!isObject(block)) return block;
				if (block.type === "tool_use" && typeof block.name === "string") {
					const ccName = toClaudeCodeToolName(block.name);
					if (ccName !== block.name) {
						contentChanged = true;
						return { ...block, name: ccName };
					}
				} else if (
					block.type === "tool_addition" &&
					isObject(block.tool) &&
					isObject(block.tool.definition) &&
					typeof block.tool.definition.name === "string"
				) {
					const ccName = toClaudeCodeToolName(block.tool.definition.name);
					if (ccName !== block.tool.definition.name) {
						contentChanged = true;
						return {
							...block,
							tool: {
								...block.tool,
								definition: { ...block.tool.definition, name: ccName },
							},
						};
					}
				} else if (
					block.type === "tool_removal" &&
					isObject(block.tool) &&
					typeof block.tool.name === "string"
				) {
					const ccName = toClaudeCodeToolName(block.tool.name);
					if (ccName !== block.tool.name) {
						contentChanged = true;
						return { ...block, tool: { ...block.tool, name: ccName } };
					}
				}
				return block;
			});
			if (contentChanged) {
				msgsChanged = true;
				return { ...msg, content: nextContent };
			}
			return msg;
		});
		if (msgsChanged) payload.messages = nextMessages;
	}
}

function extractPromptText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter(
			(block): block is { type: string; text: string } =>
				isObject(block) && block.type === "text" && typeof block.text === "string",
		)
		.map((block) => block.text)
		.join("");
}

function firstUserPrompt(messages: readonly unknown[]): string {
	for (const message of messages) {
		if (!isObject(message) || message.role !== "user") continue;
		const text = extractPromptText(message.content);
		if (text.trim().length > 0) return text;
	}
	return "";
}

function bytesToHex(bytes: Uint8Array): string {
	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(
		"",
	);
}

export async function claudeCodeVersionFingerprint(
	messages: readonly (Message | JsonObject)[],
	version = resolveClaudeCodeVersion(),
): Promise<string> {
	const prompt = firstUserPrompt(messages);
	const selected = [4, 7, 20].map((index) => prompt[index] || "0").join("");
	const input = TEXT_ENCODER.encode(`59cf53e54c78${selected}${version}`);
	const digest = await crypto.subtle.digest("SHA-256", input);
	return bytesToHex(new Uint8Array(digest)).slice(0, 3);
}

export function resolveBillingAttributionEnabled(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return !isDisabledFlag(env.PI_BLACK_BILLING_ATTRIBUTION);
}

export async function buildClaudeCodeBillingHeader(
	messages: readonly (Message | JsonObject)[],
	version = resolveClaudeCodeVersion(),
	entrypoint = resolveClaudeCodeEntrypoint(),
	env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
	const fingerprint = await claudeCodeVersionFingerprint(messages, version);
	const header = `${BILLING_HEADER_PREFIX}cc_version=${version}.${fingerprint}; cc_entrypoint=${entrypoint}; ${CCH_PLACEHOLDER};`;
	if (!resolveBillingAttributionEnabled(env)) return header;
	let userPrompts = 0;
	for (const message of messages) {
		if (!isObject(message) || message.role !== "user") continue;
		const content = message.content;
		const toolResultOnly =
			Array.isArray(content) &&
			content.every((block) => isObject(block) && block.type === "tool_result");
		if (!toolResultOnly) userPrompts++;
	}
	if (userPrompts <= 0) return header;
	// Native 2.1.336 first-party main turns append per-turn attribution after
	// cch: a fresh v4 prompt id, the turn origin (human for cli, sdk for sdk-cli),
	// and prompt/turn indexes. Native's exact index counting is tied to its own
	// request lifecycle and is not reconstructable from the request alone, so the
	// indexes track the user-turn count (see README). cch covers these bytes.
	const turnOrigin = entrypoint.startsWith("sdk") ? "sdk" : "human";
	return `${header} cc_prompt_id=${crypto.randomUUID()}; cc_turn_origin=${turnOrigin}; cc_prompt_index=${userPrompts}; cc_turn_index=${userPrompts};`;
}

export function parseClaudeCodeIdentity(
	value: unknown,
): ClaudeCodeIdentity | undefined {
	if (
		!isObject(value) ||
		typeof value.userID !== "string" ||
		!isObject(value.oauthAccount)
	)
		return undefined;
	const accountUuid = value.oauthAccount.accountUuid;
	if (!/^[0-9a-f]{64}$/u.test(value.userID) || typeof accountUuid !== "string")
		return undefined;
	if (
		!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
			accountUuid,
		)
	) {
		return undefined;
	}
	return { deviceId: value.userID, accountUuid };
}

export function createIdentityResolver(
	env: NodeJS.ProcessEnv = process.env,
	configPath?: string,
): () => Promise<ClaudeCodeIdentity | undefined> {
	let cachedPath: string | undefined;
	let cachedMtimeMs: number | undefined;
	let cachedSize: number | undefined;
	let cachedIdentity: ClaudeCodeIdentity | undefined;

	return async () => {
		const deviceId = env.CLAUDE_CODE_DEVICE_ID;
		const accountUuid = env.CLAUDE_CODE_ACCOUNT_UUID;
		if (deviceId && accountUuid) {
			const fromEnvironment = parseClaudeCodeIdentity({
				userID: deviceId,
				oauthAccount: { accountUuid },
			});
			if (fromEnvironment) return fromEnvironment;
		}

		const path =
			configPath ?? join(env.CLAUDE_CONFIG_DIR || homedir(), ".claude.json");
		try {
			const info = await stat(path);
			if (
				path === cachedPath &&
				info.mtimeMs === cachedMtimeMs &&
				info.size === cachedSize
			) {
				return cachedIdentity;
			}
			const parsed = parseClaudeCodeIdentity(
				JSON.parse(await readFile(path, "utf8")),
			);
			cachedPath = path;
			cachedMtimeMs = info.mtimeMs;
			cachedSize = info.size;
			cachedIdentity = parsed;
			return parsed;
		} catch {
			cachedPath = undefined;
			cachedMtimeMs = undefined;
			cachedSize = undefined;
			cachedIdentity = undefined;
			return undefined;
		}
	};
}

async function resolveIdentity(
	source: ClaudeCodeIdentitySource,
): Promise<ClaudeCodeIdentity | undefined> {
	return typeof source === "function" ? await source() : await source;
}

export interface TransformPayloadOptions {
	contextManagement?: boolean | ContextManagementMode;
	thinkingDisplay?: ThinkingDisplayMode;
	scrubHarnessIdentity?: boolean;
}

export async function transformClaudeCodePayload(
	payload: unknown,
	context: Context,
	sessionId: string | undefined,
	identity: ClaudeCodeIdentity | undefined,
	options?: TransformPayloadOptions,
): Promise<JsonObject> {
	if (!isObject(payload))
		throw new Error("Pi Black expected an Anthropic JSON request object");
	const existingSystem = Array.isArray(payload.system)
		? payload.system
		: typeof payload.system === "string" && payload.system.length > 0
			? [{ type: "text", text: payload.system }]
			: [];
	const firstSystemText = isObject(existingSystem[0])
		? existingSystem[0].text
		: undefined;
	const secondSystemText = isObject(existingSystem[1])
		? existingSystem[1].text
		: undefined;
	const remainingSystem =
		typeof firstSystemText === "string" &&
		firstSystemText.startsWith(BILLING_HEADER_PREFIX) &&
		secondSystemText === AGENT_SDK_SYSTEM_PROMPT
			? existingSystem.slice(2)
			: firstSystemText === LEGACY_PI_OAUTH_SYSTEM_PROMPT
				? existingSystem.slice(1)
				: existingSystem;
	const shouldScrubIdentity =
		options?.scrubHarnessIdentity ?? resolveScrubHarnessIdentityEnabled();
	const sanitizedRemainingSystem = shouldScrubIdentity
		? remainingSystem.map((block) => {
				if (
					isObject(block) &&
					block.type === "text" &&
					typeof block.text === "string"
				) {
					const scrubbed = scrubStockHarnessIdentity(block.text);
					return scrubbed === block.text ? block : { ...block, text: scrubbed };
				}
				return block;
			})
		: remainingSystem;
	const payloadMessages = Array.isArray(payload.messages)
		? payload.messages
		: [];
	const promptSource =
		firstUserPrompt(payloadMessages).length > 0
			? payloadMessages
			: context.messages;
	const billingHeader = await buildClaudeCodeBillingHeader(promptSource);
	const transformed: JsonObject = {
		...payload,
		system: [
			{ type: "text", text: billingHeader },
			{ type: "text", text: AGENT_SDK_SYSTEM_PROMPT },
			...sanitizedRemainingSystem,
		],
	};

	remapPayloadToolNames(transformed);

	if (identity && sessionId) {
		transformed.metadata = {
			...(isObject(payload.metadata) ? payload.metadata : {}),
			user_id: JSON.stringify({
				device_id: identity.deviceId,
				account_uuid: identity.accountUuid,
				session_id: sessionId,
			}),
		};
	}

	const thinkingDisplayMode =
		options?.thinkingDisplay ?? resolveThinkingDisplayMode();
	if (
		isObject(transformed.thinking) &&
		transformed.thinking.type === "adaptive" &&
		thinkingDisplayMode !== "preserve"
	) {
		transformed.thinking = {
			...transformed.thinking,
			display: thinkingDisplayMode,
		};
	}

	const cmOption = options?.contextManagement;
	const cmMode: ContextManagementMode =
		cmOption === undefined
			? resolveContextManagementMode()
			: cmOption === true
				? "cc"
				: cmOption === false
					? "off"
					: cmOption;
	const isAdaptiveThinking =
		isObject(transformed.thinking) && transformed.thinking.type === "adaptive";
	if (cmMode !== "off" && transformed.context_management === undefined) {
		if (cmMode === "aggressive") {
			const edits: JsonObject[] = [];
			if (isAdaptiveThinking) {
				edits.push({
					type: "clear_thinking_20251015",
					keep: { type: "thinking_turns", value: 2 },
				});
			}
			edits.push({
				type: "clear_tool_uses_20250919",
				trigger: { type: "input_tokens", value: 100_000 },
				keep: { type: "tool_uses", value: 4 },
				clear_at_least: { type: "input_tokens", value: 20_000 },
			});
			transformed.context_management = { edits };
			ensurePayloadBeta(transformed, CONTEXT_MANAGEMENT_BETA);
		} else if (cmMode === "compact") {
			const edits: JsonObject[] = [];
			if (isAdaptiveThinking) {
				edits.push({ type: "clear_thinking_20251015", keep: "all" });
				ensurePayloadBeta(transformed, CONTEXT_MANAGEMENT_BETA);
			}
			edits.push({
				type: "compact_20260112",
				trigger: {
					type: "input_tokens",
					value: resolveServerCompactTrigger(),
				},
			});
			transformed.context_management = { edits };
			ensurePayloadBeta(transformed, COMPACT_BETA);
		} else if (isAdaptiveThinking) {
			transformed.context_management = {
				edits: [{ type: "clear_thinking_20251015", keep: "all" }],
			};
			ensurePayloadBeta(transformed, CONTEXT_MANAGEMENT_BETA);
		}
	}

	if (Array.isArray(transformed.messages) && sessionId) {
		const withCompaction = sharedCompactionStore.injectCompactionBlocks(
			sessionId,
			transformed.messages,
		);
		if (withCompaction !== transformed.messages) {
			transformed.messages = withCompaction;
			ensurePayloadBeta(transformed, COMPACT_BETA);
		}
	}

	// Match Claude Code 2.1.336 betas when thinking or effort is active.
	if (
		isObject(transformed.thinking) &&
		transformed.thinking.type !== "disabled"
	) {
		ensurePayloadBeta(transformed, THINKING_TOKEN_COUNT_BETA);
	}
	if (
		isObject(transformed.output_config) &&
		typeof transformed.output_config.effort === "string"
	) {
		ensurePayloadBeta(transformed, EFFORT_BETA);
	}

	enforceCacheControlBudget(transformed);
	return transformed;
}

function requestHeaders(
	input: Parameters<FetchFunction>[0],
	init?: RequestInit,
): Headers {
	const headers = new Headers(
		input instanceof Request ? input.headers : undefined,
	);
	if (init?.headers) {
		for (const [name, value] of new Headers(init.headers))
			headers.set(name, value);
	}
	return headers;
}

function decodeRequestBody(
	body: BodyInit | null | undefined,
): string | undefined {
	if (typeof body === "string") return body;
	if (body instanceof ArrayBuffer) return TEXT_DECODER.decode(body);
	if (ArrayBuffer.isView(body)) return TEXT_DECODER.decode(body);
	return undefined;
}

export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 90_000;

export function resolveStreamIdleTimeoutMs(
	env: NodeJS.ProcessEnv = process.env,
): number {
	const raw = env.PI_BLACK_STREAM_IDLE_TIMEOUT_MS?.trim().toLowerCase();
	if (!raw) return DEFAULT_STREAM_IDLE_TIMEOUT_MS;
	if (isDisabledFlag(raw)) return 0;
	const parsed = Number(raw);
	return Number.isFinite(parsed) && parsed > 0
		? Math.floor(parsed)
		: DEFAULT_STREAM_IDLE_TIMEOUT_MS;
}

/**
 * Guards an Anthropic SSE response against silent mid-stream TCP hangs so dead
 * sockets abort cleanly (default 90s, well before a 5-minute prompt cache
 * expires) instead of freezing Pi for 5+ minutes.
 */
export function wrapSseResponseWithIdleTimeout(
	response: Response,
	timeoutMs: number,
	onStall?: () => void,
): Response {
	if (
		timeoutMs <= 0 ||
		!response.body ||
		!response.headers
			.get("content-type")
			?.toLowerCase()
			.includes("text/event-stream")
	) {
		return response;
	}
	const reader = response.body.getReader();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let cancelled = false;
	const clearTimer = () => {
		if (timer !== undefined) {
			clearTimeout(timer);
			timer = undefined;
		}
	};

	const guardedBody = new ReadableStream<Uint8Array>({
		async pull(controller) {
			let timedOut = false;
			const stallError = new Error(
				`Pi Black aborted stalled Anthropic SSE stream after ${Math.round(timeoutMs / 1000)}s with no data`,
			);
			const chunkPromise = reader.read();
			void chunkPromise.catch(() => {});
			const timeoutPromise = new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => {
					timedOut = true;
					onStall?.();
					reject(stallError);
					void reader.cancel("Pi Black SSE idle timeout").catch(() => {});
				}, timeoutMs);
				timer.unref?.();
			});

			try {
				const result = await Promise.race([chunkPromise, timeoutPromise]);
				clearTimer();
				if (cancelled) return;
				if (timedOut) {
					controller.error(stallError);
					return;
				}
				if (result.done) {
					controller.close();
				} else {
					controller.enqueue(result.value);
				}
			} catch (error) {
				clearTimer();
				if (cancelled) return;
				if (!timedOut) {
					void reader.cancel(error).catch(() => {});
				}
				controller.error(error);
			}
		},
		cancel(reason) {
			cancelled = true;
			clearTimer();
			return reader.cancel(reason);
		},
	});

	return new Response(guardedBody, {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers,
	});
}

export const SERVER_COMPACTION_ENTRY_TYPE = "pi-black:server-compaction";

interface CapturedCompactionRecord {
	compactionContent: string;
	assistantTextKey: string;
	assistantOrdinal?: number;
}

export interface PersistedServerCompactionState {
	version: 1;
	records: CapturedCompactionRecord[];
}

export function readServerCompactionState(
	branch: readonly unknown[],
): PersistedServerCompactionState | undefined {
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i] as
			| { type?: string; customType?: string; data?: unknown }
			| undefined;
		if (
			entry?.type !== "custom" ||
			entry.customType !== SERVER_COMPACTION_ENTRY_TYPE ||
			!isObject(entry.data) ||
			entry.data.version !== 1 ||
			!Array.isArray(entry.data.records)
		) {
			continue;
		}
		const records: CapturedCompactionRecord[] = [];
		for (const item of entry.data.records) {
			if (
				isObject(item) &&
				typeof item.compactionContent === "string" &&
				item.compactionContent.length > 0 &&
				typeof item.assistantTextKey === "string"
			) {
				const assistantOrdinal =
					typeof item.assistantOrdinal === "number" &&
					Number.isInteger(item.assistantOrdinal) &&
					item.assistantOrdinal >= 0
						? item.assistantOrdinal
						: undefined;
				records.push({
					compactionContent: item.compactionContent,
					assistantTextKey: item.assistantTextKey,
					...(assistantOrdinal !== undefined ? { assistantOrdinal } : {}),
				});
			}
		}
		return { version: 1, records };
	}
	return undefined;
}

function assistantMessageFingerprint(content: unknown): string {
	if (typeof content === "string") return content.trim().slice(0, 160);
	if (!Array.isArray(content)) return "";
	const texts: string[] = [];
	const toolUseIds: string[] = [];
	for (const block of content) {
		if (!isObject(block)) continue;
		if (block.type === "text" && typeof block.text === "string") {
			texts.push(block.text);
		} else if (block.type === "tool_use" && typeof block.id === "string") {
			toolUseIds.push(block.id);
		}
	}
	const textKey = texts.join("").trim().slice(0, 160);
	if (textKey) return textKey;
	return toolUseIds.length > 0 ? `tool:${toolUseIds.join(",")}` : "";
}

function countAssistantMessages(messages: unknown): number {
	if (!Array.isArray(messages)) return 0;
	let count = 0;
	for (const msg of messages) {
		if (isObject(msg) && msg.role === "assistant") count++;
	}
	return count;
}

/**
 * Captures Anthropic server-side `compaction` content blocks synchronously via
 * Pi's `onProviderStreamEvent` callback (which runs in order before `turn_end`)
 * and replays them onto the matching assistant message on subsequent turns so
 * Anthropic's server drops pre-compaction history instead of re-compacting.
 */
export class ServerCompactionStore {
	private readonly recordsBySession = new Map<
		string,
		CapturedCompactionRecord[]
	>();
	private readonly dirtySessions = new Set<string>();

	record(
		sessionId: string,
		compactionContent: string,
		assistantTextKey: string,
		assistantOrdinal?: number,
	): void {
		if (!sessionId || !compactionContent) return;
		const list = this.recordsBySession.get(sessionId) ?? [];
		if (!list.some((r) => r.compactionContent === compactionContent)) {
			list.push({
				compactionContent,
				assistantTextKey,
				...(assistantOrdinal !== undefined ? { assistantOrdinal } : {}),
			});
			this.recordsBySession.set(sessionId, list);
			this.dirtySessions.add(sessionId);
		}
	}

	restoreState(
		sessionId: string | undefined,
		state: PersistedServerCompactionState | undefined,
	): void {
		if (!sessionId || !state) return;
		this.recordsBySession.set(
			sessionId,
			state.records.map((r) => ({ ...r })),
		);
		this.dirtySessions.delete(sessionId);
	}

	consumeDirtyState(
		sessionId: string | undefined,
	): PersistedServerCompactionState | undefined {
		if (!sessionId || !this.dirtySessions.has(sessionId)) return undefined;
		this.dirtySessions.delete(sessionId);
		const records = this.recordsBySession.get(sessionId) ?? [];
		return { version: 1, records: records.map((r) => ({ ...r })) };
	}

	injectCompactionBlocks(sessionId: string, messages: unknown[]): unknown[] {
		const records = this.recordsBySession.get(sessionId);
		if (!records || records.length === 0) return messages;

		const usedRecordIndices = new Set<number>();
		const assistantSlots: Array<{
			msgIndex: number;
			ordinal: number;
			msg: JsonObject;
			contentArr: unknown[];
			fp: string;
			hasCompaction: boolean;
		}> = [];

		let ordinal = 0;
		for (let i = 0; i < messages.length; i++) {
			const msg = messages[i];
			if (!isObject(msg) || msg.role !== "assistant") continue;
			const currentOrdinal = ordinal++;
			const contentArr = Array.isArray(msg.content)
				? msg.content
				: typeof msg.content === "string"
					? [{ type: "text", text: msg.content }]
					: undefined;
			if (!contentArr) continue;
			const existingCompaction = contentArr.find(
				(b) => isObject(b) && b.type === "compaction",
			);
			if (existingCompaction) {
				const existingContent =
					isObject(existingCompaction) &&
					typeof existingCompaction.content === "string"
						? existingCompaction.content
						: undefined;
				if (existingContent) {
					const idx = records.findIndex(
						(r, rIdx) =>
							!usedRecordIndices.has(rIdx) &&
							r.compactionContent === existingContent,
					);
					if (idx >= 0) usedRecordIndices.add(idx);
				}
				assistantSlots.push({
					msgIndex: i,
					ordinal: currentOrdinal,
					msg,
					contentArr,
					fp: "",
					hasCompaction: true,
				});
				continue;
			}
			assistantSlots.push({
				msgIndex: i,
				ordinal: currentOrdinal,
				msg,
				contentArr,
				fp: assistantMessageFingerprint(contentArr),
				hasCompaction: false,
			});
		}

		const assigned = new Map<number, CapturedCompactionRecord>();

		// Pass 1: exact assistant ordinal matches (prevents attaching to an earlier identical reply).
		for (let rIdx = 0; rIdx < records.length; rIdx++) {
			if (usedRecordIndices.has(rIdx)) continue;
			const rec = records[rIdx];
			if (rec.assistantOrdinal === undefined) continue;
			const slot = assistantSlots.find(
				(s) =>
					!s.hasCompaction &&
					!assigned.has(s.msgIndex) &&
					s.ordinal === rec.assistantOrdinal &&
					(rec.assistantTextKey.length === 0 ||
						s.fp === rec.assistantTextKey),
			);
			if (slot) {
				usedRecordIndices.add(rIdx);
				assigned.set(slot.msgIndex, rec);
			}
		}

		// Pass 2: fallback fingerprint matching from newest assistant reply backwards,
		// matching the newest unused record first so repeated short replies ("Done.")
		// attach to the compacted turn instead of an older turn.
		for (let sIdx = assistantSlots.length - 1; sIdx >= 0; sIdx--) {
			const slot = assistantSlots[sIdx];
			if (slot.hasCompaction || assigned.has(slot.msgIndex) || !slot.fp) {
				continue;
			}
			let matchIdx = -1;
			for (let rIdx = records.length - 1; rIdx >= 0; rIdx--) {
				const rec = records[rIdx];
				if (
					!usedRecordIndices.has(rIdx) &&
					rec.assistantTextKey.length > 0 &&
					rec.assistantTextKey === slot.fp
				) {
					matchIdx = rIdx;
					break;
				}
			}
			if (matchIdx >= 0) {
				usedRecordIndices.add(matchIdx);
				assigned.set(slot.msgIndex, records[matchIdx]);
			}
		}

		if (assigned.size === 0) return messages;
		return messages.map((msg, idx) => {
			const match = assigned.get(idx);
			if (!match || !isObject(msg)) return msg;
			const contentArr = Array.isArray(msg.content)
				? msg.content
				: typeof msg.content === "string"
					? [{ type: "text", text: msg.content }]
					: [];
			return {
				...msg,
				content: [
					{ type: "compaction", content: match.compactionContent },
					...contentArr,
				],
			};
		});
	}

	/**
	 * Creates a synchronous Anthropic SSE event observer for Pi's
	 * `options.onProviderStreamEvent`. Records captured `compaction` blocks
	 * immediately on `message_stop` (strictly before `turn_end` runs).
	 */
	createStreamEventObserver(
		sessionId: string,
		getAssistantOrdinal?: () => number | undefined,
	): (event: unknown) => void {
		let compactionIndex = -1;
		let compactionText = "";
		let assistantText = "";
		const toolUseIds: string[] = [];
		let recorded = false;

		const flush = () => {
			if (recorded || compactionText.length === 0) return;
			recorded = true;
			const key =
				assistantText.trim().slice(0, 160) ||
				(toolUseIds.length > 0 ? `tool:${toolUseIds.join(",")}` : "");
			this.record(
				sessionId,
				compactionText,
				key,
				getAssistantOrdinal?.(),
			);
		};

		return (evt: unknown) => {
			if (!isObject(evt)) return;
			if (evt.type === "message_start") {
				compactionIndex = -1;
				compactionText = "";
				assistantText = "";
				toolUseIds.length = 0;
				recorded = false;
				return;
			}
			if (evt.type === "content_block_start" && isObject(evt.content_block)) {
				if (
					evt.content_block.type === "compaction" &&
					typeof evt.index === "number"
				) {
					compactionIndex = evt.index;
					compactionText =
						typeof evt.content_block.content === "string"
							? evt.content_block.content
							: "";
				} else if (
					evt.content_block.type === "tool_use" &&
					typeof evt.content_block.id === "string"
				) {
					toolUseIds.push(evt.content_block.id);
				}
			} else if (evt.type === "content_block_delta" && isObject(evt.delta)) {
				if (
					evt.index === compactionIndex &&
					evt.delta.type === "compaction_delta" &&
					typeof evt.delta.content === "string"
				) {
					compactionText += evt.delta.content;
				} else if (
					evt.delta.type === "text_delta" &&
					typeof evt.delta.text === "string"
				) {
					const trimmedSoFar = assistantText.trimStart();
					if (trimmedSoFar.length < 200) {
						assistantText = trimmedSoFar + evt.delta.text;
					}
				}
			} else if (evt.type === "message_stop") {
				flush();
			}
		};
	}

	reset(sessionId?: string): void {
		if (sessionId) {
			this.recordsBySession.delete(sessionId);
			this.dirtySessions.delete(sessionId);
		} else {
			this.recordsBySession.clear();
			this.dirtySessions.clear();
		}
	}
}

export const sharedCompactionStore = new ServerCompactionStore();
export const sharedFilesOffloader = new FilesApiImageOffloader();

export interface ClaudeCodeFetchOptions {
	onResponse?: (response: Response) => void;
	onStreamStall?: () => void;
	streamIdleTimeoutMs?: number;
	sessionId?: string;
	filesApiImages?: boolean;
	filesOffloader?: FilesApiImageOffloader;
}

export function createClaudeCodeFetch(
	fetchImplementation: FetchFunction,
	onResponseOrOptions?:
		| ((response: Response) => void)
		| ClaudeCodeFetchOptions,
): FetchFunction {
	const opts: ClaudeCodeFetchOptions =
		typeof onResponseOrOptions === "function"
			? { onResponse: onResponseOrOptions }
			: (onResponseOrOptions ?? {});
	let attempt = 0;

	return async (input, init) => {
		const currentAttempt = attempt++;
		const headers = requestHeaders(input, init);
		if (!headers.has("x-client-request-id"))
			headers.set("x-client-request-id", crypto.randomUUID());
		// Pi's retryProviderRequest creates a fresh SDK request on every retry so
		// x-stainless-retry-count stays stuck at 0; fix it for retry wire parity.
		if (currentAttempt > 0) {
			headers.set("x-stainless-retry-count", String(currentAttempt));
		}

		const timeoutMs =
			opts.streamIdleTimeoutMs ?? resolveStreamIdleTimeoutMs();
		const offloadEnabled =
			opts.filesApiImages ?? resolveFilesApiImagesEnabled();
		const offloader = opts.filesOffloader ?? sharedFilesOffloader;

		const finish = async (
			response: Response,
			offloadedFileIds: readonly string[],
		) => {
			if (
				offloadedFileIds.length > 0 &&
				(response.status === 400 || response.status === 404)
			) {
				try {
					const errText = await response.clone().text();
					const evicted = offloader.evictFileIdsMatching(
						errText,
						opts.sessionId,
					);
					if (
						evicted === 0 &&
						(response.status === 404 || /\bfile(?:_id)?\b/iu.test(errText))
					) {
						offloader.evictFileIds(offloadedFileIds, opts.sessionId);
					}
				} catch {
					// Best-effort eviction; never mask the upstream response.
				}
			}
			opts.onResponse?.(response);
			return wrapSseResponseWithIdleTimeout(
				response,
				timeoutMs,
				opts.onStreamStall,
			);
		};

		const requestUrl =
			typeof input === "string"
				? input
				: input instanceof URL
					? input.toString()
					: input.url;
		const signal =
			init?.signal ?? (input instanceof Request ? input.signal : undefined);

		const prepareBody = async (
			rawBody: string,
		): Promise<{ body: string; offloadedFileIds: string[] }> => {
			let body = rawBody;
			let offloadedFileIds: string[] = [];
			if (offloadEnabled) {
				const offloaded = await offloader.offloadPayloadImages(
					body,
					requestUrl,
					headers,
					fetchImplementation,
					opts.sessionId,
					signal ?? undefined,
				);
				body = offloaded.body;
				offloadedFileIds = offloaded.offloadedFileIds;
			}
			return { body: patchClaudeCodeCch(body), offloadedFileIds };
		};

		const decodedBody = decodeRequestBody(init?.body);
		if (decodedBody !== undefined) {
			const prepared = await prepareBody(decodedBody);
			const response = await fetchImplementation(input, {
				...init,
				headers,
				body: prepared.body,
			});
			return await finish(response, prepared.offloadedFileIds);
		}
		if (input instanceof Request) {
			const body = await input.clone().text();
			const prepared = await prepareBody(body);
			const request = new Request(input, {
				headers,
				body: prepared.body,
			});
			const response = await fetchImplementation(request);
			return await finish(response, prepared.offloadedFileIds);
		}
		throw new Error(
			"Pi Black OAuth request body is not available for cch patching",
		);
	};
}

export function claudeCodeHeaders(
	sessionId: string | undefined,
	version = resolveClaudeCodeVersion(),
	entrypoint = resolveClaudeCodeEntrypoint(),
): ProviderHeaders {
	return {
		"user-agent": `claude-cli/${version} (external, ${entrypoint})`,
		"x-app": "cli",
		...(sessionId ? { "x-claude-code-session-id": sessionId } : {}),
	};
}

function mergeHeadersCaseInsensitive(
	base: ProviderHeaders | undefined,
	overrides: ProviderHeaders,
): ProviderHeaders {
	const overrideKeys = new Set(
		Object.keys(overrides).map((key) => key.toLowerCase()),
	);
	const merged: ProviderHeaders = {};
	if (base) {
		for (const [key, value] of Object.entries(base)) {
			if (!overrideKeys.has(key.toLowerCase())) merged[key] = value;
		}
	}
	return { ...merged, ...overrides };
}

function getHeaderCaseInsensitive(
	headers: ProviderHeaders | undefined,
	name: string,
): string | undefined {
	if (!headers) return undefined;
	const target = name.toLowerCase();
	for (const [key, value] of Object.entries(headers)) {
		if (
			key.toLowerCase() === target &&
			typeof value === "string" &&
			value.trim()
		)
			return value.trim();
	}
	return undefined;
}

export function isAnthropicOAuthToken(apiKey: string | undefined): boolean {
	return apiKey?.includes("sk-ant-oat") === true;
}

function isPrefixCacheSummaryPayload(payload: JsonObject): boolean {
	if (!Array.isArray(payload.messages) || payload.messages.length === 0) {
		return false;
	}
	for (let i = payload.messages.length - 1; i >= 0; i--) {
		const msg = payload.messages[i];
		if (!isObject(msg)) continue;
		if (
			msg.role === "system" &&
			Array.isArray(msg.content) &&
			msg.content.length === 0
		) {
			continue;
		}
		return (
			msg.role === "user" && extractPromptText(msg.content).startsWith(SUMMARY_PROMPT)
		);
	}
	return false;
}

export function mergeClaudeCodeOptions<T extends StreamOptions>(
	options: T,
	context: Context,
	identity: ClaudeCodeIdentitySource,
	telemetry?: PiBlackTelemetry,
	stabilizer?: PrefixStabilizer,
): T {
	const originalOnPayload = options.onPayload;
	const originalOnProviderStreamEvent = options.onProviderStreamEvent;
	const transport = options.fetch ?? globalThis.fetch;
	const effectiveSessionId =
		options.sessionId ??
		getHeaderCaseInsensitive(options.headers, "x-session-id");
	let expectedAssistantOrdinal: number | undefined;
	let observeCompaction = false;
	const compactionObserver = effectiveSessionId
		? sharedCompactionStore.createStreamEventObserver(
				effectiveSessionId,
				() => expectedAssistantOrdinal,
			)
		: undefined;

	return {
		...options,
		headers: mergeHeadersCaseInsensitive(
			options.headers,
			claudeCodeHeaders(effectiveSessionId),
		),
		fetch: createClaudeCodeFetch(transport, {
			sessionId: effectiveSessionId,
			onResponse: telemetry
				? (response) =>
						telemetry.recordResponse(
							response.status,
							response.headers,
							Date.now(),
							effectiveSessionId,
						)
				: undefined,
			onStreamStall: telemetry
				? () => telemetry.recordStreamStallAborted()
				: undefined,
		}),
		...(compactionObserver || originalOnProviderStreamEvent
			? {
					onProviderStreamEvent: async (event, model) => {
						if (observeCompaction) compactionObserver?.(event);
						await originalOnProviderStreamEvent?.(event, model);
					},
				}
			: {}),
		onPayload: async (payload, model) => {
			const prior = await originalOnPayload?.(payload, model);
			const transformed = await transformClaudeCodePayload(
				prior ?? payload,
				context,
				effectiveSessionId,
				await resolveIdentity(identity),
			);
			const stabilized = stabilizer
				? stabilizer.stabilize(effectiveSessionId, transformed)
				: { payload: transformed, quarantined: false, deltaLines: 0 };
			const isWarmPing = stabilized.payload.max_tokens === 1;
			const isSummaryRequest = isPrefixCacheSummaryPayload(stabilized.payload);
			const optimized = optimizeAnthropicPayload(stabilized.payload, {
				observedCachedTokens: telemetry?.observedCachedTokens(effectiveSessionId),
				fiveHourUtilization:
					telemetry?.snapshot().rateLimits?.fiveHourUtilization,
				warmPingPin: isWarmPing
					? telemetry?.getWarmPingPin(effectiveSessionId)
					: undefined,
				ratchetMessageTtl:
					telemetry?.isMessageTtlRatcheted(effectiveSessionId),
				stickyMessage1h: telemetry?.isMessageTtlSticky1h(effectiveSessionId),
				maxRecentGapMs: telemetry?.getSessionMaxRecentGapMs(effectiveSessionId),
				headlessThrift: telemetry?.isSessionHeadless(effectiveSessionId),
			});
			expectedAssistantOrdinal = countAssistantMessages(
				optimized.payload.messages,
			);
			observeCompaction =
				!isWarmPing &&
				!isSummaryRequest &&
				((Array.isArray(optimized.payload.betas) &&
					optimized.payload.betas.includes(COMPACT_BETA)) ||
					resolveContextManagementMode() === "compact");
			telemetry?.recordPayload(effectiveSessionId, optimized.payload, {
				effectiveMessageTtlMs: optimized.effectiveMessageTtlMs,
				autoPromoted1h: optimized.autoPromoted1h,
				effortDowngraded: optimized.effortDowngraded,
				breakpointsTrimmed: optimized.breakpointsTrimmed,
				systemQuarantined: stabilized.quarantined,
				warmPingSnapshot: optimized.warmPingSnapshot,
				isWarmPing: isWarmPing || isSummaryRequest,
			});
			return optimized.payload;
		},
	};
}
