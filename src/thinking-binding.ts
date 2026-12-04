import { createHash } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { canonicalizeTools } from "./cache-optimizer.ts";
import {
	AGENT_SDK_SYSTEM_PROMPT,
	LEGACY_PI_OAUTH_SYSTEM_PROMPT,
	resolveScrubHarnessIdentityEnabled,
	scrubStockHarnessIdentity,
} from "./claude-code-protocol.ts";
import type { PrefixStabilizer } from "./prefix-stabilizer.ts";
import type { PiBlackTelemetry } from "./telemetry.ts";
import {
	BILLING_HEADER_PREFIX,
	isDisabledFlag,
	isNonOAuthAnthropicContext,
	isObject as isRecord,
	stripCacheControl,
} from "./utils.ts";

export const BINDING_ENTRY_TYPE = "pi-black:thinking-binding";

export interface BindingState {
	version: 1;
	fingerprint: string;
	staleThrough?: number;
}

interface AnthropicBlock {
	type: string;
	[key: string]: unknown;
}

interface AnthropicMessage {
	role: string;
	content: string | AnthropicBlock[];
	[key: string]: unknown;
}

export interface AnthropicPayload {
	system?: unknown;
	tools?: unknown;
	messages: AnthropicMessage[];
	[key: string]: unknown;
}

interface SessionEntryLike {
	type: string;
	customType?: string;
	data?: unknown;
}

interface AgentMessageLike {
	role?: string;
	timestamp?: number;
	content?: unknown;
	diagnostics?: Array<{
		type?: string;
		details?: { transformations?: unknown };
	}>;
	[key: string]: unknown;
}

export function resolveThinkingBindingEnabled(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return !isDisabledFlag(env.PI_BLACK_THINKING_BINDING);
}

function isAnthropicMessage(value: unknown): value is AnthropicMessage {
	if (!isRecord(value) || typeof value.role !== "string") return false;
	if (typeof value.content === "string") return true;
	return (
		Array.isArray(value.content) &&
		value.content.every(
			(block) => isRecord(block) && typeof block.type === "string",
		)
	);
}

export function parseAnthropicPayload(
	payload: unknown,
): AnthropicPayload | undefined {
	if (!isRecord(payload) || !Array.isArray(payload.messages)) return undefined;
	if (!payload.messages.every(isAnthropicMessage)) return undefined;
	return payload as unknown as AnthropicPayload;
}

function isBindingState(value: unknown): value is BindingState {
	return (
		isRecord(value) &&
		value.version === 1 &&
		typeof value.fingerprint === "string" &&
		(value.staleThrough === undefined ||
			typeof value.staleThrough === "number")
	);
}

export function readBindingState(
	branch: readonly SessionEntryLike[],
): BindingState | undefined {
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (entry?.type !== "custom" || entry.customType !== BINDING_ENTRY_TYPE)
			continue;
		return isBindingState(entry.data) ? entry.data : undefined;
	}
	return undefined;
}

function normalizeSystemForFingerprint(
	system: unknown,
	env: NodeJS.ProcessEnv = process.env,
): unknown {
	if (!Array.isArray(system) || system.length === 0) return system;
	const scrub = resolveScrubHarnessIdentityEnabled(env);
	const out: unknown[] = [];
	for (let i = 0; i < system.length; i++) {
		const block = system[i];
		if (!isRecord(block) || typeof block.text !== "string") {
			out.push(block);
			continue;
		}
		if (i === 0 && block.text.startsWith(BILLING_HEADER_PREFIX)) {
			// Mask the per-request body checksum so normal message growth does not look
			// like a system-prompt prefix change, while still detecting cc_version /
			// entrypoint changes.
			const maskedText = block.text.replace(
				/; cch=[0-9a-f]{5};.*$/u,
				"; cch=00000;",
			);
			out.push({ ...block, text: maskedText });
			continue;
		}
		if (
			block.text === LEGACY_PI_OAUTH_SYSTEM_PROMPT ||
			block.text === AGENT_SDK_SYSTEM_PROMPT
		) {
			continue;
		}
		const text = scrub ? scrubStockHarnessIdentity(block.text) : block.text;
		out.push(text === block.text ? block : { ...block, text });
	}
	return out;
}

function normalizeToolsForFingerprint(tools: unknown): unknown {
	if (!Array.isArray(tools) || tools.length === 0) return tools;
	const clone: Record<string, unknown> = {
		tools: tools.map((t) => (isRecord(t) ? { ...t } : t)),
	};
	canonicalizeTools(clone);
	return stripCacheControl(clone.tools);
}

/** Anthropic binds each thinking signature to the system prompt and tool set that produced it. */
export function fingerprintPrefix(
	payload: AnthropicPayload,
	env: NodeJS.ProcessEnv = process.env,
): string {
	return createHash("sha256")
		.update(
			JSON.stringify(
				stripCacheControl(normalizeSystemForFingerprint(payload.system, env)) ??
					null,
			),
		)
		.update(JSON.stringify(normalizeToolsForFingerprint(payload.tools) ?? null))
		.digest("hex");
}

function isThinkingBlock(block: AnthropicBlock): boolean {
	return block.type === "thinking" || block.type === "redacted_thinking";
}

/** Remove thinking blocks from outgoing assistant messages when the prefix changed. */
export function stripPayloadThinking(payload: AnthropicPayload): {
	payload: AnthropicPayload;
	stripped: number;
} {
	let stripped = 0;
	const messages = payload.messages.map((message) => {
		if (message.role !== "assistant" || typeof message.content === "string") {
			return message;
		}
		const content = message.content.filter((block) => !isThinkingBlock(block));
		if (content.length === 0 || content.length === message.content.length) {
			return message;
		}
		stripped += message.content.length - content.length;
		return { ...message, content };
	});
	return { payload: { ...payload, messages }, stripped };
}

export function newestAssistantTimestamp(
	messages: readonly AgentMessageLike[],
): number | undefined {
	let newest: number | undefined;
	for (const message of messages) {
		if (
			message.role === "assistant" &&
			typeof message.timestamp === "number" &&
			(newest === undefined || message.timestamp > newest)
		) {
			newest = message.timestamp;
		}
	}
	return newest;
}

export function reportsPrefixMismatch(message: unknown): boolean {
	if (!isRecord(message) || message.role !== "assistant") return false;
	const diagnostics = Array.isArray(message.diagnostics)
		? message.diagnostics
		: [];
	return diagnostics.some((diagnostic) => {
		if (!isRecord(diagnostic)) return false;
		if (diagnostic.type !== "anthropic_input_transformations") return false;
		const details = isRecord(diagnostic.details)
			? diagnostic.details
			: undefined;
		const transformations = details?.transformations;
		return (
			Array.isArray(transformations) &&
			transformations.some(
				(item) =>
					isRecord(item) &&
					item.type === "thinking_dropped" &&
					item.reason === "prefix_binding_mismatch",
			)
		);
	});
}

export function stripStaleThinking<T extends AgentMessageLike>(
	messages: readonly T[],
	staleThrough: number,
): { messages: T[]; stripped: number } | undefined {
	let stripped = 0;
	const next = messages.map((message) => {
		if (
			message.role !== "assistant" ||
			typeof message.timestamp !== "number" ||
			message.timestamp > staleThrough ||
			!Array.isArray(message.content)
		) {
			return message;
		}
		const content = message.content.filter(
			(block) =>
				!(
					isRecord(block) &&
					(block.type === "thinking" || block.type === "redacted_thinking")
				),
		);
		if (content.length === 0 || content.length === message.content.length) {
			return message;
		}
		stripped += message.content.length - content.length;
		return { ...message, content };
	});
	return stripped > 0 ? { messages: next, stripped } : undefined;
}

/**
 * Strips Anthropic thinking blocks invalidated by a system prompt or tool-set
 * change, preventing repeated `prefix_binding_mismatch` warnings on every turn.
 * Adapted from luan/agents `pi-thinking-binding` (MIT).
 */
export function registerThinkingBinding(
	pi: ExtensionAPI,
	telemetry?: PiBlackTelemetry,
	env: NodeJS.ProcessEnv = process.env,
	stabilizer?: PrefixStabilizer,
): void {
	const sessionState = new Map<
		string,
		{ newestAssistant?: number; fingerprint?: string }
	>();
	const getSessionKey = (ctx: {
		sessionManager?: { getSessionId?: () => string };
	}): string => ctx.sessionManager?.getSessionId?.() ?? "__default__";
	const getState = (key: string) => {
		let state = sessionState.get(key);
		if (!state) {
			state = {};
			sessionState.set(key, state);
		}
		return state;
	};

	const record = (state: BindingState): void => {
		if (typeof pi.appendEntry === "function") {
			pi.appendEntry(BINDING_ENTRY_TYPE, state);
		}
	};

	pi.on("context", (event, ctx) => {
		if (!resolveThinkingBindingEnabled(env)) return;
		if (ctx.model?.api !== "anthropic-messages") return;
		if (isNonOAuthAnthropicContext(ctx)) return;
		const messages = event.messages as unknown as AgentMessageLike[];
		getState(getSessionKey(ctx)).newestAssistant =
			newestAssistantTimestamp(messages);
		const state = readBindingState(
			ctx.sessionManager.getBranch() as unknown as SessionEntryLike[],
		);
		if (state?.staleThrough === undefined) return;
		const result = stripStaleThinking(messages, state.staleThrough);
		if (!result) return;
		telemetry?.recordThinkingStripped(result.stripped);
		return { messages: result.messages as typeof event.messages };
	});

	pi.on("before_provider_request", (event, ctx) => {
		if (!resolveThinkingBindingEnabled(env)) return;
		if (ctx.model?.api !== "anthropic-messages") return;
		if (isNonOAuthAnthropicContext(ctx)) return;
		const payload = parseAnthropicPayload(event.payload);
		if (!payload) return;
		const sessionId = ctx.sessionManager.getSessionId?.();
		const s = getState(getSessionKey(ctx));
		const effectiveSystem = stabilizer
			? stabilizer.previewEffectiveSystem(sessionId, payload.system, env)
			: payload.system;
		const fingerprint = fingerprintPrefix(
			{ ...payload, system: effectiveSystem },
			env,
		);
		s.fingerprint = fingerprint;
		const previous = readBindingState(
			ctx.sessionManager.getBranch() as unknown as SessionEntryLike[],
		);
		if (previous?.fingerprint === fingerprint) return;
		const staleThrough = previous
			? (s.newestAssistant ?? previous.staleThrough)
			: undefined;
		record({ version: 1, fingerprint, staleThrough });
		if (!previous || s.newestAssistant === undefined) return;
		const result = stripPayloadThinking(payload);
		if (result.stripped > 0) telemetry?.recordThinkingStripped(result.stripped);
		return result.payload;
	});

	pi.on("message_end", (event, ctx) => {
		if (!resolveThinkingBindingEnabled(env)) return;
		if (isNonOAuthAnthropicContext(ctx)) return;
		const s = sessionState.get(getSessionKey(ctx));
		if (
			ctx.model?.api !== "anthropic-messages" ||
			s?.fingerprint === undefined ||
			s?.newestAssistant === undefined
		) {
			return;
		}
		if (!reportsPrefixMismatch(event.message)) return;
		const previous = readBindingState(
			ctx.sessionManager.getBranch() as unknown as SessionEntryLike[],
		);
		if (
			previous?.staleThrough !== undefined &&
			previous.staleThrough >= s.newestAssistant
		) {
			return;
		}
		record({
			version: 1,
			fingerprint: s.fingerprint,
			staleThrough: s.newestAssistant,
		});
	});

	pi.on("session_tree", (_event, ctx) => {
		sessionState.delete(getSessionKey(ctx));
	});

	pi.on("session_shutdown", (_event, ctx) => {
		sessionState.delete(getSessionKey(ctx));
	});
}
