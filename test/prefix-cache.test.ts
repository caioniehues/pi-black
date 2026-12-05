import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessageEvent, Usage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	assertPrefixPreserved,
	backgroundFits,
	backgroundStartTokens,
	buildSummaryPayload,
	buildWarmupPayload,
	captureFileName,
	collectSummaryStream,
	DEFAULT_PREFIX_CACHE_CONFIG,
	fileListSuffix,
	isCapturableAnthropicPayload,
	loadPrefixCacheConfig,
	mergePrefixCacheConfig,
	parseStoredCapture,
	PrefixChangedError,
	registerAnthropicPrefixCacheCompaction,
	SUMMARY_PROMPT,
	SummaryError,
	serializeStoredCapture,
	summaryTokenBudget,
	thinkingBudget,
} from "../src/prefix-cache.ts";

const temporaryDirectories: string[] = [];

afterEach(async () => {
	await Promise.all(
		temporaryDirectories
			.splice(0)
			.map((path) => rm(path, { recursive: true, force: true })),
	);
});

const sampleUsage: Usage = {
	input: 120,
	output: 450,
	cacheRead: 42_000,
	cacheWrite: 0,
	totalTokens: 42_570,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

describe("prefix-cache compaction core", () => {
	it("is enabled by default and merges global, project, and env layers", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-black-pc-"));
		temporaryDirectories.push(root);
		const agentDir = join(root, "agent");
		const projectDir = join(root, "project");
		await mkdir(agentDir, { recursive: true });
		await mkdir(join(projectDir, ".pi"), { recursive: true });

		expect(
			loadPrefixCacheConfig(projectDir, { PI_CODING_AGENT_DIR: agentDir }),
		).toEqual(DEFAULT_PREFIX_CACHE_CONFIG);

		await writeFile(
			join(agentDir, "pi-black.json"),
			JSON.stringify({
				prefixCacheCompaction: { enabled: true, maxSummaryTokens: 12_000 },
			}),
		);
		await writeFile(
			join(projectDir, ".pi", "pi-black.json"),
			JSON.stringify({
				prefixCacheCompaction: { warmup: false, notify: false },
			}),
		);

		expect(
			loadPrefixCacheConfig(projectDir, { PI_CODING_AGENT_DIR: agentDir }),
		).toEqual({
			...DEFAULT_PREFIX_CACHE_CONFIG,
			enabled: true,
			maxSummaryTokens: 12_000,
			warmup: false,
			notify: false,
		});

		expect(
			loadPrefixCacheConfig(projectDir, {
				PI_CODING_AGENT_DIR: agentDir,
				PI_BLACK_PREFIX_CACHE_COMPACTION: "0",
				PI_BLACK_PREFIX_CACHE_WARMUP: "1",
			}),
		).toMatchObject({ enabled: false, warmup: true });

		expect(
			mergePrefixCacheConfig({ enabled: true, maxSummaryTokens: Number.NaN }),
		).toEqual({ ...DEFAULT_PREFIX_CACHE_CONFIG, enabled: true });
	});

	it("filters real conversation turns from Pi fallback summarizer payloads", () => {
		expect(
			isCapturableAnthropicPayload({
				model: "claude-opus-5-5",
				system: [{ type: "text", text: "Pi system" }],
				messages: [{ role: "user", content: "Fix the bug" }],
			}),
		).toBe(true);

		expect(
			isCapturableAnthropicPayload({
				model: "claude-opus-5-5",
				system: "You are a context summarization assistant.",
				messages: [{ role: "user", content: "history" }],
			}),
		).toBe(false);

		expect(
			isCapturableAnthropicPayload({
				model: "claude-opus-5-5",
				system: [{ type: "text", text: "System" }],
				messages: [{ role: "user", content: "<conversation>dump</conversation>" }],
			}),
		).toBe(false);

		// Multi-turn conversations quoting <conversation> are still capturable.
		expect(
			isCapturableAnthropicPayload({
				model: "claude-opus-5-5",
				system: [{ type: "text", text: "System" }],
				messages: [
					{ role: "user", content: "Look at <conversation> tag" },
					{ role: "assistant", content: "Sure" },
				],
			}),
		).toBe(true);
	});

	it("preserves every prompt-affecting field in buildSummaryPayload and buildWarmupPayload", () => {
		const captured = {
			model: "claude-opus-5-5",
			max_tokens: 32_000,
			system: [{ type: "text", text: "System", cache_control: { type: "ephemeral" } }],
			tools: [{ name: "Read", input_schema: { type: "object" } }],
			thinking: { type: "enabled", budget_tokens: 4000 },
			output_config: { effort: "medium" },
			messages: [
				{ role: "user", content: "Turn 1" },
				{ role: "assistant", content: [{ type: "text", text: "Done" }] },
			],
		};

		const summary = buildSummaryPayload(captured, 8000, "Keep test results");
		expect(summary.max_tokens).toBe(12_000);
		expect(summary.stream).toBe(true);
		expect(summary.messages).toHaveLength(3);
		expect(
			(summary.messages as Array<{ content: Array<{ text: string }> }>)[2]
				.content[0].text,
		).toContain(SUMMARY_PROMPT);
		expect(
			(summary.messages as Array<{ content: Array<{ text: string }> }>)[2]
				.content[0].text,
		).toContain("Keep test results");
		expect(thinkingBudget(captured)).toBe(4000);

		expect(() =>
			assertPrefixPreserved(captured, { ...summary, model: "other" }, 1),
		).toThrow(PrefixChangedError);

		const warmup = buildWarmupPayload(captured, {
			model: "other",
			system: [],
			messages: [
				{ role: "user", content: "Summary message" },
				{
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "stale-pre-compact", signature: "sig" },
						{ type: "text", text: "Kept reply" },
					],
				},
			],
		});
		expect(warmup.max_tokens).toBe(1);
		expect(warmup.model).toBe("claude-opus-5-5");
		expect(warmup.system).toEqual(captured.system);
		expect(warmup.tools).toEqual(captured.tools);
		expect(warmup.messages).toEqual([
			{ role: "user", content: "Summary message" },
			{
				role: "assistant",
				content: [{ type: "text", text: "Kept reply" }],
			},
		]);
	});

	it("computes summary token budget and formats file lists", () => {
		expect(summaryTokenBudget(200_000, 150_000, DEFAULT_PREFIX_CACHE_CONFIG)).toBe(
			16_000,
		);
		expect(summaryTokenBudget(200_000, 195_000, DEFAULT_PREFIX_CACHE_CONFIG)).toBeUndefined();
		expect(
			fileListSuffix({
				read: ["b.ts", "a.ts", "edited.ts"],
				edited: ["edited.ts"],
				written: ["new.ts"],
			}),
		).toBe(
			"\n\n<read-files>\na.ts\nb.ts\n</read-files>\n\n<modified-files>\nedited.ts\nnew.ts\n</modified-files>",
		);
	});

	it("collects summary streams and handles tool-call boundaries cleanly", async () => {
		async function* normalStream(): AsyncIterable<AssistantMessageEvent> {
			yield { type: "text_delta", contentIndex: 0, delta: "## Goal\nShip it", partial: {} as never };
			yield {
				type: "done",
				reason: "stop",
				message: { stopReason: "stop", usage: sampleUsage } as never,
			};
		}
		const stop = vi.fn();
		const res = await collectSummaryStream(normalStream(), stop);
		expect(res.text).toBe("## Goal\nShip it");
		expect(res.usage.cacheRead).toBe(42_000);
		expect(stop).not.toHaveBeenCalled();

		// Tool call after ## Goal keeps the finished summary and aborts decoding.
		async function* trailingToolStream(): AsyncIterable<AssistantMessageEvent> {
			yield { type: "text_delta", contentIndex: 0, delta: "## Goal\nDone", partial: {} as never };
			yield {
				type: "toolcall_start",
				contentIndex: 1,
				partial: { usage: sampleUsage } as never,
			};
		}
		const stopAfterGoal = vi.fn();
		const kept = await collectSummaryStream(trailingToolStream(), stopAfterGoal);
		expect(kept.text).toBe("## Goal\nDone");
		expect(kept.stopReason).toBe("toolUse");
		expect(stopAfterGoal).toHaveBeenCalledOnce();

		// Tool call before summary starts rejects so Pi falls back to default.
		async function* earlyToolStream(): AsyncIterable<AssistantMessageEvent> {
			yield {
				type: "toolcall_start",
				contentIndex: 0,
				partial: { usage: sampleUsage } as never,
			};
		}
		await expect(collectSummaryStream(earlyToolStream(), vi.fn())).rejects.toThrow(
			SummaryError,
		);
	});
});

describe("prefix-cache compaction extension hooks", () => {
	it("captures an Anthropic turn, compacts from cache, and runs post-compaction warm-up", async () => {
		const handlers = new Map<string, (...args: unknown[]) => unknown>();
		const pi = {
			on: vi.fn((event: string, handler: (...args: unknown[]) => unknown) => {
				handlers.set(event, handler);
			}),
		} as unknown as ExtensionAPI;

		registerAnthropicPrefixCacheCompaction(pi, () => ({
			...DEFAULT_PREFIX_CACHE_CONFIG,
			enabled: true,
			warmup: true,
			notify: true,
		}));

		const streamSimple = vi.fn(
			(_model: unknown, _context: unknown, opts: Record<string, unknown>) => {
				const maxTokens = opts.maxTokens as number;
				if (maxTokens === 1) {
					const warmupPayload = (opts.onPayload as (b: unknown) => unknown)({
						messages: [{ role: "user", content: "warm" }],
					});
					expect(warmupPayload).toMatchObject({
						model: "claude-opus-5-5",
						max_tokens: 1,
					});
					return {
						result: async () => ({ stopReason: "length" }),
						async *[Symbol.asyncIterator]() {},
					};
				}
				const summaryBody = (opts.onPayload as () => Record<string, unknown>)();
				expect(summaryBody.messages).toHaveLength(2);
				async function* events(): AsyncIterable<AssistantMessageEvent> {
					yield {
						type: "text_delta",
						contentIndex: 0,
						delta: "## Goal\nKeep prefix cached",
						partial: {} as never,
					};
					yield {
						type: "done",
						reason: "stop",
						message: { stopReason: "stop", usage: sampleUsage } as never,
					};
				}
				return events();
			},
		);

		const notify = vi.fn();
		const ctx = {
			cwd: "/tmp",
			model: {
				id: "claude-opus-5-5",
				provider: "anthropic",
				api: "anthropic-messages",
				baseUrl: "https://api.anthropic.com",
				contextWindow: 200_000,
			},
			modelRegistry: { streamSimple },
			sessionManager: {
				getSessionId: () => "sess-1",
				getEntries: () => [],
				getLeafId: () => null,
			},
			ui: { notify },
		} as unknown as ExtensionContext;

		handlers.get("before_provider_request")?.(
			{
				type: "before_provider_request",
				payload: {
					model: "claude-opus-5-5",
					max_tokens: 32_000,
					system: [{ type: "text", text: "System" }],
					messages: [{ role: "user", content: "Hello" }],
				},
			},
			ctx,
		);

		const result = await handlers.get("session_before_compact")?.(
			{
				type: "session_before_compact",
				reason: "threshold",
				willRetry: false,
				signal: new AbortController().signal,
				branchEntries: [],
				preparation: {
					firstKeptEntryId: "entry-42",
					tokensBefore: 120_000,
					fileOps: { read: ["a.ts"], edited: ["b.ts"], written: [] },
				},
			},
			ctx,
		);

		expect(result).toMatchObject({
			compaction: {
				firstKeptEntryId: "entry-42",
				tokensBefore: 120_000,
				usage: sampleUsage,
			},
		});
		expect(
			(result as { compaction: { summary: string } }).compaction.summary,
		).toContain("## Goal\nKeep prefix cached");
		expect(
			(result as { compaction: { summary: string } }).compaction.summary,
		).toContain("<modified-files>\nb.ts\n</modified-files>");

		await handlers.get("session_compact")?.(
			{
				type: "session_compact",
				fromExtension: true,
				reason: "threshold",
				willRetry: false,
			},
			ctx,
		);

		expect(streamSimple).toHaveBeenCalledTimes(2);
		expect(notify).toHaveBeenCalled();

		handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, ctx);
	});

	it("skips background, compaction, and warm-up hooks for API-key sessions", async () => {
		const handlers = new Map<string, (...args: unknown[]) => unknown>();
		const pi = {
			on: vi.fn((event: string, handler: (...args: unknown[]) => unknown) => {
				handlers.set(event, handler);
			}),
		} as unknown as ExtensionAPI;
		registerAnthropicPrefixCacheCompaction(pi, () => ({
			...DEFAULT_PREFIX_CACHE_CONFIG,
			enabled: true,
			background: true,
			warmup: true,
			persist: false,
		}));

		let usingOAuth = true;
		const streamSimple = vi.fn(() => {
			async function* events(): AsyncIterable<AssistantMessageEvent> {
				yield { type: "text_delta", contentIndex: 0, delta: "summary", partial: {} as never };
				yield {
					type: "done",
					reason: "stop",
					message: { stopReason: "stop", usage: sampleUsage } as never,
				};
			}
			return events();
		});
		const ctx = {
			cwd: "/tmp",
			model: {
				id: "claude-opus-5-5",
				provider: "anthropic",
				api: "anthropic-messages",
				baseUrl: "https://api.anthropic.com",
				contextWindow: 200_000,
			},
			modelRegistry: { isUsingOAuth: () => usingOAuth, streamSimple },
			getContextUsage: () => ({ tokens: 150_000 }),
			sessionManager: {
				getSessionId: () => "auth-switch",
				getEntries: () => [],
				getLeafId: () => "leaf-1",
				getEntry: (id: string) => id === "reply-1" ? { id, parentId: "leaf-1" } : undefined,
			},
			ui: { notify: vi.fn(), setStatus: vi.fn() },
		} as unknown as ExtensionContext;

		handlers.get("before_provider_request")?.(
			{
				type: "before_provider_request",
				payload: {
					model: "claude-opus-5-5",
					max_tokens: 16_000,
					system: [{ type: "text", text: "System" }],
					messages: [{ role: "user", content: "Hello" }],
				},
			},
			ctx,
		);

		usingOAuth = false;
		handlers.get("turn_end")?.({ type: "turn_end", messageEntryId: "reply-1" }, ctx);
		const compacted = await handlers.get("session_before_compact")?.(
			{
				type: "session_before_compact",
				reason: "threshold",
				willRetry: false,
				signal: new AbortController().signal,
				branchEntries: [],
				preparation: { firstKeptEntryId: "entry-1", tokensBefore: 150_000 },
			},
			ctx,
		);
		await handlers.get("session_compact")?.(
			{ type: "session_compact", fromExtension: false, reason: "threshold", willRetry: false },
			ctx,
		);

		expect(compacted).toBeUndefined();
		expect(streamSimple).not.toHaveBeenCalled();
	});

	it("does not load a persisted OAuth capture for API-key compaction", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-black-pc-auth-"));
		temporaryDirectories.push(root);
		const sessionId = "api-key-session";
		const cacheDir = join(root, "cache", "pi-black");
		await mkdir(cacheDir, { recursive: true });
		await writeFile(
			join(cacheDir, captureFileName(sessionId)),
			serializeStoredCapture(sessionId, {
				modelKey: "anthropic|https://api.anthropic.com|claude-opus-5-5",
				payload: {
					model: "claude-opus-5-5",
					max_tokens: 16_000,
					system: [{ type: "text", text: "System" }],
					messages: [{ role: "user", content: "history" }],
				},
			}),
		);

		const handlers = new Map<string, (...args: unknown[]) => unknown>();
		registerAnthropicPrefixCacheCompaction(
			{
				on: (event: string, handler: (...args: unknown[]) => unknown) => handlers.set(event, handler),
			} as unknown as ExtensionAPI,
			() => ({ ...DEFAULT_PREFIX_CACHE_CONFIG, enabled: true, persist: true, warmup: false }),
			{ PI_CODING_AGENT_DIR: root },
		);
		const streamSimple = vi.fn();
		const ctx = {
			cwd: root,
			model: {
				id: "claude-opus-5-5",
				provider: "anthropic",
				api: "anthropic-messages",
				baseUrl: "https://api.anthropic.com",
				contextWindow: 200_000,
			},
			modelRegistry: { isUsingOAuth: () => false, streamSimple },
			sessionManager: { getSessionId: () => sessionId, getEntries: () => [], getLeafId: () => null },
			ui: { notify: vi.fn(), setStatus: vi.fn() },
		} as unknown as ExtensionContext;

		const result = await handlers.get("session_before_compact")?.(
			{
				type: "session_before_compact",
				reason: "manual",
				willRetry: false,
				signal: new AbortController().signal,
				branchEntries: [],
				preparation: { firstKeptEntryId: "entry-1", tokensBefore: 120_000 },
			},
			ctx,
		);

		expect(result).toBeUndefined();
		expect(streamSimple).not.toHaveBeenCalled();
	});

	it("persists captures across session shutdown and supports background pre-summarization", async () => {
		const root = await mkdtemp(join(tmpdir(), "pi-black-bg-"));
		temporaryDirectories.push(root);
		const env = { PI_CODING_AGENT_DIR: root };

		expect(
			backgroundStartTokens(200_000, {
				...DEFAULT_PREFIX_CACHE_CONFIG,
				backgroundAt: 0.7,
			}),
		).toBe(140_000);
		expect(backgroundFits(200_000, 160_000, 140_000, 4000)).toBe(true);
		expect(backgroundFits(200_000, 195_000, 50_000, 4000)).toBe(false);
		expect(captureFileName("sess/1:a")).toBe("sess_1_a.json");

		const serialized = serializeStoredCapture("sess-bg", {
			modelKey: "anthropic|https://api.anthropic.com|claude-opus-5-5",
			payload: {
				model: "claude-opus-5-5",
				max_tokens: 16_000,
				messages: [{ role: "user", content: "resume me" }],
			},
		});
		expect(parseStoredCapture(serialized, "sess-bg")).toBeDefined();
		expect(parseStoredCapture(serialized, "other-sess")).toBeUndefined();

		const handlers = new Map<string, (...args: unknown[]) => unknown>();
		const pi = {
			on: vi.fn((event: string, handler: (...args: unknown[]) => unknown) => {
				handlers.set(event, handler);
			}),
		} as unknown as ExtensionAPI;

		registerAnthropicPrefixCacheCompaction(
			pi,
			() => ({
				...DEFAULT_PREFIX_CACHE_CONFIG,
				enabled: true,
				background: true,
				backgroundAt: 0.7,
				persist: true,
				warmup: false,
			}),
			env,
		);

		const setStatus = vi.fn();
		const notify = vi.fn();
		const streamSimple = vi.fn(() => {
			async function* events(): AsyncIterable<AssistantMessageEvent> {
				yield {
					type: "text_delta",
					contentIndex: 0,
					delta: "## Goal\nBackground ready summary",
					partial: {} as never,
				};
				yield {
					type: "done",
					reason: "stop",
					message: { stopReason: "stop", usage: sampleUsage } as never,
				};
			}
			return events();
		});

		const ctx = {
			cwd: "/tmp",
			model: {
				id: "claude-opus-5-5",
				provider: "anthropic",
				api: "anthropic-messages",
				baseUrl: "https://api.anthropic.com",
				contextWindow: 200_000,
			},
			modelRegistry: { streamSimple },
			getContextUsage: () => ({ tokens: 150_000 }),
			sessionManager: {
				getSessionId: () => "sess-bg",
				getEntries: () => [],
				getLeafId: () => "leaf-1",
				getEntry: (id: string) =>
					id === "reply-2" ? { id, parentId: "leaf-1" } : undefined,
			},
			ui: { notify, setStatus },
		} as unknown as ExtensionContext;

		handlers.get("before_provider_request")?.(
			{
				type: "before_provider_request",
				payload: {
					model: "claude-opus-5-5",
					max_tokens: 16_000,
					system: [{ type: "text", text: "System" }],
					messages: [{ role: "user", content: "Long session" }],
				},
			},
			ctx,
		);
		handlers.get("turn_end")?.({ type: "turn_end", messageEntryId: "reply-2" }, ctx);

		// Compaction uses the background summary immediately.
		const compacted = await handlers.get("session_before_compact")?.(
			{
				type: "session_before_compact",
				reason: "threshold",
				willRetry: false,
				signal: new AbortController().signal,
				branchEntries: [{ id: "reply-2" }],
				preparation: {
					firstKeptEntryId: "reply-2",
					tokensBefore: 160_000,
				},
			},
			ctx,
		);

		expect(compacted).toMatchObject({
			compaction: {
				summary: "## Goal\nBackground ready summary",
				firstKeptEntryId: "reply-2",
				tokensBefore: 160_000,
			},
		});
		expect(streamSimple).toHaveBeenCalledOnce();
		expect(setStatus).toHaveBeenCalled();

		// Flush capture on shutdown so a resumed session can load it from disk.
		handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, ctx);

		// Fresh instance with no in-memory capture loads persisted capture on compact.
		const handlers2 = new Map<string, (...args: unknown[]) => unknown>();
		registerAnthropicPrefixCacheCompaction(
			{
				on: (event: string, handler: (...args: unknown[]) => unknown) => {
					handlers2.set(event, handler);
				},
			} as unknown as ExtensionAPI,
			() => ({
				...DEFAULT_PREFIX_CACHE_CONFIG,
				enabled: true,
				persist: true,
				warmup: false,
			}),
			env,
		);

		const resumed = await handlers2.get("session_before_compact")?.(
			{
				type: "session_before_compact",
				reason: "manual",
				willRetry: false,
				signal: new AbortController().signal,
				branchEntries: [],
				preparation: {
					firstKeptEntryId: "entry-99",
					tokensBefore: 120_000,
				},
			},
			ctx,
		);
		expect(resumed).toMatchObject({
			compaction: {
				firstKeptEntryId: "entry-99",
				summary: "## Goal\nBackground ready summary",
			},
		});
	});
});
