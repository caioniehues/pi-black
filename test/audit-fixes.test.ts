import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamOptions } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import {
	applyDynamicTurnEffort,
	optimizeAnthropicPayload,
} from "../src/cache-optimizer.ts";
import {
	createClaudeCodeFetch,
	LEGACY_PI_OAUTH_SYSTEM_PROMPT,
	mergeClaudeCodeOptions,
	readServerCompactionState,
	SERVER_COMPACTION_ENTRY_TYPE,
	ServerCompactionStore,
} from "../src/claude-code-protocol.ts";
import {
	FILES_API_ENTRY_TYPE,
	FilesApiImageOffloader,
	readFilesApiState,
	resolveFilesApiImagesEnabled,
} from "../src/files-api.ts";
import {
	evaluateWarmBreakeven,
	microcompactMessages,
	registerMicrocompact,
} from "../src/microcompact.ts";
import {
	registerAnthropicPrefixCacheCompaction,
	SUMMARY_PROMPT,
} from "../src/prefix-cache.ts";
import { PrefixStabilizer } from "../src/prefix-stabilizer.ts";
import { resetSavedSettings } from "../src/settings.ts";
import { formatStatsLedger } from "../src/stats-ledger.ts";
import { PiBlackTelemetry } from "../src/telemetry.ts";
import { registerThinkingBinding } from "../src/thinking-binding.ts";

describe("audit regression tests", () => {
	it("preserves stats.json and outputs/ dir while pruning expired capture JSON files", () => {
		const tmp = mkdtempSync(join(tmpdir(), "pi-black-prune-"));
		try {
			const cacheDir = join(tmp, "cache", "pi-black");
			const outputsDir = join(cacheDir, "outputs");
			mkdirSync(outputsDir, { recursive: true });
			const statsFile = join(cacheDir, "stats.json");
			const staleCapture = join(cacheDir, "old-session.json");
			writeFileSync(statsFile, '{"version":1,"days":{}}');
			writeFileSync(staleCapture, '{"v":1}');

			const oldTime = new Date(Date.now() - 20 * 24 * 3600_000);
			utimesSync(outputsDir, oldTime, oldTime);
			utimesSync(statsFile, oldTime, oldTime);
			utimesSync(staleCapture, oldTime, oldTime);

			const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
			const fakePi = {
				on: (name: string, fn: (...args: unknown[]) => unknown) => {
					const list = handlers.get(name) ?? [];
					list.push(fn);
					handlers.set(name, list);
				},
			} as unknown as ExtensionAPI;

			registerAnthropicPrefixCacheCompaction(fakePi, undefined, {
				PI_CODING_AGENT_DIR: tmp,
			});
			for (const h of handlers.get("session_start") ?? []) h({}, {});

			expect(existsSync(statsFile)).toBe(true);
			expect(existsSync(outputsDir)).toBe(true);
			expect(existsSync(staleCapture)).toBe(false);
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("keeps Turn 1 thinking blocks on Turn 2 with Pi's real two-block OAuth system prompt", async () => {
		const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
		const branch: Array<{ type: string; customType?: string; data?: unknown }> =
			[];
		const fakePi = {
			on: (name: string, fn: (...args: unknown[]) => unknown) => {
				const list = handlers.get(name) ?? [];
				list.push(fn);
				handlers.set(name, list);
			},
			appendEntry: (customType: string, data: unknown) => {
				branch.push({ type: "custom", customType, data });
			},
		} as unknown as ExtensionAPI;

		const telemetry = new PiBlackTelemetry();
		const stabilizer = new PrefixStabilizer();
		registerThinkingBinding(fakePi, telemetry, {}, stabilizer);

		const ctx = {
			model: { api: "anthropic-messages" },
			sessionManager: {
				getSessionId: () => "real-pi-sess",
				getBranch: () => branch,
			},
		};

		const merged = mergeClaudeCodeOptions(
			{
				sessionId: "real-pi-sess",
				onPayload: async (payload) => {
					let cur = payload;
					for (const h of handlers.get("before_provider_request") ?? []) {
						const out = await h(
							{ type: "before_provider_request", payload: cur },
							ctx,
						);
						if (out !== undefined) cur = out;
					}
					return cur;
				},
			},
			{
				messages: [{ role: "user", content: "hello world test prompt", timestamp: 1 }],
			},
			undefined,
			telemetry,
			stabilizer,
		);

		const piSystem = (clock: string) => [
			{ type: "text", text: LEGACY_PI_OAUTH_SYSTEM_PROMPT },
			{
				type: "text",
				text: `You are an expert coding assistant operating inside pi, a coding agent harness.\nL1\nL2\nL3\nL4\nL5\nClock: ${clock}`,
			},
		];

		handlers.get("context")?.[0]?.(
			{ type: "context", messages: [{ role: "user", content: "hi" }] },
			ctx,
		);
		await merged.onPayload?.({
			model: "claude-opus-5-5",
			system: piSystem("10:00"),
			messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
		});

		handlers.get("context")?.[0]?.(
			{
				type: "context",
				messages: [
					{ role: "user", content: "hi" },
					{
						role: "assistant",
						timestamp: 100,
						content: [
							{ type: "thinking", thinking: "plan", signature: "sig1" },
							{ type: "text", text: "ok" },
						],
					},
					{ role: "user", content: "next" },
				],
			},
			ctx,
		);
		const out2 = (await merged.onPayload?.({
			model: "claude-opus-5-5",
			system: piSystem("10:01"),
			messages: [
				{ role: "user", content: [{ type: "text", text: "hi" }] },
				{
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "plan", signature: "sig1" },
						{ type: "text", text: "ok" },
					],
				},
				{ role: "user", content: [{ type: "text", text: "next" }] },
			],
		})) as { messages: Array<{ content: Array<{ type: string }> }> };

		expect(telemetry.snapshot().thinkingBlocksStripped).toBe(0);
		expect(out2.messages[1].content.some((b) => b.type === "thinking")).toBe(
			true,
		);
	});

	it("disables duplicate read and image collapsing in server-side compact mode", () => {
		const handlers = new Map<string, (...args: unknown[]) => unknown>();
		const fakePi = {
			on: (name: string, fn: (...args: unknown[]) => unknown) => {
				handlers.set(name, fn);
			},
		} as unknown as ExtensionAPI;

		registerMicrocompact(fakePi, undefined, {
			PI_BLACK_CONTEXT_MANAGEMENT: "compact",
		});

		const ctx = {
			sessionManager: { getSessionId: () => "compact-sess" },
		};
		const bigFile = "line\n".repeat(100);
		handlers.get("tool_call")?.({
			toolCallId: "r1",
			toolName: "read",
			input: { path: "a.ts" },
		});
		handlers.get("tool_result")?.(
			{
				toolCallId: "r1",
				toolName: "read",
				content: [{ type: "text", text: bigFile }],
			},
			ctx,
		);
		handlers.get("tool_call")?.({
			toolCallId: "r2",
			toolName: "read",
			input: { path: "a.ts" },
		});
		const second = handlers.get("tool_result")?.(
			{
				toolCallId: "r2",
				toolName: "read",
				content: [{ type: "text", text: bigFile }],
			},
			ctx,
		);
		expect(second).toBeUndefined();
	});

	it("replays server compaction blocks on tool-only and multi-text assistant replies", async () => {
		const store = new ServerCompactionStore();
		const sseBody = [
			'data: {"type":"content_block_start","index":0,"content_block":{"type":"compaction","content":""}}',
			'data: {"type":"content_block_delta","index":0,"delta":{"type":"compaction_delta","content":"SUM1"}}',
			'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_123","name":"Read"}}',
			"data: [DONE]",
			"",
		].join("\n");
		const res = new Response(sseBody, {
			headers: { "content-type": "text/event-stream" },
		});
		const observed = store.observeSseResponse("s1", res);
		await observed.text();
		await new Promise((r) => setTimeout(r, 10));

		const injected = store.injectCompactionBlocks("s1", [
			{
				role: "assistant",
				content: [{ type: "tool_use", id: "toolu_123", name: "Read", input: {} }],
			},
		]) as Array<{ content: Array<{ type: string; content?: string }> }>;
		expect(injected[0].content[0]).toEqual({
			type: "compaction",
			content: "SUM1",
		});
	});

	it("does not record false prefix drift after a background pre-summarization request", async () => {
		const telemetry = new PiBlackTelemetry();
		const merged = mergeClaudeCodeOptions<StreamOptions>(
			{ sessionId: "bg-sess" },
			{ messages: [{ role: "user", content: "hello world", timestamp: 1 }] },
			undefined,
			telemetry,
		);

		const base = {
			model: "claude-opus-5-5",
			system: [{ type: "text", text: "sys" }],
			messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
		};
		await merged.onPayload?.(base, {} as never);
		// Background summary appends SUMMARY_PROMPT.
		await merged.onPayload?.(
			{
				...base,
				messages: [
					...base.messages,
					{ role: "user", content: [{ type: "text", text: SUMMARY_PROMPT }] },
				],
			},
			{} as never,
		);
		// Next real turn appends real assistant + user message.
		await merged.onPayload?.(
			{
				...base,
				messages: [
					...base.messages,
					{ role: "assistant", content: [{ type: "text", text: "hi" }] },
					{ role: "user", content: [{ type: "text", text: "next" }] },
				],
			},
			{} as never,
		);

		expect(telemetry.snapshot().driftEvents).toBe(0);
	});

	it("enables Files API image offload by default (persisted), skips prose 'base64', and scopes cache safely", async () => {
		expect(resolveFilesApiImagesEnabled({})).toBe(true);
		expect(resolveFilesApiImagesEnabled({ PI_BLACK_FILES_API_IMAGES: "0" })).toBe(
			false,
		);

		const offloader = new FilesApiImageOffloader(8);
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ id: "file_acct_a" }), { status: 200 }),
			)
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ id: "file_acct_b" }), { status: 200 }),
			);

		// Prose mentioning "base64" without JSON "type":"base64" should not upload.
		const prose = JSON.stringify({
			messages: [{ role: "user", content: 'use "base64" encoding' }],
		});
		const proseRes = await offloader.offloadPayloadImages(
			prose,
			"https://api.anthropic.com/v1/messages",
			new Headers({ authorization: "Bearer tok-a" }),
			fetchMock,
		);
		expect(proseRes.offloadedCount).toBe(0);
		expect(fetchMock).not.toHaveBeenCalled();

		// Same image under two different auth tokens gets separate uploads.
		const imgBody = JSON.stringify({
			messages: [
				{
					role: "user",
					content: [
						{
							type: "image",
							source: {
								type: "base64",
								media_type: "image/png",
								data: "A".repeat(64),
							},
						},
					],
				},
			],
		});
		const rA = await offloader.offloadPayloadImages(
			imgBody,
			"https://api.anthropic.com/v1/messages",
			new Headers({ authorization: "Bearer tok-a" }),
			fetchMock,
		);
		const rB = await offloader.offloadPayloadImages(
			imgBody,
			"https://api.anthropic.com/v1/messages",
			new Headers({ authorization: "Bearer tok-b" }),
			fetchMock,
		);
		expect(rA.body).toContain("file_acct_a");
		expect(rB.body).toContain("file_acct_b");
		expect(fetchMock).toHaveBeenCalledTimes(2);

		// Rotating OAuth token within the same session reuses cached file_id.
		fetchMock.mockResolvedValueOnce(
			new Response(JSON.stringify({ id: "file_oauth_1" }), { status: 200 }),
		);
		const oauth1 = await offloader.offloadPayloadImages(
			imgBody,
			"https://api.anthropic.com/v1/messages",
			new Headers({
				authorization: "Bearer sk-ant-oat-old",
				"x-claude-code-session-id": "sess-oauth",
			}),
			fetchMock,
		);
		const oauth2 = await offloader.offloadPayloadImages(
			imgBody,
			"https://api.anthropic.com/v1/messages",
			new Headers({
				authorization: "Bearer sk-ant-oat-refreshed",
				"x-claude-code-session-id": "sess-oauth",
			}),
			fetchMock,
		);
		expect(oauth1.body).toContain("file_oauth_1");
		expect(oauth2.body).toContain("file_oauth_1");
		expect(fetchMock).toHaveBeenCalledTimes(3);
	});

	it("isolates warmth and observedCachedTokens across sessions", () => {
		const telemetry = new PiBlackTelemetry();
		const now = 1_700_000_000_000;
		telemetry.recordResponse(200, new Headers(), now, "sess-a");
		telemetry.recordUsage({ input: 100, cacheRead: 30_000 }, now, "sess-a");

		expect(telemetry.getSessionWarmth("sess-a").lastResponseAt).toBe(now);
		expect(telemetry.getSessionWarmth("sess-b").lastResponseAt).toBeUndefined();
		expect(telemetry.buildWarmthState("sess-a")?.lastResponseAt).toBe(now);
		expect(telemetry.buildWarmthState("sess-b")).toBeUndefined();
		expect(telemetry.observedCachedTokens("sess-a")).toBe(30_100);
		expect(telemetry.observedCachedTokens("sess-b")).toBe(0);
	});

	it("clears PI_CACHE_RETENTION when resetting cacheTtl", () => {
		const tmp = mkdtempSync(join(tmpdir(), "pi-black-settings-"));
		try {
			const env: NodeJS.ProcessEnv = {
				PI_BLACK_CACHE_TTL: "1h",
				PI_CACHE_RETENTION: "long",
			};
			const res = resetSavedSettings("cacheTtl", join(tmp, "pi-black.json"), env);
			expect(res.ok).toBe(true);
			expect(env.PI_BLACK_CACHE_TTL).toBeUndefined();
			expect(env.PI_CACHE_RETENTION).toBeUndefined();
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("persists and restores Files API mappings and evicts stale file_ids on 404/400", async () => {
		const offloader1 = new FilesApiImageOffloader(8);
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ id: "file_persisted_1" }), { status: 200 }),
			)
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ id: "file_reuploaded_2" }), { status: 200 }),
			);
		const imgBody = JSON.stringify({
			messages: [
				{
					role: "user",
					content: [
						{
							type: "image",
							source: {
								type: "base64",
								media_type: "image/png",
								data: "B".repeat(64),
							},
						},
					],
				},
			],
		});
		const headers = new Headers({ authorization: "Bearer sk-ant-oat-1" });
		const first = await offloader1.offloadPayloadImages(
			imgBody,
			"https://api.anthropic.com/v1/messages",
			headers,
			fetchMock,
			"sess-files",
		);
		expect(first.body).toContain("file_persisted_1");
		const dirty = offloader1.consumeDirtyState("sess-files");
		expect(dirty).toBeDefined();

		// Simulate reload into a fresh offloader instance from branch entry.
		const restoredState = readFilesApiState([
			{ type: "custom", customType: FILES_API_ENTRY_TYPE, data: dirty },
		]);
		const offloader2 = new FilesApiImageOffloader(8);
		offloader2.restoreState("sess-files", restoredState);
		const second = await offloader2.offloadPayloadImages(
			imgBody,
			"https://api.anthropic.com/v1/messages",
			headers,
			fetchMock,
			"sess-files",
		);
		expect(second.body).toContain("file_persisted_1");
		expect(fetchMock).toHaveBeenCalledTimes(1);

		// Stale file_id mentioned in a 404 error is evicted and re-uploaded on retry.
		expect(
			offloader2.evictFileIdsMatching("file_persisted_1 not found", "sess-files"),
		).toBe(1);
		const third = await offloader2.offloadPayloadImages(
			imgBody,
			"https://api.anthropic.com/v1/messages",
			headers,
			fetchMock,
			"sess-files",
		);
		expect(third.body).toContain("file_reuploaded_2");
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("awaits 404 file_id eviction inside createClaudeCodeFetch before returning so immediate retries re-upload", async () => {
		const offloader = new FilesApiImageOffloader(8);
		let uploadNum = 0;
		let msgCall = 0;
		const seenFileIds: string[] = [];
		const fakeFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url.endsWith("/v1/files")) {
				uploadNum++;
				return new Response(JSON.stringify({ id: `file_retry_${uploadNum}` }), {
					status: 200,
				});
			}
			msgCall++;
			const body = String(init?.body ?? "");
			const match = body.match(/file_retry_\d+/u);
			if (match) seenFileIds.push(match[0]);
			if (msgCall === 1) {
				return new Response(JSON.stringify({ error: "file_retry_1 not found" }), {
					status: 404,
				});
			}
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		});

		const wrapped = createClaudeCodeFetch(fakeFetch, {
			sessionId: "sess-retry",
			filesApiImages: true,
			filesOffloader: offloader,
		});
		const body = JSON.stringify({
			model: "claude-sonnet-4-6",
			system: [
				{
					type: "text",
					text: "x-anthropic-billing-header: cc_version=2.1.336.abc; cc_entrypoint=cli; cch=00000;",
				},
			],
			messages: [
				{
					role: "user",
					content: [
						{
							type: "image",
							source: {
								type: "base64",
								media_type: "image/png",
								data: "C".repeat(64),
							},
						},
					],
				},
			],
		});

		const r1 = await wrapped("https://api.anthropic.com/v1/messages", {
			method: "POST",
			headers: { authorization: "Bearer sk-ant-oat-1" },
			body,
		});
		expect(r1.status).toBe(404);
		// Immediate retry must see the evicted cache and re-upload file_retry_2.
		const r2 = await wrapped("https://api.anthropic.com/v1/messages", {
			method: "POST",
			headers: { authorization: "Bearer sk-ant-oat-1" },
			body,
		});
		expect(r2.status).toBe(200);
		expect(seenFileIds).toEqual(["file_retry_1", "file_retry_2"]);
	});

	it("does not lock auto TTL to 1h after a manual 1h turn", () => {
		const telemetry = new PiBlackTelemetry();
		const base = {
			model: "claude-sonnet-4-6",
			system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral" } }],
			messages: [
				{
					role: "user",
					content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }],
				},
			],
		};
		const manual1h = optimizeAnthropicPayload(structuredClone(base), {
			ttlMode: "1h",
		});
		expect(manual1h.autoPromoted1h).toBe(false);
		telemetry.recordPayload("sess-ttl", manual1h.payload, {
			effectiveMessageTtlMs: manual1h.effectiveMessageTtlMs,
			autoPromoted1h: manual1h.autoPromoted1h,
		});
		expect(telemetry.isMessageTtlSticky1h("sess-ttl")).toBe(false);
	});

	it("persists ServerCompactionStore and matches duplicate short assistant replies in order", () => {
		const store1 = new ServerCompactionStore();
		store1.record("s-cmp", "SUM_A", "Done.");
		store1.record("s-cmp", "SUM_B", "Done.");
		const dirty = store1.consumeDirtyState("s-cmp");
		expect(dirty?.records).toHaveLength(2);

		const restored = readServerCompactionState([
			{ type: "custom", customType: SERVER_COMPACTION_ENTRY_TYPE, data: dirty },
		]);
		const store2 = new ServerCompactionStore();
		store2.restoreState("s-cmp", restored);
		const injected = store2.injectCompactionBlocks("s-cmp", [
			{ role: "assistant", content: [{ type: "text", text: "Done." }] },
			{ role: "assistant", content: [{ type: "text", text: "Done." }] },
		]) as Array<{ content: Array<{ type: string; content?: string }> }>;
		expect(injected[0].content[0].content).toBe("SUM_A");
		expect(injected[1].content[0].content).toBe("SUM_B");
	});

	it("evaluates position-aware warm breakeven and preserves unmodified reads when requested", () => {
		const msgs = [
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "t1", name: "read", arguments: { path: "arch.md" } }],
			},
			{
				role: "toolResult",
				toolCallId: "t1",
				toolName: "read",
				content: [{ type: "text", text: "A".repeat(20_000) }],
			},
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "t2", name: "bash", arguments: { command: "test" } }],
			},
			{
				role: "toolResult",
				toolCallId: "t2",
				toolName: "bash",
				isError: true,
				content: [{ type: "text", text: "E".repeat(20_000) }],
			},
			...Array.from({ length: 4 }, (_, i) => ({
				role: "toolResult",
				toolCallId: `recent_${i}`,
				toolName: "bash",
				content: [{ type: "text", text: "R".repeat(4_000) }],
			})),
		];
		const valueRes = microcompactMessages(msgs, {
			preserveUnmodifiedReads: true,
		});
		expect(valueRes).toBeDefined();
		expect(valueRes?.clearedToolCallIds).toEqual(["t2"]);

		const evalRes = evaluateWarmBreakeven(msgs, valueRes!, {
			ttlMs: 5 * 60 * 1000,
		});
		expect(evalRes.earliestEditIndex).toBe(3);
		expect(evalRes.worthIt).toBe(true);
	});

	it("steps down trailing effort only on mechanical turns and never touches top-level output_config", () => {
		const confirmPayload = {
			output_config: { effort: "high" },
			messages: [
				{ role: "user", content: [{ type: "text", text: "yes, go ahead" }] },
				{ role: "system", content: [], output_config: { effort: "high" } },
			],
		};
		expect(applyDynamicTurnEffort(confirmPayload)).toBe(false);

		const simpleConfirm = {
			output_config: { effort: "high" },
			messages: [
				{ role: "user", content: [{ type: "text", text: "go ahead" }] },
				{ role: "system", content: [], output_config: { effort: "high" } },
			],
		};
		expect(applyDynamicTurnEffort(simpleConfirm)).toBe(true);
		expect(simpleConfirm.output_config.effort).toBe("high");
		expect(
			(simpleConfirm.messages[1] as { output_config: { effort: string } })
				.output_config.effort,
		).toBe("medium");

		const errorToolPayload = {
			output_config: { effort: "high" },
			messages: [
				{
					role: "user",
					content: [{ type: "tool_result", tool_use_id: "1", is_error: true, content: "boom" }],
				},
				{ role: "system", content: [], output_config: { effort: "high" } },
			],
		};
		expect(applyDynamicTurnEffort(errorToolPayload)).toBe(false);
	});

	it("keeps auto TTL at 5m during rapid cadence loops and promotes once idle gaps approach 3m+", () => {
		const base = {
			model: "claude-sonnet-4-6",
			system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral" } }],
			messages: [
				{
					role: "user",
					content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }],
				},
			],
		};
		const rapid = optimizeAnthropicPayload(structuredClone(base), {
			ttlMode: "auto",
			observedCachedTokens: 40_000,
			maxRecentGapMs: 30_000,
		});
		expect(rapid.effectiveMessageTtlMs).toBe(5 * 60 * 1000);

		const slow = optimizeAnthropicPayload(structuredClone(base), {
			ttlMode: "auto",
			observedCachedTokens: 40_000,
			maxRecentGapMs: 3.5 * 60 * 1000,
		});
		expect(slow.effectiveMessageTtlMs).toBe(60 * 60 * 1000);
	});

	it("isolates per-session drift/compaction forensics and renders tier breakdown in stats ledger", () => {
		const telemetry = new PiBlackTelemetry();
		const now = 1_800_000_000_000;
		telemetry.recordResponse(200, new Headers(), now, "sess-1");
		telemetry.recordUsage({ input: 100, cacheWrite: 20_000 }, now, "sess-1");
		telemetry.recordCompaction("sess-2");

		// Compaction on sess-2 must NOT misclassify a cache miss on sess-1.
		telemetry.recordResponse(200, new Headers(), now + 10_000, "sess-1");
		const miss1 = telemetry.recordUsage(
			{ input: 100, cacheRead: 0, cacheWrite: 20_000 },
			now + 10_000,
			"sess-1",
		);
		expect(miss1?.reason).toBe("server-evicted");

		const formatted = formatStatsLedger(
			{
				version: 1,
				days: {
					"2026-12-04": {
						requests: 10,
						inputTokens: 1_000,
						cacheReadTokens: 50_000,
						cacheWrite5mTokens: 4_000,
						cacheWrite1hTokens: 2_000,
						tokensSaved: 3_000,
						missForensics: {
							"ttl-expired": 0,
							"prefix-drift": 0,
							"mcp-tools-changed": 0,
							compaction: 0,
							"server-evicted": 0,
						},
					},
				},
			},
			Date.UTC(2026, 11, 4, 12, 0, 0),
		);
		expect(formatted).toContain("tiers: read 50,000 · 5m-write 4,000 · 1h-write 2,000 · input 1,000");
	});
});
