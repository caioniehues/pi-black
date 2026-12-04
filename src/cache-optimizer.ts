import {
	enforceCacheControlBudget,
	MAX_ANTHROPIC_CACHE_BREAKPOINTS,
} from "./telemetry.ts";
import {
	AGENT_SDK_SYSTEM_PROMPT,
	BILLING_HEADER_PREFIX,
	ensurePayloadBeta,
	estimateImageTokens,
	isDisabledFlag,
	isEnabledFlag,
	isObject,
	type JsonObject,
} from "./utils.ts";

export type CacheTtlMode = "auto" | "5m" | "1h";

export const EXTENDED_CACHE_TTL_BETA = "extended-cache-ttl-2025-04-11";
export const DEFAULT_AUTO_TTL_THRESHOLD_TOKENS = 25_000;
export const DEFAULT_HEADLESS_THRIFT_THRESHOLD_TOKENS = 10_000;
export const DEFAULT_EFFORT_GOVERNOR_THRESHOLD = 0.8;
const ANCHOR_QUANTUM = 8;
const MIN_MESSAGES_FOR_ANCHOR = 10;
const STATIC_SYSTEM_SPLIT_RE =
	/\n\n(<(?:project_context|skills|cwd)>\n)/u;
const MIN_STATIC_SPLIT_CHARS = 200;
const TTL_5M_MS = 5 * 60 * 1000;
const TTL_1H_MS = 60 * 60 * 1000;
const CADENCE_PROMOTE_GAP_MS = 3 * 60 * 1000;
const SHORT_CONFIRMATION_RE =
	/^(?:yes|y|ok|okay|sure|yep|go ahead|do it|continue|proceed|looks good|lgtm|ship it|commit|push|run tests?|thanks|thank you)[.!]*$/iu;

export function resolveDynamicEffortEnabled(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return isEnabledFlag(env.PI_BLACK_DYNAMIC_EFFORT);
}

export function resolveCacheTtlMode(
	env: NodeJS.ProcessEnv = process.env,
): CacheTtlMode {
	const explicit = env.PI_BLACK_CACHE_TTL?.trim().toLowerCase();
	if (explicit === "5m" || explicit === "short") return "5m";
	if (explicit === "1h" || explicit === "long") return "1h";
	if (explicit === "auto") return "auto";
	const piRetention = env.PI_CACHE_RETENTION?.trim().toLowerCase();
	if (piRetention === "long") return "1h";
	if (piRetention === "short") return "5m";
	return "5m";
}

export function resolveAutoTtlThreshold(
	env: NodeJS.ProcessEnv = process.env,
): number {
	const raw = env.PI_BLACK_AUTO_TTL_THRESHOLD?.trim();
	if (!raw) return DEFAULT_AUTO_TTL_THRESHOLD_TOKENS;
	const parsed = Number(raw);
	return Number.isFinite(parsed) && parsed >= 0
		? Math.floor(parsed)
		: DEFAULT_AUTO_TTL_THRESHOLD_TOKENS;
}

export function resolveEffortGovernorThreshold(
	env: NodeJS.ProcessEnv = process.env,
): number | undefined {
	const raw = env.PI_BLACK_EFFORT_GOVERNOR_THRESHOLD?.trim();
	if (!raw) return DEFAULT_EFFORT_GOVERNOR_THRESHOLD;
	if (isDisabledFlag(raw)) return undefined;
	const parsed = Number(raw);
	if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 1) {
		return DEFAULT_EFFORT_GOVERNOR_THRESHOLD;
	}
	return parsed;
}

export function resolveToolCanonicalizationEnabled(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return !isDisabledFlag(env.PI_BLACK_CANONICAL_TOOLS);
}

export function resolveSystemSplitEnabled(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return !isDisabledFlag(env.PI_BLACK_SPLIT_SYSTEM);
}

export function resolveAnchorBreakpointEnabled(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return !isDisabledFlag(env.PI_BLACK_ANCHOR_BREAKPOINT);
}

function estimateValueTokens(value: unknown): number {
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

/** Rough char/4 + PNG-IHDR vision token estimate used for auto-TTL threshold decisions. */
export function estimatePayloadTokens(payload: JsonObject): number {
	let total = 0;
	if (Array.isArray(payload.tools)) {
		for (const tool of payload.tools) total += estimateValueTokens(tool);
	}
	if (Array.isArray(payload.system)) {
		for (const block of payload.system) total += estimateValueTokens(block);
	} else if (typeof payload.system === "string") {
		total += estimateValueTokens(payload.system);
	}
	if (Array.isArray(payload.messages)) {
		for (const msg of payload.messages) {
			if (!isObject(msg)) continue;
			if (typeof msg.content === "string") {
				total += estimateValueTokens(msg.content);
			} else if (Array.isArray(msg.content)) {
				for (const block of msg.content) {
					total += estimateValueTokens(block);
				}
			}
		}
	}
	return total;
}

function hasAnyCacheControl(payload: JsonObject): boolean {
	const hasCC = (block: unknown) =>
		isObject(block) && "cache_control" in block && block.cache_control != null;
	if (Array.isArray(payload.tools) && payload.tools.some(hasCC)) return true;
	if (Array.isArray(payload.system) && payload.system.some(hasCC)) return true;
	if (Array.isArray(payload.messages)) {
		for (const msg of payload.messages) {
			if (
				isObject(msg) &&
				Array.isArray(msg.content) &&
				msg.content.some(hasCC)
			) {
				return true;
			}
		}
	}
	return false;
}

/**
 * Recursively sorts plain JSON object keys while preserving all array orders
 * (such as JSON Schema `required`, `enum`, `anyOf`). Guarantees byte-identical
 * tool schemas across MCP/extension reloads.
 */
export function canonicalizeJsonKeys(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map(canonicalizeJsonKeys);
	}
	if (!isObject(value)) return value;
	const sorted: JsonObject = {};
	for (const key of Object.keys(value).sort()) {
		sorted[key] = canonicalizeJsonKeys(value[key]);
	}
	return sorted;
}

/**
 * Sorts non-deferred tools alphabetically by name AND recursively canonicalizes
 * object keys inside each tool schema so extension/MCP reload order never
 * silently invalidates the tools prefix cache. Keeps `defer_loading: true`
 * placeholders at the end and preserves any tool `cache_control` breakpoint on
 * the last non-deferred tool.
 */
export function canonicalizeTools(payload: JsonObject): boolean {
	if (!Array.isArray(payload.tools) || payload.tools.length === 0) return false;
	const tools = payload.tools.filter(isObject);
	if (tools.length !== payload.tools.length) return false;

	let preservedCacheControl: unknown;
	const active: JsonObject[] = [];
	const deferred: JsonObject[] = [];

	for (const tool of tools) {
		if (tool.cache_control != null) {
			preservedCacheControl = tool.cache_control;
		}
		const clone: JsonObject = { ...tool };
		delete clone.cache_control;
		if (clone.input_schema !== undefined) {
			clone.input_schema = canonicalizeJsonKeys(clone.input_schema);
		}
		if (clone.defer_loading === true) {
			deferred.push(clone);
		} else {
			active.push(clone);
		}
	}

	const byName = (a: JsonObject, b: JsonObject) =>
		String(a.name ?? "").localeCompare(String(b.name ?? ""));
	active.sort(byName);
	deferred.sort(byName);

	if (preservedCacheControl !== undefined && active.length > 0) {
		active[active.length - 1] = {
			...active[active.length - 1],
			cache_control: preservedCacheControl,
		};
	}

	payload.tools = [...active, ...deferred];
	return true;
}

/**
 * Splits Pi's combined system prompt block at the boundary between static
 * harness instructions (preamble/tools/rules/docs/addendum) and dynamic project
 * context (`<project_context>`, `<skills>`, `<cwd>`). Preserves byte-identical
 * text across the two blocks so editing AGENTS.md or switching worktrees still
 * hits cache on tools + static system prompt. Idempotent.
 */
export function splitStaticDynamicSystem(
	payload: JsonObject,
	options?: { cacheStaticBlock?: boolean },
): boolean {
	if (!Array.isArray(payload.system)) return false;
	const cacheStaticBlock = options?.cacheStaticBlock ?? true;
	let didSplit = false;
	const nextSystem: unknown[] = [];

	for (const block of payload.system) {
		if (
			!didSplit &&
			isObject(block) &&
			block.type === "text" &&
			typeof block.text === "string" &&
			!block.text.startsWith(BILLING_HEADER_PREFIX) &&
			block.text !== AGENT_SDK_SYSTEM_PROMPT
		) {
			const match = STATIC_SYSTEM_SPLIT_RE.exec(block.text);
			if (match && match.index >= MIN_STATIC_SPLIT_CHARS) {
				const staticPart = block.text.slice(0, match.index);
				const dynamicPart = block.text.slice(match.index + 2);
				if (staticPart.length > 0 && dynamicPart.length > 0) {
					const cc = block.cache_control;
					nextSystem.push({
						type: "text",
						text: staticPart,
						...(cacheStaticBlock && cc != null ? { cache_control: cc } : {}),
					});
					nextSystem.push({
						type: "text",
						text: dynamicPart,
						...(cc != null ? { cache_control: cc } : {}),
					});
					didSplit = true;
					continue;
				}
			}
		}
		nextSystem.push(block);
	}

	if (didSplit) payload.system = nextSystem;
	return didSplit;
}

function attachCacheControlToMessage(
	message: JsonObject,
	cacheControl: JsonObject,
): boolean {
	if (Array.isArray(message.content) && message.content.length > 0) {
		for (let i = message.content.length - 1; i >= 0; i--) {
			const block = message.content[i];
			if (
				isObject(block) &&
				(block.type === "text" ||
					block.type === "image" ||
					block.type === "tool_result" ||
					block.type === "tool_use" ||
					block.type === "tool_addition" ||
					block.type === "tool_removal")
			) {
				if (block.cache_control != null) return false;
				const nextContent = [...message.content];
				nextContent[i] = { ...block, cache_control: { ...cacheControl } };
				message.content = nextContent;
				return true;
			}
		}
		return false;
	}
	if (typeof message.content === "string" && message.content.trim().length > 0) {
		message.content = [
			{
				type: "text",
				text: message.content,
				cache_control: { ...cacheControl },
			},
		];
		return true;
	}
	return false;
}

/**
 * Adds a stable quantized anchor breakpoint inside `messages` (moving only
 * every 8 messages) in addition to Pi's moving tail breakpoint, so retries,
 * edits, branches, or >20-block tool bursts still hit the conversation cache.
 */
export function applyQuantizedMessageAnchor(
	payload: JsonObject,
	cacheControl: JsonObject,
): boolean {
	if (
		!Array.isArray(payload.messages) ||
		payload.messages.length < MIN_MESSAGES_FOR_ANCHOR
	) {
		return false;
	}
	const anchorIndex =
		Math.floor((payload.messages.length - 2) / ANCHOR_QUANTUM) * ANCHOR_QUANTUM -
		1;
	if (anchorIndex < 0 || anchorIndex >= payload.messages.length - 2) {
		return false;
	}
	const candidate = payload.messages[anchorIndex];
	if (!isObject(candidate)) return false;
	// Avoid placing an anchor on an empty mid-convo effort marker system message.
	if (
		candidate.role === "system" &&
		Array.isArray(candidate.content) &&
		candidate.content.length === 0
	) {
		const fallback = payload.messages[anchorIndex - 1];
		if (!isObject(fallback)) return false;
		const clonedFallback = { ...fallback };
		if (!attachCacheControlToMessage(clonedFallback, cacheControl)) return false;
		payload.messages[anchorIndex - 1] = clonedFallback;
		return true;
	}
	const cloned = { ...candidate };
	if (!attachCacheControlToMessage(cloned, cacheControl)) return false;
	payload.messages[anchorIndex] = cloned;
	return true;
}

function makeCacheControl(ttl: "5m" | "1h"): JsonObject {
	return ttl === "1h"
		? { type: "ephemeral", ttl: "1h" }
		: { type: "ephemeral" };
}

function isLongTtl(cc: unknown): boolean {
	return isObject(cc) && cc.ttl === "1h";
}

function listBreakpointsInOrder(payload: JsonObject): JsonObject[] {
	const containers: JsonObject[] = [];
	const collect = (block: unknown) => {
		if (isObject(block) && block.cache_control != null) containers.push(block);
	};
	if (Array.isArray(payload.tools)) {
		for (const tool of payload.tools) collect(tool);
	}
	if (Array.isArray(payload.system)) {
		for (const block of payload.system) collect(block);
	}
	if (Array.isArray(payload.messages)) {
		for (const msg of payload.messages) {
			if (isObject(msg) && Array.isArray(msg.content)) {
				for (const block of msg.content) collect(block);
			}
		}
	}
	return containers;
}

/**
 * Anthropic requires longer-TTL breakpoints to precede shorter-TTL breakpoints
 * (tools -> system -> messages). If a 1h marker ever appears after a 5m marker,
 * downgrade the later marker to 5m so Anthropic never rejects the request.
 */
export function enforceMonotonicCacheTtl(payload: JsonObject): number {
	const containers = listBreakpointsInOrder(payload);
	let sawShort = false;
	let fixed = 0;
	for (const container of containers) {
		if (isLongTtl(container.cache_control)) {
			if (sawShort) {
				container.cache_control = makeCacheControl("5m");
				fixed++;
			}
		} else {
			sawShort = true;
		}
	}
	return fixed;
}

/**
 * Steps down trailing mid-conversation effort from high/xhigh/max to medium
 * when 5-hour subscription utilization crosses the threshold. Only mutates
 * Pi's trailing `{ role: "system", content: [], output_config: { effort } }`
 * marker so the cached prefix is NEVER invalidated.
 */
export function applyQuotaEffortGovernor(
	payload: JsonObject,
	fiveHourUtilization: number | undefined,
	threshold: number | undefined,
): boolean {
	if (
		fiveHourUtilization === undefined ||
		threshold === undefined ||
		fiveHourUtilization < threshold ||
		!Array.isArray(payload.messages) ||
		payload.messages.length === 0
	) {
		return false;
	}
	const lastIndex = payload.messages.length - 1;
	const last = payload.messages[lastIndex];
	if (
		!isObject(last) ||
		last.role !== "system" ||
		!Array.isArray(last.content) ||
		last.content.length !== 0 ||
		!isObject(last.output_config)
	) {
		return false;
	}
	const effort = last.output_config.effort;
	if (effort !== "high" && effort !== "xhigh" && effort !== "max") {
		return false;
	}
	payload.messages[lastIndex] = {
		...last,
		output_config: { ...last.output_config, effort: "medium" },
	};
	return true;
}

function isShortConfirmation(text: string): boolean {
	const trimmed = text.trim();
	return (
		trimmed.length > 0 &&
		trimmed.length <= 40 &&
		!trimmed.includes("?") &&
		!trimmed.includes("```") &&
		SHORT_CONFIRMATION_RE.test(trimmed)
	);
}

/**
 * Steps down Pi's trailing mid-conversation effort marker to `medium` on
 * clearly mechanical turns (small clean tool-result continuations or short
 * confirmations). Never touches top-level `payload.output_config`, preserving
 * the prompt cache.
 */
export function applyDynamicTurnEffort(payload: JsonObject): boolean {
	if (!Array.isArray(payload.messages) || payload.messages.length < 2) {
		return false;
	}
	const lastIndex = payload.messages.length - 1;
	const last = payload.messages[lastIndex];
	if (
		!isObject(last) ||
		last.role !== "system" ||
		!Array.isArray(last.content) ||
		last.content.length !== 0 ||
		!isObject(last.output_config)
	) {
		return false;
	}
	const effort = last.output_config.effort;
	if (effort !== "high" && effort !== "xhigh" && effort !== "max") {
		return false;
	}

	const prev = payload.messages[lastIndex - 1];
	if (!isObject(prev) || prev.role !== "user") return false;

	let isMechanical = false;
	if (typeof prev.content === "string") {
		isMechanical = isShortConfirmation(prev.content);
	} else if (Array.isArray(prev.content) && prev.content.length > 0) {
		const allCleanToolResults = prev.content.every(
			(b) => isObject(b) && b.type === "tool_result" && b.is_error !== true,
		);
		if (allCleanToolResults) {
			let totalChars = 0;
			for (const b of prev.content) {
				if (!isObject(b)) continue;
				if (typeof b.content === "string") {
					totalChars += b.content.length;
				} else if (Array.isArray(b.content)) {
					for (const sub of b.content) {
						if (isObject(sub) && typeof sub.text === "string") {
							totalChars += sub.text.length;
						}
					}
				}
			}
			isMechanical = totalChars < 4_000;
		} else if (
			prev.content.every(
				(b) => isObject(b) && b.type === "text" && typeof b.text === "string",
			)
		) {
			const joined = prev.content
				.map((b) => (isObject(b) && typeof b.text === "string" ? b.text : ""))
				.join("\n");
			isMechanical = isShortConfirmation(joined);
		}
	}

	if (!isMechanical) return false;
	payload.messages[lastIndex] = {
		...last,
		output_config: { ...last.output_config, effort: "medium" },
	};
	return true;
}

export interface WarmPingSnapshot {
	prefixTtl: "5m" | "1h";
	messageTtl: "5m" | "1h";
	trailingEffort?: string;
}

export interface OptimizePayloadOptions {
	ttlMode?: CacheTtlMode;
	autoTtlThresholdTokens?: number;
	observedCachedTokens?: number;
	fiveHourUtilization?: number;
	effortGovernorThreshold?: number | undefined;
	canonicalizeTools?: boolean;
	splitSystem?: boolean;
	anchorBreakpoint?: boolean;
	warmPingPin?: WarmPingSnapshot;
	/** Ratchet messages TTL to 1h in auto mode after an observed ttl-expired miss. */
	ratchetMessageTtl?: boolean;
	/** Sticky 1h message TTL once auto mode promoted this session to 1h. */
	stickyMessage1h?: boolean;
	/** Max recent inter-turn gap in ms for cadence-aware auto TTL. */
	maxRecentGapMs?: number;
	/** Keep tiny headless/subagent runs (<10k tokens) on 5m prefix TTL in auto mode. */
	headlessThrift?: boolean;
	/** Step down trailing mid-convo effort on mechanical/confirmation turns. */
	dynamicEffort?: boolean;
	env?: NodeJS.ProcessEnv;
}

export interface OptimizePayloadResult {
	payload: JsonObject;
	effectiveMessageTtlMs: number;
	autoPromoted1h: boolean;
	usedLongTtl: boolean;
	effortDowngraded: boolean;
	breakpointsTrimmed: number;
	warmPingSnapshot: WarmPingSnapshot;
}

function readTrailingEffort(payload: JsonObject): string | undefined {
	if (!Array.isArray(payload.messages) || payload.messages.length === 0) {
		return undefined;
	}
	const last = payload.messages[payload.messages.length - 1];
	if (
		isObject(last) &&
		last.role === "system" &&
		Array.isArray(last.content) &&
		last.content.length === 0 &&
		isObject(last.output_config) &&
		typeof last.output_config.effort === "string"
	) {
		return last.output_config.effort;
	}
	return undefined;
}

function pinTrailingEffort(payload: JsonObject, effort: string): void {
	if (!Array.isArray(payload.messages) || payload.messages.length === 0) return;
	const lastIndex = payload.messages.length - 1;
	const last = payload.messages[lastIndex];
	if (
		isObject(last) &&
		last.role === "system" &&
		Array.isArray(last.content) &&
		last.content.length === 0 &&
		isObject(last.output_config)
	) {
		payload.messages[lastIndex] = {
			...last,
			output_config: { ...last.output_config, effort },
		};
	}
}

export function optimizeAnthropicPayload(
	input: JsonObject,
	opts: OptimizePayloadOptions = {},
): OptimizePayloadResult {
	const env = opts.env ?? process.env;
	const payload: JsonObject = { ...input };
	if (Array.isArray(payload.system)) payload.system = [...payload.system];
	if (Array.isArray(payload.tools)) payload.tools = [...payload.tools];
	if (Array.isArray(payload.messages)) payload.messages = [...payload.messages];

	const shouldCanonicalizeTools =
		opts.canonicalizeTools ?? resolveToolCanonicalizationEnabled(env);
	if (shouldCanonicalizeTools) {
		canonicalizeTools(payload);
	}

	const isWarmPing = payload.max_tokens === 1 && opts.warmPingPin !== undefined;
	let effortDowngraded = false;
	if (isWarmPing && opts.warmPingPin?.trailingEffort) {
		pinTrailingEffort(payload, opts.warmPingPin.trailingEffort);
	} else {
		const effortThreshold =
			"effortGovernorThreshold" in opts
				? opts.effortGovernorThreshold
				: resolveEffortGovernorThreshold(env);
		effortDowngraded = applyQuotaEffortGovernor(
			payload,
			opts.fiveHourUtilization,
			effortThreshold,
		);
		if (
			!effortDowngraded &&
			(opts.dynamicEffort ?? resolveDynamicEffortEnabled(env))
		) {
			effortDowngraded = applyDynamicTurnEffort(payload);
		}
	}

	// Respect explicit cacheRetention: "none" (no cache_control anywhere).
	if (!hasAnyCacheControl(payload)) {
		return {
			payload,
			effectiveMessageTtlMs: TTL_5M_MS,
			autoPromoted1h: false,
			usedLongTtl: false,
			effortDowngraded,
			breakpointsTrimmed: 0,
			warmPingSnapshot: {
				prefixTtl: "5m",
				messageTtl: "5m",
				trailingEffort: readTrailingEffort(payload),
			},
		};
	}

	const shouldAnchor =
		opts.anchorBreakpoint ?? resolveAnchorBreakpointEnabled(env);
	const willPlaceAnchor =
		shouldAnchor &&
		Array.isArray(payload.messages) &&
		payload.messages.length >= MIN_MESSAGES_FOR_ANCHOR;

	const shouldSplitSystem =
		opts.splitSystem ?? resolveSystemSplitEnabled(env);
	if (shouldSplitSystem) {
		// Reserve a breakpoint slot for the quantized conversation anchor once
		// messages are long enough so enforceCacheControlBudget(4) doesn't strip it.
		splitStaticDynamicSystem(payload, { cacheStaticBlock: !willPlaceAnchor });
	}

	const ttlMode = opts.ttlMode ?? resolveCacheTtlMode(env);
	const autoThreshold =
		opts.autoTtlThresholdTokens ?? resolveAutoTtlThreshold(env);
	const estimatedTokens =
		!isWarmPing && ttlMode === "auto"
			? Math.max(opts.observedCachedTokens ?? 0, estimatePayloadTokens(payload))
			: (opts.observedCachedTokens ?? 0);

	const isSmallHeadless =
		!isWarmPing &&
		ttlMode === "auto" &&
		opts.headlessThrift === true &&
		!opts.ratchetMessageTtl &&
		estimatedTokens < DEFAULT_HEADLESS_THRIFT_THRESHOLD_TOKENS;

	const prefixTtl: "5m" | "1h" = isWarmPing
		? (opts.warmPingPin?.prefixTtl ?? "1h")
		: ttlMode === "5m" || isSmallHeadless
			? "5m"
			: "1h";
	const cadenceAllows1h =
		opts.maxRecentGapMs === undefined ||
		opts.maxRecentGapMs >= CADENCE_PROMOTE_GAP_MS;
	const messageTtl: "5m" | "1h" = isWarmPing
		? (opts.warmPingPin?.messageTtl ?? "5m")
		: ttlMode === "1h"
			? "1h"
			: ttlMode === "5m" || isSmallHeadless
				? "5m"
				: opts.ratchetMessageTtl ||
						opts.stickyMessage1h ||
						(estimatedTokens >= autoThreshold && cadenceAllows1h)
					? "1h"
					: "5m";

	const prefixCC = makeCacheControl(prefixTtl);
	const messageCC = makeCacheControl(messageTtl);

	// Apply prefix TTL to existing tools & system breakpoints.
	if (Array.isArray(payload.tools)) {
		payload.tools = payload.tools.map((tool) =>
			isObject(tool) && tool.cache_control != null
				? { ...tool, cache_control: { ...prefixCC } }
				: tool,
		);
	}
	if (Array.isArray(payload.system)) {
		payload.system = payload.system.map((block) =>
			isObject(block) && block.cache_control != null
				? { ...block, cache_control: { ...prefixCC } }
				: block,
		);
	}
	if (Array.isArray(payload.messages)) {
		payload.messages = payload.messages.map((msg) => {
			if (!isObject(msg) || !Array.isArray(msg.content)) return msg;
			let touched = false;
			const nextContent = msg.content.map((block) => {
				if (isObject(block) && block.cache_control != null) {
					touched = true;
					return { ...block, cache_control: { ...messageCC } };
				}
				return block;
			});
			return touched ? { ...msg, content: nextContent } : msg;
		});
	}

	// Place quantized conversation anchor when conversation is long enough.
	if (shouldAnchor) {
		applyQuantizedMessageAnchor(payload, messageCC);
	}

	// Match Claude Code 2.1.336 by placing cache_control on system[1] (Agent SDK)
	// whenever we still have a free slot in Anthropic's 4-breakpoint budget.
	if (
		Array.isArray(payload.system) &&
		payload.system.length >= 2 &&
		listBreakpointsInOrder(payload).length < MAX_ANTHROPIC_CACHE_BREAKPOINTS
	) {
		const second = payload.system[1];
		if (
			isObject(second) &&
			second.type === "text" &&
			second.text === AGENT_SDK_SYSTEM_PROMPT &&
			second.cache_control == null
		) {
			payload.system[1] = { ...second, cache_control: { ...prefixCC } };
		}
	}

	const breakpointsTrimmed = enforceCacheControlBudget(
		payload,
		MAX_ANTHROPIC_CACHE_BREAKPOINTS,
	);
	enforceMonotonicCacheTtl(payload);

	const usedLongTtl = listBreakpointsInOrder(payload).some((container) =>
		isLongTtl(container.cache_control),
	);
	if (usedLongTtl) {
		ensurePayloadBeta(payload, EXTENDED_CACHE_TTL_BETA);
	}

	return {
		payload,
		effectiveMessageTtlMs: messageTtl === "1h" ? TTL_1H_MS : TTL_5M_MS,
		autoPromoted1h: !isWarmPing && ttlMode === "auto" && messageTtl === "1h",
		usedLongTtl,
		effortDowngraded,
		breakpointsTrimmed,
		warmPingSnapshot: {
			prefixTtl,
			messageTtl,
			trailingEffort: readTrailingEffort(payload),
		},
	};
}
