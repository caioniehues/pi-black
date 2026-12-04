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
	isObject,
	type JsonObject,
	LEGACY_PI_OAUTH_SYSTEM_PROMPT,
} from "./utils.ts";

export const CLAUDE_CODE_VERSION = "2.1.336";
// Use interactive "cli" entrypoint rather than "sdk-cli": headless sdk-*
// entrypoints incur a ~1.8x-2.9x 5-hour subscription window multiplier
// (anthropics/claude-code#97074). Intentionally does not inherit
// process.env.CLAUDE_CODE_ENTRYPOINT so launching Pi from inside an SDK
// session never silently re-enables sdk-cli.
export const CLAUDE_CODE_ENTRYPOINT = "cli";

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
const ENTRYPOINT_RE = /^[a-z0-9][a-z0-9-]{0,31}$/u;
const CCH_PLACEHOLDER = "cch=00000";
const CCH_SEED = 0x4d659218e32a3268n;
const MASK_64 = 0xffffffffffffffffn;
const PRIME64_1 = 0x9e3779b185ebca87n;
const PRIME64_2 = 0xc2b2ae3d27d4eb4fn;
const PRIME64_3 = 0x165667b19e3779f9n;
const PRIME64_4 = 0x85ebca77c2b2ae63n;
const PRIME64_5 = 0x27d4eb2f165667c5n;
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
	if (
		value === "0" ||
		value === "false" ||
		value === "no" ||
		value === "off"
	) {
		return "off";
	}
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
	const value = env.PI_BLACK_SCRUB_HARNESS_IDENTITY?.trim().toLowerCase();
	if (
		value === "0" ||
		value === "false" ||
		value === "no" ||
		value === "off"
	) {
		return false;
	}
	return true;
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

function rotateLeft(value: bigint, bits: bigint): bigint {
	const normalized = value & MASK_64;
	return ((normalized << bits) | (normalized >> (64n - bits))) & MASK_64;
}

function readUint32LE(bytes: Uint8Array, offset: number): bigint {
	return BigInt(
		(bytes[offset] |
			(bytes[offset + 1] << 8) |
			(bytes[offset + 2] << 16) |
			(bytes[offset + 3] << 24)) >>>
			0,
	);
}

function readUint64LE(bytes: Uint8Array, offset: number): bigint {
	return readUint32LE(bytes, offset) | (readUint32LE(bytes, offset + 4) << 32n);
}

function round(accumulator: bigint, input: bigint): bigint {
	const mixed = (accumulator + input * PRIME64_2) & MASK_64;
	return (rotateLeft(mixed, 31n) * PRIME64_1) & MASK_64;
}

function mergeRound(accumulator: bigint, value: bigint): bigint {
	return ((accumulator ^ round(0n, value)) * PRIME64_1 + PRIME64_4) & MASK_64;
}

export class XxHash64Hasher {
	private readonly seed: bigint;
	private v1: bigint;
	private v2: bigint;
	private v3: bigint;
	private v4: bigint;
	private totalLength = 0n;
	private readonly buffer = new Uint8Array(32);
	private buffered = 0;

	constructor(seed = 0n) {
		this.seed = seed & MASK_64;
		this.v1 = (this.seed + PRIME64_1 + PRIME64_2) & MASK_64;
		this.v2 = (this.seed + PRIME64_2) & MASK_64;
		this.v3 = this.seed;
		this.v4 = (this.seed - PRIME64_1) & MASK_64;
	}

	update(chunk: Uint8Array): this {
		if (chunk.length === 0) return this;
		this.totalLength += BigInt(chunk.length);
		let offset = 0;

		if (this.buffered > 0) {
			const fill = Math.min(32 - this.buffered, chunk.length);
			this.buffer.set(chunk.subarray(0, fill), this.buffered);
			this.buffered += fill;
			offset += fill;
			if (this.buffered === 32) {
				this.v1 = round(this.v1, readUint64LE(this.buffer, 0));
				this.v2 = round(this.v2, readUint64LE(this.buffer, 8));
				this.v3 = round(this.v3, readUint64LE(this.buffer, 16));
				this.v4 = round(this.v4, readUint64LE(this.buffer, 24));
				this.buffered = 0;
			}
		}

		while (offset <= chunk.length - 32) {
			this.v1 = round(this.v1, readUint64LE(chunk, offset));
			this.v2 = round(this.v2, readUint64LE(chunk, offset + 8));
			this.v3 = round(this.v3, readUint64LE(chunk, offset + 16));
			this.v4 = round(this.v4, readUint64LE(chunk, offset + 24));
			offset += 32;
		}

		if (offset < chunk.length) {
			const remaining = chunk.length - offset;
			this.buffer.set(chunk.subarray(offset), 0);
			this.buffered = remaining;
		}

		return this;
	}

	digest(): bigint {
		let hash: bigint;
		if (this.totalLength >= 32n) {
			hash =
				(rotateLeft(this.v1, 1n) +
					rotateLeft(this.v2, 7n) +
					rotateLeft(this.v3, 12n) +
					rotateLeft(this.v4, 18n)) &
				MASK_64;
			hash = mergeRound(hash, this.v1);
			hash = mergeRound(hash, this.v2);
			hash = mergeRound(hash, this.v3);
			hash = mergeRound(hash, this.v4);
		} else {
			hash = (this.seed + PRIME64_5) & MASK_64;
		}

		hash = (hash + this.totalLength) & MASK_64;
		let offset = 0;
		while (offset <= this.buffered - 8) {
			const lane = round(0n, readUint64LE(this.buffer, offset));
			hash = (rotateLeft(hash ^ lane, 27n) * PRIME64_1 + PRIME64_4) & MASK_64;
			offset += 8;
		}
		if (offset <= this.buffered - 4) {
			hash ^= readUint32LE(this.buffer, offset) * PRIME64_1;
			hash = (rotateLeft(hash, 23n) * PRIME64_2 + PRIME64_3) & MASK_64;
			offset += 4;
		}
		while (offset < this.buffered) {
			hash ^= BigInt(this.buffer[offset]) * PRIME64_5;
			hash = (rotateLeft(hash, 11n) * PRIME64_1) & MASK_64;
			offset++;
		}

		hash ^= hash >> 33n;
		hash = (hash * PRIME64_2) & MASK_64;
		hash ^= hash >> 29n;
		hash = (hash * PRIME64_3) & MASK_64;
		hash ^= hash >> 32n;
		return hash & MASK_64;
	}
}

export function xxHash64(bytes: Uint8Array, seed = 0n): bigint {
	return new XxHash64Hasher(seed).update(bytes).digest();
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

export async function buildClaudeCodeBillingHeader(
	messages: readonly (Message | JsonObject)[],
	version = resolveClaudeCodeVersion(),
	entrypoint = resolveClaudeCodeEntrypoint(),
): Promise<string> {
	const fingerprint = await claudeCodeVersionFingerprint(messages, version);
	return `x-anthropic-billing-header: cc_version=${version}.${fingerprint}; cc_entrypoint=${entrypoint}; ${CCH_PLACEHOLDER};`;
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
		firstSystemText.startsWith("x-anthropic-billing-header: ") &&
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
	const ensureBeta = (beta: string) => {
		const existingBetas = Array.isArray(transformed.betas)
			? transformed.betas.filter((item): item is string => typeof item === "string")
			: [];
		if (!existingBetas.includes(beta)) {
			transformed.betas = [...existingBetas, beta];
		}
	};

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
			ensureBeta(CONTEXT_MANAGEMENT_BETA);
		} else if (cmMode === "compact") {
			const edits: JsonObject[] = [];
			if (isAdaptiveThinking) {
				edits.push({ type: "clear_thinking_20251015", keep: "all" });
				ensureBeta(CONTEXT_MANAGEMENT_BETA);
			}
			edits.push({
				type: "compact_20260112",
				trigger: {
					type: "input_tokens",
					value: resolveServerCompactTrigger(),
				},
			});
			transformed.context_management = { edits };
			ensureBeta(COMPACT_BETA);
		} else if (isAdaptiveThinking) {
			transformed.context_management = {
				edits: [{ type: "clear_thinking_20251015", keep: "all" }],
			};
			ensureBeta(CONTEXT_MANAGEMENT_BETA);
		}
	}

	if (Array.isArray(transformed.messages) && sessionId) {
		const withCompaction = sharedCompactionStore.injectCompactionBlocks(
			sessionId,
			transformed.messages,
		);
		if (withCompaction !== transformed.messages) {
			transformed.messages = withCompaction;
			ensureBeta(COMPACT_BETA);
		}
	}

	// Match Claude Code 2.1.336 betas when thinking or effort is active.
	if (
		isObject(transformed.thinking) &&
		transformed.thinking.type !== "disabled"
	) {
		ensureBeta(THINKING_TOKEN_COUNT_BETA);
	}
	if (
		isObject(transformed.output_config) &&
		typeof transformed.output_config.effort === "string"
	) {
		ensureBeta(EFFORT_BETA);
	}

	enforceCacheControlBudget(transformed);
	return transformed;
}

const CCH_EXCLUDED_KEYS = new Set([
	'"max_tokens"',
	'"fallbacks"',
	'"fallback_credit_token"',
]);

interface CchEdit {
	start: number;
	end: number;
}

interface CchScanResult {
	edits: CchEdit[];
	billingTextSpan: [number, number] | undefined;
}

// Byte-level hash view matching the claude-code native engine (validated against
// claude-code 2.1.220-2.1.295 wire samples; cc_version fingerprinting is verified
// against 2.1.336 while the cch oracle values remain 2.1.295 captures): every
// "model" key whose value is a string is emptied at any depth;
// max_tokens/fallbacks/fallback_credit_token members are dropped from the view
// with the native comma rules (a trailing run of two or more excluded members
// keeps the preceding comma). Everything else stays byte-identical, so unusual
// escapes or number spellings never change the hash. Also locates the raw
// string span of root `system[0].text` so patching can replace the placeholder
// in-place without full-body JSON.parse/stringify.
function scanCchBody(body: string, requireRootObject = false): CchScanResult {
	const edits: CchEdit[] = [];
	let billingTextSpan: [number, number] | undefined;
	let pos = 0;

	const skipWhitespace = () => {
		while (pos < body.length && " \t\r\n".includes(body[pos])) pos++;
	};
	const consume = (character: string) => {
		if (body[pos] === character) {
			pos++;
			return true;
		}
		return false;
	};
	const parseString = (): [number, number] => {
		const start = pos;
		if (body[pos] !== '"')
			throw new Error("Pi Black cch input expected a JSON string");
		pos++;
		while (pos < body.length) {
			if (body[pos] === "\\") pos += 2;
			else if (body[pos] === '"') {
				pos++;
				return [start, pos];
			} else pos++;
		}
		throw new Error("Pi Black cch input has an unterminated JSON string");
	};
	const parseValue = (
		collect: boolean,
		trackBillingSystemArray = false,
	): void => {
		skipWhitespace();
		if (body[pos] === "{") {
			parseObject(collect, false, false);
			return;
		}
		if (body[pos] === "[") {
			pos++;
			skipWhitespace();
			if (consume("]")) return;
			let elementIndex = 0;
			for (;;) {
				skipWhitespace();
				if (trackBillingSystemArray && elementIndex === 0 && body[pos] === "{")
					parseObject(collect, false, true);
				else parseValue(collect, false);
				elementIndex++;
				skipWhitespace();
				if (consume(",")) continue;
				if (consume("]")) return;
				throw new Error("Pi Black cch input has invalid array syntax");
			}
		}
		if (body[pos] === '"') {
			parseString();
			return;
		}
		const start = pos;
		while (pos < body.length && !",}] \t\r\n".includes(body[pos])) pos++;
		if (pos === start)
			throw new Error("Pi Black cch input has an invalid JSON value");
	};
	function parseObject(
		collect: boolean,
		isRoot: boolean,
		isBillingBlock: boolean,
	): void {
		pos++;
		skipWhitespace();
		if (consume("}")) return;
		const members: Array<{
			start: number;
			end: number;
			commaBefore: number;
			commaAfter: number;
			excluded: boolean;
		}> = [];
		let commaBefore = -1;
		for (;;) {
			skipWhitespace();
			const memberStart = pos;
			const [keyStart, keyEnd] = parseString();
			skipWhitespace();
			if (!consume(":"))
				throw new Error("Pi Black cch input is missing an object colon");
			skipWhitespace();
			const key = body.slice(keyStart, keyEnd);
			const excluded = collect && CCH_EXCLUDED_KEYS.has(key);
			if (collect && key === '"model"' && body[pos] === '"') {
				const [valueStart, valueEnd] = parseString();
				edits.push({ start: valueStart + 1, end: valueEnd - 1 });
			} else if (isBillingBlock && key === '"text"' && body[pos] === '"') {
				const [valueStart, valueEnd] = parseString();
				billingTextSpan = [valueStart, valueEnd];
			} else {
				const isRootSystem = isRoot && key === '"system"';
				if (isRootSystem) billingTextSpan = undefined;
				parseValue(collect && !excluded, isRootSystem);
			}
			const memberEnd = pos;
			skipWhitespace();
			let commaAfter = -1;
			if (consume(",")) commaAfter = pos - 1;
			members.push({
				start: memberStart,
				end: memberEnd,
				commaBefore,
				commaAfter,
				excluded,
			});
			if (commaAfter >= 0) {
				commaBefore = commaAfter;
				continue;
			}
			if (!consume("}"))
				throw new Error("Pi Black cch input is missing an object end");
			break;
		}
		if (collect) {
			let index = 0;
			while (index < members.length) {
				if (!members[index].excluded) {
					index++;
					continue;
				}
				let last = index;
				while (last + 1 < members.length && members[last + 1].excluded) last++;
				if (last + 1 < members.length)
					edits.push({
						start: members[index].start,
						end: members[last].commaAfter + 1,
					});
				else if (index > 0 && last > index)
					edits.push({ start: members[index].start, end: members[last].end });
				else if (index > 0)
					edits.push({
						start: members[index].commaBefore,
						end: members[last].end,
					});
				else edits.push({ start: members[index].start, end: members[last].end });
				index = last + 1;
			}
		}
	}

	skipWhitespace();
	if (body[pos] === "{") parseObject(true, true, false);
	else if (requireRootObject)
		throw new Error("Pi Black cch input root is not a JSON object");
	else parseValue(true, false);
	skipWhitespace();
	if (pos !== body.length)
		throw new Error("Pi Black cch input has trailing JSON data");
	edits.sort((a, b) => a.start - b.start);
	return { edits, billingTextSpan };
}

function hashBodyWithEdits(body: string, edits: CchEdit[]): string {
	const hasher = new XxHash64Hasher(CCH_SEED);
	let cursor = 0;
	for (const edit of edits) {
		if (edit.start > cursor)
			hasher.update(TEXT_ENCODER.encode(body.slice(cursor, edit.start)));
		cursor = edit.end;
	}
	if (cursor < body.length)
		hasher.update(TEXT_ENCODER.encode(body.slice(cursor)));
	return (hasher.digest() & 0xfffffn).toString(16).padStart(5, "0");
}

export function cchHashInput(body: string): string {
	const { edits } = scanCchBody(body);
	let normalized = "";
	let cursor = 0;
	for (const edit of edits) {
		normalized += body.slice(cursor, edit.start);
		cursor = edit.end;
	}
	return normalized + body.slice(cursor);
}

export function patchClaudeCodeCch(serializedBody: string): string {
	let scan: CchScanResult;
	try {
		scan = scanCchBody(serializedBody, true);
	} catch {
		throw new Error(
			"Pi Black expected the Anthropic SDK to serialize a JSON object",
		);
	}

	if (!scan.billingTextSpan) {
		throw new Error(
			"Pi Black OAuth request is missing the billing system block",
		);
	}

	const rawBilling = serializedBody.slice(
		scan.billingTextSpan[0],
		scan.billingTextSpan[1],
	);
	let billingText: string;
	try {
		const parsed = JSON.parse(rawBilling);
		if (typeof parsed !== "string") throw new Error("not a string");
		billingText = parsed;
	} catch {
		throw new Error(
			"Pi Black expected the Anthropic SDK to serialize a JSON object",
		);
	}

	if (!billingText.startsWith("x-anthropic-billing-header: ")) {
		throw new Error("Pi Black OAuth request has an invalid billing block");
	}
	if (!billingText.includes(CCH_PLACEHOLDER)) {
		if (/; cch=[0-9a-f]{5};$/u.test(billingText)) return serializedBody;
		throw new Error("Pi Black OAuth request has an invalid cch billing value");
	}

	const placeholderOffset = rawBilling.indexOf(CCH_PLACEHOLDER);
	if (placeholderOffset >= 0) {
		const cch = hashBodyWithEdits(serializedBody, scan.edits);
		const start = scan.billingTextSpan[0] + placeholderOffset;
		return `${serializedBody.slice(0, start)}cch=${cch}${serializedBody.slice(start + CCH_PLACEHOLDER.length)}`;
	}

	// Fallback when cch=00000 was unicode-escaped inside system[0].text.
	const body = JSON.parse(serializedBody) as JsonObject;
	const canonical = JSON.stringify(body);
	const canonicalScan = scanCchBody(canonical, true);
	const cch = hashBodyWithEdits(canonical, canonicalScan.edits);
	(body.system as Array<JsonObject>)[0].text = billingText.replace(
		CCH_PLACEHOLDER,
		`cch=${cch}`,
	);
	return JSON.stringify(body);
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
	if (raw === "0" || raw === "false" || raw === "off" || raw === "no") return 0;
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
		!response.headers.get("content-type")?.toLowerCase().includes("text/event-stream")
	) {
		return response;
	}
	const reader = response.body.getReader();
	let timer: ReturnType<typeof setTimeout> | undefined;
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
				if (!timedOut) {
					void reader.cancel(error).catch(() => {});
				}
				controller.error(error);
			}
		},
		cancel(reason) {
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
				records.push({
					compactionContent: item.compactionContent,
					assistantTextKey: item.assistantTextKey,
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

/**
 * Captures Anthropic server-side `compaction` content blocks from SSE streams
 * (which `@earendil-works/pi-ai` currently ignores) and replays them onto the
 * matching assistant message on subsequent turns so Anthropic's server drops
 * pre-compaction history instead of re-compacting every turn.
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
	): void {
		if (!sessionId || !compactionContent) return;
		const list = this.recordsBySession.get(sessionId) ?? [];
		if (!list.some((r) => r.compactionContent === compactionContent)) {
			list.push({ compactionContent, assistantTextKey });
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
		let changed = false;
		const next = messages.map((msg) => {
			if (!isObject(msg) || msg.role !== "assistant") return msg;
			const contentArr = Array.isArray(msg.content)
				? msg.content
				: typeof msg.content === "string"
					? [{ type: "text", text: msg.content }]
					: undefined;
			if (!contentArr) return msg;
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
						(r, i) =>
							!usedRecordIndices.has(i) &&
							r.compactionContent === existingContent,
					);
					if (idx >= 0) usedRecordIndices.add(idx);
				}
				return msg;
			}
			const fp = assistantMessageFingerprint(contentArr);
			if (!fp) return msg;
			const matchIdx = records.findIndex(
				(r, idx) =>
					!usedRecordIndices.has(idx) &&
					r.assistantTextKey.length > 0 &&
					r.assistantTextKey === fp,
			);
			if (matchIdx < 0) return msg;
			usedRecordIndices.add(matchIdx);
			const match = records[matchIdx];
			changed = true;
			return {
				...msg,
				content: [
					{ type: "compaction", content: match.compactionContent },
					...contentArr,
				],
			};
		});
		return changed ? next : messages;
	}

	observeSseResponse(sessionId: string | undefined, response: Response): Response {
		if (
			!sessionId ||
			!response.body ||
			!response.headers
				.get("content-type")
				?.toLowerCase()
				.includes("text/event-stream")
		) {
			return response;
		}
		const [clientBranch, observerBranch] = response.body.tee();
		void this.consumeObserverStream(sessionId, observerBranch).catch(() => {});
		return new Response(clientBranch, {
			status: response.status,
			statusText: response.statusText,
			headers: response.headers,
		});
	}

	private async consumeObserverStream(
		sessionId: string,
		stream: ReadableStream<Uint8Array>,
	): Promise<void> {
		const reader = stream.getReader();
		const decoder = new TextDecoder();
		let buffer = "";
		let compactionIndex = -1;
		let compactionText = "";
		let assistantText = "";
		const toolUseIds: string[] = [];

		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				buffer += decoder.decode(value, { stream: true });
				let nl: number;
				while ((nl = buffer.indexOf("\n")) !== -1) {
					const line = buffer.slice(0, nl).trim();
					buffer = buffer.slice(nl + 1);
					if (!line.startsWith("data:")) continue;
					const jsonStr = line.slice(5).trim();
					if (!jsonStr || jsonStr === "[DONE]") continue;
					let evt: unknown;
					try {
						evt = JSON.parse(jsonStr);
					} catch {
						continue;
					}
					if (!isObject(evt)) continue;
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
							typeof evt.delta.text === "string" &&
							assistantText.length < 200
						) {
							assistantText += evt.delta.text;
						}
					}
				}
			}
			if (compactionText.length > 0) {
				const key =
					assistantText.trim().slice(0, 160) ||
					(toolUseIds.length > 0 ? `tool:${toolUseIds.join(",")}` : "");
				this.record(sessionId, compactionText, key);
			}
		} finally {
			reader.releaseLock();
		}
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
	compactionStore?: ServerCompactionStore;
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
		const compactActive =
			(headers.get("anthropic-beta") ?? "").includes(COMPACT_BETA) ||
			resolveContextManagementMode() === "compact";
		const compactionStore = opts.compactionStore ?? sharedCompactionStore;
		const finish = async (response: Response, hadOffloadedImages: boolean) => {
			if (
				hadOffloadedImages &&
				(response.status === 400 || response.status === 404)
			) {
				try {
					const errText = await response.clone().text();
					offloader.evictFileIdsMatching(errText, opts.sessionId);
				} catch {
					// Best-effort eviction; never mask the upstream response.
				}
			}
			opts.onResponse?.(response);
			const guarded = wrapSseResponseWithIdleTimeout(
				response,
				timeoutMs,
				opts.onStreamStall,
			);
			return compactActive && opts.sessionId
				? compactionStore.observeSseResponse(opts.sessionId, guarded)
				: guarded;
		};

		const requestUrl =
			typeof input === "string"
				? input
				: input instanceof URL
					? input.toString()
					: input.url;
		const offloadEnabled =
			opts.filesApiImages ?? resolveFilesApiImagesEnabled();
		const offloader = opts.filesOffloader ?? sharedFilesOffloader;

		const prepareBody = async (
			rawBody: string,
		): Promise<{ body: string; offloadedCount: number }> => {
			let body = rawBody;
			let offloadedCount = 0;
			if (offloadEnabled) {
				const offloaded = await offloader.offloadPayloadImages(
					body,
					requestUrl,
					headers,
					fetchImplementation,
					opts.sessionId,
				);
				body = offloaded.body;
				offloadedCount = offloaded.offloadedCount;
			}
			return { body: patchClaudeCodeCch(body), offloadedCount };
		};

		const decodedBody = decodeRequestBody(init?.body);
		if (decodedBody !== undefined) {
			const prepared = await prepareBody(decodedBody);
			const response = await fetchImplementation(input, {
				...init,
				headers,
				body: prepared.body,
			});
			return await finish(response, prepared.offloadedCount > 0);
		}
		if (input instanceof Request) {
			const body = await input.clone().text();
			const prepared = await prepareBody(body);
			const request = new Request(input, {
				headers,
				body: prepared.body,
			});
			const response = await fetchImplementation(request);
			return await finish(response, prepared.offloadedCount > 0);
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
		if (key.toLowerCase() === target && typeof value === "string" && value.trim())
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
	const last = payload.messages[payload.messages.length - 1];
	if (!isObject(last) || last.role !== "user") return false;
	return extractPromptText(last.content).startsWith(SUMMARY_PROMPT);
}

export function mergeClaudeCodeOptions<T extends StreamOptions>(
	options: T,
	context: Context,
	identity: ClaudeCodeIdentitySource,
	telemetry?: PiBlackTelemetry,
	stabilizer?: PrefixStabilizer,
): T {
	const originalOnPayload = options.onPayload;
	const transport = options.fetch ?? globalThis.fetch;
	const effectiveSessionId =
		options.sessionId ??
		getHeaderCaseInsensitive(options.headers, "x-session-id");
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
