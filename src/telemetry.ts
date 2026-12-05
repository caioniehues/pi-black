import { createHash } from "node:crypto";
import type { WarmPingSnapshot } from "./cache-optimizer.ts";
import {
	estimateValueTokens,
	isBillingHeaderBlock,
	isObject,
	type JsonObject,
	stripCacheControl,
} from "./utils.ts";

export const MAX_ANTHROPIC_CACHE_BREAKPOINTS = 4;
export const HAIKU_LONG_CONTEXT_WARNING_TOKENS = 85_000;
export const WARMTH_ENTRY_TYPE = "pi-black:warmth";
const CACHE_MISS_FORENSICS_MIN_TOKENS = 4_000;

export interface SessionWarmthState {
	version: 1;
	lastResponseAt: number;
	lastCacheTtlMs: number;
	warmPingSnapshot?: WarmPingSnapshot;
	messageTtlRatcheted?: boolean;
}

export function readWarmthState(
	branch: readonly unknown[],
): SessionWarmthState | undefined {
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (
			!isObject(entry) ||
			entry.type !== "custom" ||
			entry.customType !== WARMTH_ENTRY_TYPE ||
			!isObject(entry.data)
		) {
			continue;
		}
		const d = entry.data;
		if (
			d.version === 1 &&
			typeof d.lastResponseAt === "number" &&
			Number.isFinite(d.lastResponseAt) &&
			typeof d.lastCacheTtlMs === "number" &&
			Number.isFinite(d.lastCacheTtlMs) &&
			d.lastCacheTtlMs > 0
		) {
			const snap = isObject(d.warmPingSnapshot)
				? (d.warmPingSnapshot as unknown as WarmPingSnapshot)
				: undefined;
			return {
				version: 1,
				lastResponseAt: d.lastResponseAt,
				lastCacheTtlMs: d.lastCacheTtlMs,
				...(snap ? { warmPingSnapshot: snap } : {}),
				...(d.messageTtlRatcheted === true
					? { messageTtlRatcheted: true }
					: {}),
			};
		}
	}
	return undefined;
}

interface BreakpointSlot {
	container: JsonObject;
	priority: number;
	order: number;
}

/**
 * Anthropic rejects requests with more than 4 `cache_control` breakpoints.
 * When a payload exceeds the limit (for example when another extension adds a
 * marker on top of Pi's system/tool/message markers), drop the lowest-priority
 * (oldest message) markers while keeping system, tools, and the newest message
 * breakpoints intact. Returns the number of dropped markers.
 */
export function enforceCacheControlBudget(
	payload: JsonObject,
	maxBreakpoints = MAX_ANTHROPIC_CACHE_BREAKPOINTS,
): number {
	const slots: BreakpointSlot[] = [];
	let order = 0;

	const collectBlock = (block: unknown, priority: number) => {
		if (
			isObject(block) &&
			"cache_control" in block &&
			block.cache_control != null
		) {
			slots.push({ container: block, priority, order: order++ });
		}
	};

	if (Array.isArray(payload.tools)) {
		for (const tool of payload.tools) collectBlock(tool, 30);
	}
	if (Array.isArray(payload.system)) {
		for (const block of payload.system) collectBlock(block, 20);
	}
	if (Array.isArray(payload.messages)) {
		for (let i = 0; i < payload.messages.length; i++) {
			const message = payload.messages[i];
			if (!isObject(message)) continue;
			if (Array.isArray(message.content)) {
				for (const block of message.content) {
					// Newer messages have higher priority than older messages.
					collectBlock(block, 10 + i / Math.max(1, payload.messages.length));
				}
			}
		}
	}

	if (slots.length <= maxBreakpoints) return 0;

	// Sort ascending by priority (lowest priority / oldest first), then by order.
	const toDrop = [...slots]
		.sort((a, b) => a.priority - b.priority || a.order - b.order)
		.slice(0, slots.length - maxBreakpoints);

	for (const slot of toDrop) {
		delete slot.container.cache_control;
	}
	return toDrop.length;
}

export interface PrefixDriftReport {
	driftedFields: string[];
	turn: number;
}

interface PrefixSnapshot {
	model: string;
	system: string;
	tools: string;
	toolChoice: string;
	thinking: string;
	outputConfig: string;
	messageHashes: string[];
	turn: number;
}

function sha256Short(value: unknown): string {
	return createHash("sha256")
		.update(JSON.stringify(value) ?? "undefined")
		.digest("hex")
		.slice(0, 16);
}

function stableSystemPrefix(system: unknown): unknown {
	if (!Array.isArray(system)) return system;
	// Exclude system[0] when it is the per-request billing header (cc_version/cch).
	const rest = isBillingHeaderBlock(system[0]) ? system.slice(1) : system;
	return stripCacheControl(rest);
}

/**
 * Tracks prompt prefix stability across consecutive turns in a session and
 * pinpoints the exact field that broke the prefix cache when drift occurs.
 */
export class PrefixDriftTracker {
	private readonly sessions = new Map<string, PrefixSnapshot>();

	observe(
		sessionId: string,
		payload: JsonObject,
	): PrefixDriftReport | undefined {
		const rawMessages = Array.isArray(payload.messages) ? payload.messages : [];
		const next: PrefixSnapshot = {
			model: sha256Short(payload.model),
			system: sha256Short(stableSystemPrefix(payload.system)),
			tools: sha256Short(stripCacheControl(payload.tools)),
			toolChoice: sha256Short(payload.tool_choice),
			thinking: sha256Short(payload.thinking),
			outputConfig: sha256Short(payload.output_config),
			messageHashes: rawMessages.map((m) =>
				sha256Short(stripCacheControl(m)),
			),
			turn: (this.sessions.get(sessionId)?.turn ?? 0) + 1,
		};

		const prev = this.sessions.get(sessionId);
		this.sessions.set(sessionId, next);
		if (!prev) return undefined;

		const driftedFields: string[] = [];
		if (prev.model !== next.model) driftedFields.push("model");
		if (prev.system !== next.system) driftedFields.push("system");
		if (prev.tools !== next.tools) driftedFields.push("tools");
		if (prev.toolChoice !== next.toolChoice) driftedFields.push("tool_choice");
		if (prev.thinking !== next.thinking) driftedFields.push("thinking");
		if (prev.outputConfig !== next.outputConfig)
			driftedFields.push("output_config");

		// A normal continuation keeps all prior messages intact and appends new ones.
		// Compaction (fewer messages than before) is expected, not silent drift.
		if (next.messageHashes.length >= prev.messageHashes.length) {
			for (let i = 0; i < prev.messageHashes.length; i++) {
				if (prev.messageHashes[i] !== next.messageHashes[i]) {
					driftedFields.push(`messages[${i}]`);
					break;
				}
			}
		}

		return driftedFields.length > 0
			? { driftedFields, turn: next.turn }
			: undefined;
	}

	clear(sessionId: string): void {
		this.sessions.delete(sessionId);
	}
}

export interface RateLimitSnapshot {
	status?: string;
	fiveHourUtilization?: number;
	fiveHourReset?: number;
	sevenDayUtilization?: number;
	sevenDayReset?: number;
	requestsRemaining?: number;
	retryAfterSeconds?: number;
	updatedAt: number;
}

function parseOptionalNumber(value: string | null): number | undefined {
	if (!value) return undefined;
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Extracts only non-sensitive rate-limit and quota telemetry headers from an
 * Anthropic HTTP response. Never inspects or retains auth/token/cookie headers.
 */
export function parseAnthropicRateLimitHeaders(
	headers: Headers,
	now = Date.now(),
): RateLimitSnapshot | undefined {
	const status = headers.get("anthropic-ratelimit-unified-status") ?? undefined;
	const fiveHourUtilization = parseOptionalNumber(
		headers.get("anthropic-ratelimit-unified-5h-utilization"),
	);
	const fiveHourReset = parseOptionalNumber(
		headers.get("anthropic-ratelimit-unified-5h-reset"),
	);
	const sevenDayUtilization = parseOptionalNumber(
		headers.get("anthropic-ratelimit-unified-7d-utilization"),
	);
	const sevenDayReset = parseOptionalNumber(
		headers.get("anthropic-ratelimit-unified-7d-reset"),
	);
	const requestsRemaining = parseOptionalNumber(
		headers.get("anthropic-ratelimit-requests-remaining"),
	);
	const retryAfterSeconds = parseOptionalNumber(headers.get("retry-after"));

	if (
		status === undefined &&
		fiveHourUtilization === undefined &&
		fiveHourReset === undefined &&
		sevenDayUtilization === undefined &&
		sevenDayReset === undefined &&
		requestsRemaining === undefined &&
		retryAfterSeconds === undefined
	) {
		return undefined;
	}

	return {
		...(status !== undefined ? { status } : {}),
		...(fiveHourUtilization !== undefined ? { fiveHourUtilization } : {}),
		...(fiveHourReset !== undefined ? { fiveHourReset } : {}),
		...(sevenDayUtilization !== undefined ? { sevenDayUtilization } : {}),
		...(sevenDayReset !== undefined ? { sevenDayReset } : {}),
		...(requestsRemaining !== undefined ? { requestsRemaining } : {}),
		...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
		updatedAt: now,
	};
}

export interface PayloadAudit {
	totalEstimatedTokens: number;
	toolsTokens: number;
	toolCount: number;
	systemTokens: number;
	toolResultTokens: number;
	thinkingTokens: number;
	conversationTokens: number;
	cacheBreakpoints: number;
	longTtlBreakpoints: number;
	topTools: Array<{ name: string; tokens: number }>;
}

export function auditAnthropicPayload(payload: JsonObject): PayloadAudit {
	let toolsTokens = 0;
	let toolCount = 0;
	let systemTokens = 0;
	let toolResultTokens = 0;
	let thinkingTokens = 0;
	let conversationTokens = 0;
	let cacheBreakpoints = 0;
	let longTtlBreakpoints = 0;
	const toolSizes: Array<{ name: string; tokens: number }> = [];

	const countCC = (block: unknown) => {
		if (!isObject(block) || block.cache_control == null) return;
		cacheBreakpoints++;
		if (isObject(block.cache_control) && block.cache_control.ttl === "1h") {
			longTtlBreakpoints++;
		}
	};

	if (Array.isArray(payload.tools)) {
		toolCount = payload.tools.length;
		for (const tool of payload.tools) {
			countCC(tool);
			const tokens = estimateValueTokens(tool);
			toolsTokens += tokens;
			if (isObject(tool) && typeof tool.name === "string") {
				toolSizes.push({ name: tool.name, tokens });
			}
		}
	}

	if (Array.isArray(payload.system)) {
		for (const block of payload.system) {
			countCC(block);
			systemTokens += estimateValueTokens(block);
		}
	} else if (typeof payload.system === "string") {
		systemTokens += estimateValueTokens(payload.system);
	}

	if (Array.isArray(payload.messages)) {
		for (const msg of payload.messages) {
			if (!isObject(msg)) continue;
			if (typeof msg.content === "string") {
				conversationTokens += estimateValueTokens(msg.content);
				continue;
			}
			if (!Array.isArray(msg.content)) continue;
			for (const block of msg.content) {
				countCC(block);
				const tokens = estimateValueTokens(block);
				if (isObject(block) && block.type === "tool_result") {
					toolResultTokens += tokens;
				} else if (
					isObject(block) &&
					(block.type === "thinking" || block.type === "redacted_thinking")
				) {
					thinkingTokens += tokens;
				} else {
					conversationTokens += tokens;
				}
			}
		}
	}

	toolSizes.sort((a, b) => b.tokens - a.tokens);
	const totalEstimatedTokens =
		toolsTokens +
		systemTokens +
		toolResultTokens +
		thinkingTokens +
		conversationTokens;

	return {
		totalEstimatedTokens,
		toolsTokens,
		toolCount,
		systemTokens,
		toolResultTokens,
		thinkingTokens,
		conversationTokens,
		cacheBreakpoints,
		longTtlBreakpoints,
		topTools: toolSizes.slice(0, 5),
	};
}

export type CacheMissReason =
	| "ttl-expired"
	| "prefix-drift"
	| "mcp-tools-changed"
	| "compaction"
	| "microcompact"
	| "server-evicted";

export type IntentionalMutationKind = "microcompact" | "thinking-strip";

export interface CacheMissForensics {
	reason: CacheMissReason;
	cacheWriteTokens: number;
	detail?: string;
}

export interface TelemetrySummary {
	requests: number;
	rateLimitedResponses: number;
	breakpointsTrimmed: number;
	thinkingBlocksStripped: number;
	systemMutationsQuarantined: number;
	duplicateReadsCollapsed: number;
	duplicateReadsTokensSaved: number;
	duplicateImagesCollapsed: number;
	duplicateImagesTokensSaved: number;
	coldImagesEvicted: number;
	coldImagesBytesSaved: number;
	cacheWarmsSuppressed: number;
	streamStallsAborted: number;
	microcompactCleared: number;
	microcompactTokensSaved: number;
	oversizedOutputsSpilled: number;
	oversizedOutputsTokensSaved: number;
	toolHygieneCharsSaved: number;
	effortDowngrades: number;
	messageTtlRatchets: number;
	driftEvents: number;
	lastDrift?: PrefixDriftReport;
	rateLimits?: RateLimitSnapshot;
	lastResponseAt?: number;
	lastCacheTtlMs: number;
	lastPayloadAudit?: PayloadAudit;
	missForensics: Record<CacheMissReason, number>;
	lastMissForensics?: CacheMissForensics;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	cacheWrite5mTokens: number;
	cacheWrite1hTokens: number;
	inputTokens: number;
	lastTurnPromptTokens: number;
	effectiveQuotaMultiplier: number;
}

function formatDurationShort(ms: number): string {
	const totalSeconds = Math.max(0, Math.floor(ms / 1000));
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	if (minutes >= 60) {
		const hours = Math.floor(minutes / 60);
		return `${hours}h${minutes % 60}m`;
	}
	if (minutes > 0) return `${minutes}m${String(seconds).padStart(2, "0")}s`;
	return `${seconds}s`;
}

export class PiBlackTelemetry {
	private requests = 0;
	private rateLimitedResponses = 0;
	private breakpointsTrimmed = 0;
	private thinkingBlocksStripped = 0;
	private systemMutationsQuarantined = 0;
	private duplicateReadsCollapsed = 0;
	private duplicateReadsTokensSaved = 0;
	private duplicateImagesCollapsed = 0;
	private duplicateImagesTokensSaved = 0;
	private coldImagesEvicted = 0;
	private coldImagesBytesSaved = 0;
	private cacheWarmsSuppressed = 0;
	private streamStallsAborted = 0;
	private microcompactCleared = 0;
	private microcompactTokensSaved = 0;
	private oversizedOutputsSpilled = 0;
	private oversizedOutputsTokensSaved = 0;
	private toolHygieneCharsSaved = 0;
	private effortDowngrades = 0;
	private messageTtlRatchets = 0;
	private pendingSavedTokensForLedger = 0;
	private readonly ratchetedSessions = new Set<string>();
	private readonly headlessSessions = new Set<string>();
	private driftEvents = 0;
	private lastDrift: PrefixDriftReport | undefined;
	private pendingDriftAlert: PrefixDriftReport | undefined;
	private turnHadDrift = false;
	private pendingMcpToolsChange = false;
	private pendingCompaction = false;
	private pendingIntentionalMutation: IntentionalMutationKind | undefined;
	private prefixBindingMismatches = 0;
	private thinkingBlocksDropped = 0;
	private pendingPrefixMismatch:
		| { count: number; earliestMessageIndex?: number }
		| undefined;
	private previousResponseAt: number | undefined;
	private rateLimits: RateLimitSnapshot | undefined;
	private lastResponseAt: number | undefined;
	private lastCacheTtlMs = 5 * 60 * 1000;
	private lastPayloadRef: JsonObject | undefined;
	private lastPayloadAudit: PayloadAudit | undefined;
	private readonly missForensics: Record<CacheMissReason, number> = {
		"ttl-expired": 0,
		"prefix-drift": 0,
		"mcp-tools-changed": 0,
		compaction: 0,
		microcompact: 0,
		"server-evicted": 0,
	};
	private lastMissForensics: CacheMissForensics | undefined;
	private cacheReadTokens = 0;
	private cacheWriteTokens = 0;
	private cacheWrite5mTokens = 0;
	private cacheWrite1hTokens = 0;
	private inputTokens = 0;
	private lastTurnPromptTokens = 0;
	private usageTurns = 0;
	private readonly haikuWarnedSessions = new Set<string>();
	private readonly warmPingPins = new Map<string, WarmPingSnapshot>();
	private readonly sticky1hSessions = new Set<string>();
	private readonly sessionTiming = new Map<
		string,
		{
			lastResponseAt?: number;
			previousResponseAt?: number;
			lastCacheTtlMs: number;
			lastTurnPromptTokens: number;
			recentGapsMs: number[];
			turnHadDrift: boolean;
			lastDrift?: PrefixDriftReport;
			pendingDriftAlert?: PrefixDriftReport;
			pendingCompaction: boolean;
			pendingIntentionalMutation?: IntentionalMutationKind;
			pendingPrefixMismatch?: { count: number; earliestMessageIndex?: number };
		}
	>();
	private readonly driftTracker = new PrefixDriftTracker();

	private getOrCreateSessionTiming(sessionId: string) {
		let state = this.sessionTiming.get(sessionId);
		if (!state) {
			state = {
				lastCacheTtlMs: 5 * 60 * 1000,
				lastTurnPromptTokens: 0,
				recentGapsMs: [],
				turnHadDrift: false,
				pendingCompaction: false,
			};
			this.sessionTiming.set(sessionId, state);
		}
		return state;
	}

	getSessionMaxRecentGapMs(sessionId: string | undefined): number | undefined {
		if (!sessionId) return undefined;
		const gaps = this.sessionTiming.get(sessionId)?.recentGapsMs;
		if (!gaps || gaps.length === 0) return undefined;
		return Math.max(...gaps);
	}

	isMessageTtlSticky1h(sessionId: string | undefined): boolean {
		return sessionId ? this.sticky1hSessions.has(sessionId) : false;
	}

	clearSticky1h(sessionId?: string): void {
		if (sessionId) this.sticky1hSessions.delete(sessionId);
		else this.sticky1hSessions.clear();
	}

	getSessionWarmth(sessionId: string | undefined): {
		lastResponseAt?: number;
		lastCacheTtlMs: number;
	} {
		if (sessionId) {
			const state = this.sessionTiming.get(sessionId);
			if (state) {
				return {
					...(state.lastResponseAt !== undefined
						? { lastResponseAt: state.lastResponseAt }
						: {}),
					lastCacheTtlMs: state.lastCacheTtlMs,
				};
			}
			// Only fall back to legacy global warmth when no session-scoped timings exist.
			if (this.sessionTiming.size > 0) {
				return { lastCacheTtlMs: 5 * 60 * 1000 };
			}
		}
		return {
			...(this.lastResponseAt !== undefined
				? { lastResponseAt: this.lastResponseAt }
				: {}),
			lastCacheTtlMs: this.lastCacheTtlMs,
		};
	}

	recordPayload(
		sessionId: string | undefined,
		payload: JsonObject,
		meta?: {
			effectiveMessageTtlMs?: number;
			autoPromoted1h?: boolean;
			effortDowngraded?: boolean;
			breakpointsTrimmed?: number;
			systemQuarantined?: boolean;
			warmPingSnapshot?: WarmPingSnapshot;
			isWarmPing?: boolean;
		},
	): number {
		const trimmed =
			meta?.breakpointsTrimmed !== undefined
				? meta.breakpointsTrimmed
				: enforceCacheControlBudget(payload);
		this.breakpointsTrimmed += trimmed;
		if (meta?.effectiveMessageTtlMs !== undefined) {
			this.lastCacheTtlMs = meta.effectiveMessageTtlMs;
			if (sessionId) {
				this.getOrCreateSessionTiming(sessionId).lastCacheTtlMs =
					meta.effectiveMessageTtlMs;
			}
		}
		if (sessionId && meta?.autoPromoted1h && !meta.isWarmPing) {
			this.sticky1hSessions.add(sessionId);
		}
		if (meta?.effortDowngraded) {
			this.effortDowngrades++;
		}
		if (meta?.systemQuarantined) {
			this.systemMutationsQuarantined++;
		}
		if (sessionId && meta?.warmPingSnapshot && !meta.isWarmPing) {
			this.warmPingPins.set(sessionId, meta.warmPingSnapshot);
		}
		this.lastPayloadRef = payload;
		this.lastPayloadAudit = undefined;
		this.turnHadDrift = false;
		const timing = sessionId
			? this.getOrCreateSessionTiming(sessionId)
			: undefined;
		if (timing) timing.turnHadDrift = false;
		if (sessionId && !meta?.isWarmPing) {
			const drift = this.driftTracker.observe(sessionId, payload);
			const intentional = timing?.pendingIntentionalMutation;
			const isOnlyMessageMutation =
				drift !== undefined &&
				drift.driftedFields.every((f) => f.startsWith("messages["));
			if (drift && !(intentional && isOnlyMessageMutation)) {
				this.driftEvents++;
				this.lastDrift = drift;
				this.pendingDriftAlert = drift;
				this.turnHadDrift = true;
				if (timing) {
					timing.lastDrift = drift;
					timing.pendingDriftAlert = drift;
					timing.turnHadDrift = true;
				}
			}
		}
		return trimmed;
	}

	getWarmPingPin(sessionId: string | undefined): WarmPingSnapshot | undefined {
		return sessionId ? this.warmPingPins.get(sessionId) : undefined;
	}

	restoreWarmth(
		sessionId: string,
		state: SessionWarmthState | undefined,
	): void {
		if (!state) return;
		const timing = this.getOrCreateSessionTiming(sessionId);
		if (
			timing.lastResponseAt === undefined ||
			state.lastResponseAt > timing.lastResponseAt
		) {
			timing.lastResponseAt = state.lastResponseAt;
			timing.lastCacheTtlMs = state.lastCacheTtlMs;
		}
		if (
			this.lastResponseAt === undefined ||
			state.lastResponseAt > this.lastResponseAt
		) {
			this.lastResponseAt = state.lastResponseAt;
			this.lastCacheTtlMs = state.lastCacheTtlMs;
		}
		if (state.warmPingSnapshot && !this.warmPingPins.has(sessionId)) {
			this.warmPingPins.set(sessionId, state.warmPingSnapshot);
		}
		if (state.messageTtlRatcheted) {
			this.ratchetedSessions.add(sessionId);
		}
	}

	buildWarmthState(sessionId: string): SessionWarmthState | undefined {
		const { lastResponseAt, lastCacheTtlMs } = this.getSessionWarmth(sessionId);
		if (lastResponseAt === undefined) return undefined;
		const pin = this.warmPingPins.get(sessionId);
		const ratcheted = this.ratchetedSessions.has(sessionId);
		return {
			version: 1,
			lastResponseAt,
			lastCacheTtlMs,
			...(pin ? { warmPingSnapshot: pin } : {}),
			...(ratcheted ? { messageTtlRatcheted: true } : {}),
		};
	}

	setSessionHeadless(sessionId: string, headless: boolean): void {
		if (headless) this.headlessSessions.add(sessionId);
		else this.headlessSessions.delete(sessionId);
	}

	isSessionHeadless(sessionId: string | undefined): boolean {
		return sessionId ? this.headlessSessions.has(sessionId) : false;
	}

	isMessageTtlRatcheted(sessionId: string | undefined): boolean {
		return sessionId ? this.ratchetedSessions.has(sessionId) : false;
	}

	ratchetMessageTtl(sessionId: string): boolean {
		if (this.ratchetedSessions.has(sessionId)) return false;
		this.ratchetedSessions.add(sessionId);
		this.messageTtlRatchets++;
		return true;
	}

	consumePendingDriftAlert(sessionId?: string): PrefixDriftReport | undefined {
		if (sessionId) {
			const timing = this.sessionTiming.get(sessionId);
			if (timing) {
				const alert = timing.pendingDriftAlert;
				timing.pendingDriftAlert = undefined;
				if (alert && this.pendingDriftAlert === alert) {
					this.pendingDriftAlert = undefined;
				}
				return alert;
			}
			if (this.sessionTiming.size > 0) return undefined;
		}
		const alert = this.pendingDriftAlert;
		this.pendingDriftAlert = undefined;
		return alert;
	}

	recordResponse(
		status: number,
		headers: Headers,
		now = Date.now(),
		sessionId?: string,
	): void {
		this.requests++;
		if (status >= 200 && status < 300) {
			this.previousResponseAt = this.lastResponseAt;
			this.lastResponseAt = now;
			if (sessionId) {
				const timing = this.getOrCreateSessionTiming(sessionId);
				if (timing.lastResponseAt !== undefined) {
					const gap = Math.max(0, now - timing.lastResponseAt);
					timing.recentGapsMs.push(gap);
					if (timing.recentGapsMs.length > 5) timing.recentGapsMs.shift();
				}
				timing.previousResponseAt = timing.lastResponseAt;
				timing.lastResponseAt = now;
			}
		}
		if (status === 429) this.rateLimitedResponses++;
		const parsed = parseAnthropicRateLimitHeaders(headers, now);
		if (parsed) this.rateLimits = parsed;
	}

	recordUsage(
		usage: {
			input?: number;
			cacheRead?: number;
			cacheWrite?: number;
			cacheWrite1h?: number;
		},
		now = Date.now(),
		sessionId?: string,
	): CacheMissForensics | undefined {
		this.usageTurns++;
		const input = usage.input ?? 0;
		const cacheRead = usage.cacheRead ?? 0;
		const cacheWrite = usage.cacheWrite ?? 0;
		const cacheWrite1h = Math.min(
			cacheWrite,
			Math.max(0, usage.cacheWrite1h ?? 0),
		);
		const cacheWrite5m = Math.max(0, cacheWrite - cacheWrite1h);

		this.inputTokens += input;
		this.cacheReadTokens += cacheRead;
		this.cacheWriteTokens += cacheWrite;
		this.cacheWrite1hTokens += cacheWrite1h;
		this.cacheWrite5mTokens += cacheWrite5m;
		const timing = sessionId
			? this.getOrCreateSessionTiming(sessionId)
			: undefined;
		const prevPrompt = timing
			? timing.lastTurnPromptTokens
			: this.lastTurnPromptTokens;
		const nextPrompt = input + cacheRead + cacheWrite;
		this.lastTurnPromptTokens = nextPrompt;
		if (timing) timing.lastTurnPromptTokens = nextPrompt;

		let classified: CacheMissForensics | undefined;
		// Classify unexpected large cache writes on turns after the first.
		if (
			this.usageTurns > 1 &&
			cacheWrite >= CACHE_MISS_FORENSICS_MIN_TOKENS &&
			prevPrompt > 0 &&
			cacheRead < prevPrompt * 0.75
		) {
			const prevRespAt =
				timing?.previousResponseAt !== undefined
					? timing.previousResponseAt
					: this.sessionTiming.size <= 1
						? this.previousResponseAt
						: undefined;
			const sessionTtlMs = timing ? timing.lastCacheTtlMs : this.lastCacheTtlMs;
			const elapsed = prevRespAt !== undefined ? now - prevRespAt : 0;
			const sessionCompaction = timing
				? timing.pendingCompaction
				: this.pendingCompaction;
			const sessionIntentional = timing
				? timing.pendingIntentionalMutation
				: this.pendingIntentionalMutation;
			const sessionDrift = timing ? timing.turnHadDrift : this.turnHadDrift;
			const sessionLastDrift = timing ? timing.lastDrift : this.lastDrift;
			if (sessionCompaction) {
				classified = { reason: "compaction", cacheWriteTokens: cacheWrite };
			} else if (this.pendingMcpToolsChange) {
				classified = {
					reason: "mcp-tools-changed",
					cacheWriteTokens: cacheWrite,
				};
			} else if (prevRespAt !== undefined && elapsed > sessionTtlMs) {
				classified = {
					reason: "ttl-expired",
					cacheWriteTokens: cacheWrite,
					detail: `idle ${formatDurationShort(elapsed)}`,
				};
			} else if (sessionIntentional === "microcompact") {
				classified = { reason: "microcompact", cacheWriteTokens: cacheWrite };
			} else if (sessionDrift && sessionLastDrift) {
				classified = {
					reason: "prefix-drift",
					cacheWriteTokens: cacheWrite,
					detail: sessionLastDrift.driftedFields.join(", "),
				};
			} else {
				classified = {
					reason: "server-evicted",
					cacheWriteTokens: cacheWrite,
				};
			}
			this.missForensics[classified.reason]++;
			this.lastMissForensics = classified;
			// Self-tuning auto TTL: after even one ttl-expired miss on 5m TTL,
			// ratchet this session's message TTL to 1h automatically.
			if (
				classified.reason === "ttl-expired" &&
				sessionTtlMs <= 5 * 60 * 1000 &&
				sessionId
			) {
				this.ratchetMessageTtl(sessionId);
			}
		}
		if (timing) {
			timing.pendingCompaction = false;
			timing.pendingIntentionalMutation = undefined;
		} else {
			this.pendingCompaction = false;
			this.pendingIntentionalMutation = undefined;
		}
		this.pendingMcpToolsChange = false;
		return classified;
	}

	checkHaikuPricingCliff(
		sessionId: string,
		modelId: string | undefined,
		promptTokens: number,
	): string | undefined {
		if (!modelId || !/haiku/iu.test(modelId)) return undefined;
		if (promptTokens < HAIKU_LONG_CONTEXT_WARNING_TOKENS) return undefined;
		if (this.haikuWarnedSessions.has(sessionId)) return undefined;
		this.haikuWarnedSessions.add(sessionId);
		return `Pi Black: ${modelId} is at ~${promptTokens.toLocaleString()} prompt tokens (approaching the 100k 5x pricing cliff). Consider /pi-black microcompact or /compact.`;
	}

	recordThinkingStripped(count: number): void {
		if (count > 0) this.thinkingBlocksStripped += count;
	}

	recordPrefixBindingMismatch(
		sessionId: string | undefined,
		droppedCount: number,
		earliestMessageIndex?: number,
	): void {
		if (droppedCount <= 0) return;
		this.prefixBindingMismatches++;
		this.thinkingBlocksDropped += droppedCount;
		const rec = {
			count: droppedCount,
			...(earliestMessageIndex !== undefined ? { earliestMessageIndex } : {}),
		};
		if (sessionId) {
			this.getOrCreateSessionTiming(sessionId).pendingPrefixMismatch = rec;
		} else {
			this.pendingPrefixMismatch = rec;
		}
	}

	consumePendingPrefixMismatch(
		sessionId?: string,
	): { count: number; earliestMessageIndex?: number } | undefined {
		if (sessionId) {
			const timing = this.sessionTiming.get(sessionId);
			if (timing) {
				const rec = timing.pendingPrefixMismatch;
				timing.pendingPrefixMismatch = undefined;
				return rec;
			}
			if (this.sessionTiming.size > 0) return undefined;
		}
		const rec = this.pendingPrefixMismatch;
		this.pendingPrefixMismatch = undefined;
		return rec;
	}

	recordMicrocompact(clearedCount: number, estimatedTokensSaved: number): void {
		if (clearedCount > 0) this.microcompactCleared += clearedCount;
		if (estimatedTokensSaved > 0) {
			this.microcompactTokensSaved += estimatedTokensSaved;
			this.pendingSavedTokensForLedger += estimatedTokensSaved;
		}
	}

	recordOversizedOutputSpilled(estimatedTokensSaved: number): void {
		this.oversizedOutputsSpilled++;
		if (estimatedTokensSaved > 0) {
			this.oversizedOutputsTokensSaved += estimatedTokensSaved;
			this.pendingSavedTokensForLedger += estimatedTokensSaved;
		}
	}

	recordColdImagesEvicted(
		count: number,
		bytesSaved: number,
		estimatedTokensSaved?: number,
	): void {
		if (count > 0) {
			this.coldImagesEvicted += count;
			this.pendingSavedTokensForLedger +=
				estimatedTokensSaved !== undefined
					? Math.max(0, estimatedTokensSaved)
					: count * 1_600;
		}
		if (bytesSaved > 0) this.coldImagesBytesSaved += bytesSaved;
	}

	recordDuplicateReadCollapsed(estimatedTokensSaved: number): void {
		this.duplicateReadsCollapsed++;
		if (estimatedTokensSaved > 0) {
			this.duplicateReadsTokensSaved += estimatedTokensSaved;
			this.pendingSavedTokensForLedger += estimatedTokensSaved;
		}
	}

	recordDuplicateImageCollapsed(estimatedTokensSaved: number): void {
		this.duplicateImagesCollapsed++;
		if (estimatedTokensSaved > 0) {
			this.duplicateImagesTokensSaved += estimatedTokensSaved;
			this.pendingSavedTokensForLedger += estimatedTokensSaved;
		}
	}

	recordToolHygieneSaved(charsSaved: number): void {
		if (charsSaved > 0) {
			this.toolHygieneCharsSaved += charsSaved;
			this.pendingSavedTokensForLedger += Math.ceil(charsSaved / 4);
		}
	}

	consumePendingSavedTokensForLedger(): number {
		const saved = this.pendingSavedTokensForLedger;
		this.pendingSavedTokensForLedger = 0;
		return saved;
	}

	recordCacheWarmSuppressed(): void {
		this.cacheWarmsSuppressed++;
	}

	recordStreamStallAborted(): void {
		this.streamStallsAborted++;
	}

	recordMcpToolsChanged(): void {
		this.pendingMcpToolsChange = true;
	}

	recordCompaction(sessionId?: string): void {
		if (sessionId) {
			this.getOrCreateSessionTiming(sessionId).pendingCompaction = true;
		} else {
			this.pendingCompaction = true;
		}
	}

	recordIntentionalMutation(
		sessionId: string | undefined,
		kind: IntentionalMutationKind,
	): void {
		if (sessionId) {
			const timing = this.getOrCreateSessionTiming(sessionId);
			// Keep "microcompact" if already set on this turn (more specific than thinking-strip).
			if (timing.pendingIntentionalMutation !== "microcompact") {
				timing.pendingIntentionalMutation = kind;
			}
		} else if (this.pendingIntentionalMutation !== "microcompact") {
			this.pendingIntentionalMutation = kind;
		}
	}

	observedCachedTokens(sessionId?: string): number {
		if (sessionId) {
			return this.sessionTiming.get(sessionId)?.lastTurnPromptTokens ?? 0;
		}
		return this.lastTurnPromptTokens;
	}

	effectiveQuotaMultiplier(): number {
		const rawPrompt =
			this.inputTokens + this.cacheReadTokens + this.cacheWriteTokens;
		if (rawPrompt <= 0) return 1;
		const effectiveUnits =
			this.inputTokens * 1.0 +
			this.cacheReadTokens * 0.1 +
			this.cacheWrite5mTokens * 1.25 +
			this.cacheWrite1hTokens * 2.0;
		if (effectiveUnits <= 0) return 1;
		return rawPrompt / effectiveUnits;
	}

	private computeLastPayloadAudit(): PayloadAudit | undefined {
		if (!this.lastPayloadAudit && this.lastPayloadRef) {
			this.lastPayloadAudit = auditAnthropicPayload(this.lastPayloadRef);
			this.lastPayloadRef = undefined;
		}
		return this.lastPayloadAudit;
	}

	getRateLimits(): RateLimitSnapshot | undefined {
		return this.rateLimits;
	}

	resetBranchState(
		sessionId: string,
		restoredWarmth?: SessionWarmthState,
	): void {
		this.driftTracker.clear(sessionId);
		const timing = this.sessionTiming.get(sessionId);
		if (timing) {
			timing.turnHadDrift = false;
			timing.lastDrift = undefined;
			timing.pendingDriftAlert = undefined;
			timing.pendingCompaction = false;
			if (restoredWarmth) {
				timing.lastResponseAt = restoredWarmth.lastResponseAt;
				timing.lastCacheTtlMs = restoredWarmth.lastCacheTtlMs;
			} else {
				timing.lastResponseAt = undefined;
				timing.previousResponseAt = undefined;
			}
		} else if (restoredWarmth) {
			this.restoreWarmth(sessionId, restoredWarmth);
		}
		if (restoredWarmth?.warmPingSnapshot) {
			this.warmPingPins.set(sessionId, restoredWarmth.warmPingSnapshot);
		} else {
			this.warmPingPins.delete(sessionId);
		}
		if (restoredWarmth?.messageTtlRatcheted) {
			this.ratchetedSessions.add(sessionId);
		} else {
			this.ratchetedSessions.delete(sessionId);
		}
		this.sticky1hSessions.delete(sessionId);
	}

	clearSession(sessionId: string): void {
		this.driftTracker.clear(sessionId);
		this.warmPingPins.delete(sessionId);
		this.sessionTiming.delete(sessionId);
		this.sticky1hSessions.delete(sessionId);
		this.haikuWarnedSessions.delete(sessionId);
		this.ratchetedSessions.delete(sessionId);
		this.headlessSessions.delete(sessionId);
		this.lastPayloadRef = undefined;
	}

	snapshot(): TelemetrySummary {
		const lastPayloadAudit = this.computeLastPayloadAudit();
		return {
			requests: this.requests,
			rateLimitedResponses: this.rateLimitedResponses,
			breakpointsTrimmed: this.breakpointsTrimmed,
			thinkingBlocksStripped: this.thinkingBlocksStripped,
			systemMutationsQuarantined: this.systemMutationsQuarantined,
			duplicateReadsCollapsed: this.duplicateReadsCollapsed,
			duplicateReadsTokensSaved: this.duplicateReadsTokensSaved,
			duplicateImagesCollapsed: this.duplicateImagesCollapsed,
			duplicateImagesTokensSaved: this.duplicateImagesTokensSaved,
			coldImagesEvicted: this.coldImagesEvicted,
			coldImagesBytesSaved: this.coldImagesBytesSaved,
			cacheWarmsSuppressed: this.cacheWarmsSuppressed,
			streamStallsAborted: this.streamStallsAborted,
			microcompactCleared: this.microcompactCleared,
			microcompactTokensSaved: this.microcompactTokensSaved,
			oversizedOutputsSpilled: this.oversizedOutputsSpilled,
			oversizedOutputsTokensSaved: this.oversizedOutputsTokensSaved,
			toolHygieneCharsSaved: this.toolHygieneCharsSaved,
			effortDowngrades: this.effortDowngrades,
			messageTtlRatchets: this.messageTtlRatchets,
			driftEvents: this.driftEvents,
			...(this.lastDrift ? { lastDrift: this.lastDrift } : {}),
			...(this.rateLimits ? { rateLimits: this.rateLimits } : {}),
			...(this.lastResponseAt !== undefined
				? { lastResponseAt: this.lastResponseAt }
				: {}),
			lastCacheTtlMs: this.lastCacheTtlMs,
			...(lastPayloadAudit ? { lastPayloadAudit } : {}),
			missForensics: { ...this.missForensics },
			...(this.lastMissForensics
				? { lastMissForensics: this.lastMissForensics }
				: {}),
			cacheReadTokens: this.cacheReadTokens,
			cacheWriteTokens: this.cacheWriteTokens,
			cacheWrite5mTokens: this.cacheWrite5mTokens,
			cacheWrite1hTokens: this.cacheWrite1hTokens,
			inputTokens: this.inputTokens,
			lastTurnPromptTokens: this.lastTurnPromptTokens,
			effectiveQuotaMultiplier: this.effectiveQuotaMultiplier(),
		};
	}

	formatFooterStatus(
		ttlMode: "auto" | "5m" | "1h",
		now = Date.now(),
		sessionId?: string,
	): string | undefined {
		const warmthState = this.getSessionWarmth(sessionId);
		const parts: string[] = [];
		if (this.rateLimits?.fiveHourUtilization !== undefined) {
			parts.push(
				`5h:${Math.round(this.rateLimits.fiveHourUtilization * 100)}%`,
			);
		}
		const totalPrompt =
			this.inputTokens + this.cacheReadTokens + this.cacheWriteTokens;
		if (totalPrompt > 0) {
			const hitPct = Math.round((this.cacheReadTokens / totalPrompt) * 100);
			if (warmthState.lastResponseAt !== undefined) {
				const remaining =
					warmthState.lastCacheTtlMs - (now - warmthState.lastResponseAt);
				const warmth =
					remaining > 0 ? formatDurationShort(remaining) : "cold";
				parts.push(`cache:${hitPct}% (${warmth})`);
			} else {
				parts.push(`cache:${hitPct}%`);
			}
		} else if (ttlMode !== "5m") {
			parts.push(`cache:${ttlMode}`);
		}
		return parts.length > 0 ? parts.join(" · ") : undefined;
	}

	formatStatus(info: {
		version: string;
		entrypoint: string;
		identityMode: "env" | "file" | "none";
		prefixCacheEnabled: boolean;
		contextManagementMode?: string;
		contextManagementEnabled?: boolean;
		thinkingBindingEnabled?: boolean;
		microcompactEnabled?: boolean;
		toolHygieneEnabled?: boolean;
		cacheTtl?: "auto" | "5m" | "1h";
	}): string {
		const snap = this.snapshot();
		const totalPrompt =
			snap.inputTokens + snap.cacheReadTokens + snap.cacheWriteTokens;
		const hitRate =
			totalPrompt > 0
				? `${((snap.cacheReadTokens / totalPrompt) * 100).toFixed(1)}%`
				: "n/a";
		const mileage =
			totalPrompt > 0
				? ` · ${snap.effectiveQuotaMultiplier.toFixed(1)}x mileage`
				: "";
		const cmLabel =
			info.contextManagementMode ??
			(info.contextManagementEnabled ? "cc" : "off");
		const lines = [
			`Pi Black: cc_version=${info.version} · entrypoint=${info.entrypoint} · identity=${info.identityMode}`,
			`Requests: ${snap.requests} (429s: ${snap.rateLimitedResponses}, stalls: ${snap.streamStallsAborted}) · cache hit: ${hitRate}${mileage} (${snap.cacheReadTokens.toLocaleString()} read / ${totalPrompt.toLocaleString()} prompt)${info.cacheTtl ? ` · ttl=${info.cacheTtl}` : ""}`,
			`Prefix guard: ${snap.driftEvents} drift event(s)${snap.lastDrift ? ` (last turn ${snap.lastDrift.turn}: ${snap.lastDrift.driftedFields.join(", ")})` : ""} · ${snap.systemMutationsQuarantined} sys updates quarantined · ${snap.breakpointsTrimmed} extra cache_control trimmed · ${snap.thinkingBlocksStripped} stale thinking stripped`,
			`Savings: microcompact=${snap.microcompactCleared} (~${snap.microcompactTokensSaved.toLocaleString()} tok) · dedup_reads=${snap.duplicateReadsCollapsed} (~${snap.duplicateReadsTokensSaved.toLocaleString()} tok) · dedup_images=${snap.duplicateImagesCollapsed} (~${snap.duplicateImagesTokensSaved.toLocaleString()} tok) · spill=${snap.oversizedOutputsSpilled} (~${snap.oversizedOutputsTokensSaved.toLocaleString()} tok) · cold_images=${snap.coldImagesEvicted} · hygiene=~${Math.ceil(snap.toolHygieneCharsSaved / 4).toLocaleString()} tok · warms_suppressed=${snap.cacheWarmsSuppressed} · effort_gov=${snap.effortDowngrades}`,
			`Features: prefixCacheCompaction=${info.prefixCacheEnabled ? "on" : "off"} · contextManagement=${cmLabel} · thinkingBinding=${(info.thinkingBindingEnabled ?? true) ? "on" : "off"} · microcompact=${(info.microcompactEnabled ?? true) ? "on" : "off"} · toolHygiene=${(info.toolHygieneEnabled ?? true) ? "on" : "off"}`,
		];
		const forensicsParts = (
			Object.entries(snap.missForensics) as Array<[CacheMissReason, number]>
		)
			.filter(([, count]) => count > 0)
			.map(([reason, count]) => `${reason}=${count}`);
		if (forensicsParts.length > 0) {
			lines.push(`Miss forensics: ${forensicsParts.join(" · ")}`);
		}
		if (snap.rateLimits) {
			const parts: string[] = [];
			if (snap.rateLimits.status) parts.push(`status=${snap.rateLimits.status}`);
			if (snap.rateLimits.fiveHourUtilization !== undefined) {
				parts.push(
					`5h=${Math.round(snap.rateLimits.fiveHourUtilization * 100)}%`,
				);
			}
			if (snap.rateLimits.sevenDayUtilization !== undefined) {
				parts.push(
					`7d=${Math.round(snap.rateLimits.sevenDayUtilization * 100)}%`,
				);
			}
			if (snap.rateLimits.requestsRemaining !== undefined) {
				parts.push(`req_rem=${snap.rateLimits.requestsRemaining}`);
			}
			if (parts.length > 0) lines.push(`Rate limits: ${parts.join(" · ")}`);
		}
		return lines.join("\n");
	}

	formatAudit(): string {
		const snap = this.snapshot();
		const audit = snap.lastPayloadAudit;
		if (!audit) {
			return "Pi Black audit: no Anthropic OAuth requests observed in this session yet.";
		}
		const pct = (n: number) =>
			audit.totalEstimatedTokens > 0
				? `${Math.round((n / audit.totalEstimatedTokens) * 100)}%`
				: "0%";
		const lines = [
			`Pi Black Token Audit (~${audit.totalEstimatedTokens.toLocaleString()} est. tokens · ${audit.cacheBreakpoints}/4 cache breakpoints, ${audit.longTtlBreakpoints} × 1h · ${snap.effectiveQuotaMultiplier.toFixed(1)}x quota mileage):`,
			`  tools (${audit.toolCount}): ~${audit.toolsTokens.toLocaleString()} tok (${pct(audit.toolsTokens)})`,
			`  system: ~${audit.systemTokens.toLocaleString()} tok (${pct(audit.systemTokens)})`,
			`  tool_results: ~${audit.toolResultTokens.toLocaleString()} tok (${pct(audit.toolResultTokens)})`,
			`  thinking: ~${audit.thinkingTokens.toLocaleString()} tok (${pct(audit.thinkingTokens)})`,
			`  messages: ~${audit.conversationTokens.toLocaleString()} tok (${pct(audit.conversationTokens)})`,
		];
		if (audit.topTools.length > 0) {
			lines.push(
				`  heaviest tools: ${audit.topTools.map((t) => `${t.name} (~${t.tokens.toLocaleString()})`).join(", ")}`,
			);
		}
		lines.push(
			`  session savings: ~${snap.microcompactTokensSaved.toLocaleString()} tok microcompacted (${snap.microcompactCleared}), ~${snap.duplicateReadsTokensSaved.toLocaleString()} tok dup-reads (${snap.duplicateReadsCollapsed}), ~${snap.duplicateImagesTokensSaved.toLocaleString()} tok dup-images (${snap.duplicateImagesCollapsed}), ${snap.coldImagesEvicted} old images (${Math.round(snap.coldImagesBytesSaved / 1024)} KB), ~${Math.ceil(snap.toolHygieneCharsSaved / 4).toLocaleString()} tok terminal noise`,
		);
		if (snap.lastMissForensics) {
			const detail = snap.lastMissForensics.detail
				? ` (${snap.lastMissForensics.detail})`
				: "";
			lines.push(
				`  last major cache miss: ${snap.lastMissForensics.reason}${detail} (+${snap.lastMissForensics.cacheWriteTokens.toLocaleString()} write tok)`,
			);
		}
		return lines.join("\n");
	}
}
