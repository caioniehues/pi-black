import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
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
	estimatePayloadTokens,
	optimizeAnthropicPayload,
} from "../src/cache-optimizer.ts";
import {
	CACHE_TTL_ENTRY_TYPE,
	currentCacheTtl,
	registerCacheTtl,
	setCacheTtl,
} from "../src/cache-ttl.ts";
import {
	createClaudeCodeFetch,
	LEGACY_PI_OAUTH_SYSTEM_PROMPT,
	mergeClaudeCodeOptions,
	readServerCompactionState,
	SERVER_COMPACTION_ENTRY_TYPE,
	ServerCompactionStore,
	transformClaudeCodePayload,
} from "../src/claude-code-protocol.ts";
import {
	FILES_API_ENTRY_TYPE,
	FilesApiImageOffloader,
	readFilesApiState,
	resolveFilesApiImagesEnabled,
} from "../src/files-api.ts";
import {
	applyPersistedMicrocompact,
	evaluateWarmBreakeven,
	microcompactMessages,
	registerMicrocompact,
} from "../src/microcompact.ts";
import {
	assertPrefixPreserved,
	buildSummaryPayload,
	loadPrefixCacheConfig,
	registerAnthropicPrefixCacheCompaction,
	SUMMARY_PROMPT,
	serializeStoredCapture,
} from "../src/prefix-cache.ts";
import { PrefixStabilizer } from "../src/prefix-stabilizer.ts";
import {
	applySavedSettingsToEnv,
	formatSettingsSummary,
	resetSavedSettings,
	updateSavedSetting,
} from "../src/settings.ts";
import { formatStatsLedger } from "../src/stats-ledger.ts";
import { auditAnthropicPayload, PiBlackTelemetry } from "../src/telemetry.ts";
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

	it("replays server compaction blocks on tool-only and multi-text assistant replies", () => {
		const store = new ServerCompactionStore();
		const observe = store.createStreamEventObserver("s1", () => 0);
		observe({
			type: "content_block_start",
			index: 0,
			content_block: { type: "compaction", content: "" },
		});
		observe({
			type: "content_block_delta",
			index: 0,
			delta: { type: "compaction_delta", content: "SUM1" },
		});
		observe({
			type: "content_block_start",
			index: 1,
			content_block: { type: "tool_use", id: "toolu_123", name: "Read" },
		});
		observe({ type: "message_stop" });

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

	it("reset-all clears the legacy top-level prefixCacheCompaction fallback", () => {
		const tmp = mkdtempSync(join(tmpdir(), "pi-black-settings-"));
		const cfg = join(tmp, "pi-black.json");
		try {
			writeFileSync(
				cfg,
				JSON.stringify({
					settings: { cacheTtl: "1h" },
					prefixCacheCompaction: { enabled: false },
				}),
			);
			resetSavedSettings(undefined, cfg, {});
			const summary = formatSettingsSummary(cfg, {});
			expect(summary).not.toContain("prefixCacheCompaction: off [saved]");
			expect(summary).toContain("prefixCacheCompaction: on");
			expect(
				JSON.parse(readFileSync(cfg, "utf8")).prefixCacheCompaction,
			).toBeUndefined();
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
		if (!valueRes) return;
		expect(valueRes.clearedToolCallIds).toEqual(["t2"]);

		const evalRes = evaluateWarmBreakeven(msgs, valueRes, {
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
						prefixBindingMismatches: 0,
						thinkingBlocksDropped: 0,
						missForensics: {
							"ttl-expired": 0,
							"prefix-drift": 0,
							"mcp-tools-changed": 0,
							compaction: 0,
							microcompact: 0,
							"server-evicted": 0,
						},
					},
				},
			},
			Date.UTC(2026, 11, 4, 12, 0, 0),
		);
		expect(formatted).toContain("tiers: read 50,000 · 5m-write 4,000 · 1h-write 2,000 · input 1,000");
	});

	it("attaches server compaction to the compacted assistant turn instead of an older identical reply", () => {
		// With ordinal: turn 0 ("Done."), turn 1 compacted ("Done."), turn 2 ("Done.")
		const storeWithOrd = new ServerCompactionStore();
		storeWithOrd.record("s-ord", "SUM_TURN_1", "Done.", 1);
		const msgs = [
			{ role: "assistant", content: [{ type: "text", text: "Done." }] },
			{ role: "assistant", content: [{ type: "text", text: "Done." }] },
			{ role: "assistant", content: [{ type: "text", text: "Done." }] },
		];
		const outOrd = storeWithOrd.injectCompactionBlocks("s-ord", msgs) as Array<{
			content: Array<{ type: string; content?: string }>;
		}>;
		expect(outOrd[0].content).toHaveLength(1);
		expect(outOrd[1].content[0]).toEqual({
			type: "compaction",
			content: "SUM_TURN_1",
		});
		expect(outOrd[2].content).toHaveLength(1);

		// Fallback without ordinal: scans newest assistant reply backwards (never corrupts Turn 0).
		const storeNoOrd = new ServerCompactionStore();
		storeNoOrd.record("s-back", "SUM_LATEST", "Done.");
		const outBack = storeNoOrd.injectCompactionBlocks("s-back", [
			{ role: "assistant", content: [{ type: "text", text: "Done." }] },
			{ role: "assistant", content: [{ type: "text", text: "Done." }] },
		]) as Array<{ content: Array<{ type: string; content?: string }> }>;
		expect(outBack[0].content).toHaveLength(1);
		expect(outBack[1].content[0]).toEqual({
			type: "compaction",
			content: "SUM_LATEST",
		});
	});

	it("reuses parent Files API file_ids across /fork, evicts on generic 404, and respects AbortSignal", async () => {
		const offloader = new FilesApiImageOffloader(8);
		const uploadSignals: Array<AbortSignal | undefined> = [];
		const fetchMock = vi
			.fn(async (_input: string | URL | Request, init?: RequestInit) => {
				uploadSignals.push(init?.signal ?? undefined);
				return new Response(JSON.stringify({ id: "file_parent_1" }), {
					status: 200,
				});
			});
		const imgBody = JSON.stringify({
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
								data: "D".repeat(64),
							},
						},
					],
				},
			],
		});
		const headers = new Headers({ authorization: "Bearer sk-ant-oat-1" });

		// Parent session uploads once and persists state.
		const parentRes = await offloader.offloadPayloadImages(
			imgBody,
			"https://api.anthropic.com/v1/messages",
			headers,
			fetchMock,
			"parent-session",
		);
		expect(parentRes.offloadedFileIds).toEqual(["file_parent_1"]);
		const persisted = readFilesApiState([
			{
				type: "custom",
				customType: FILES_API_ENTRY_TYPE,
				data: offloader.consumeDirtyState("parent-session"),
			},
		]);

		// Forked session has a NEW sessionId and inherits parent branch entries -> 0 re-uploads!
		const forkedOffloader = new FilesApiImageOffloader(8);
		forkedOffloader.restoreState("forked-session", persisted);
		const forkRes = await forkedOffloader.offloadPayloadImages(
			imgBody,
			"https://api.anthropic.com/v1/messages",
			headers,
			fetchMock,
			"forked-session",
		);
		expect(forkRes.offloadedFileIds).toEqual(["file_parent_1"]);
		expect(fetchMock).toHaveBeenCalledTimes(1);

		// Generic 404 ("File not found", without repeating file_id) still evicts so retry re-uploads.
		let msgAttempt = 0;
		let uploads = 0;
		const generic404Fetch = vi.fn(
			async (input: string | URL | Request, _init?: RequestInit) => {
				const url = typeof input === "string" ? input : input.toString();
				if (url.endsWith("/v1/files")) {
					uploads++;
					return new Response(JSON.stringify({ id: `file_reup_${uploads}` }), {
						status: 200,
					});
				}
				msgAttempt++;
				if (msgAttempt === 1) {
					return new Response(
						JSON.stringify({ error: { message: "File not found" } }),
						{ status: 404 },
					);
				}
				return new Response(JSON.stringify({ ok: true }), { status: 200 });
			},
		);
		const wrapped = createClaudeCodeFetch(generic404Fetch, {
			sessionId: "forked-session",
			filesApiImages: true,
			filesOffloader: forkedOffloader,
		});
		const r1 = await wrapped("https://api.anthropic.com/v1/messages", {
			method: "POST",
			headers: { authorization: "Bearer sk-ant-oat-1" },
			body: imgBody,
		});
		expect(r1.status).toBe(404);
		const r2 = await wrapped("https://api.anthropic.com/v1/messages", {
			method: "POST",
			headers: { authorization: "Bearer sk-ant-oat-1" },
			body: imgBody,
		});
		expect(r2.status).toBe(200);
		expect(uploads).toBe(1);

		// Already-aborted signal skips upload completely.
		const ac = new AbortController();
		ac.abort();
		const freshOffloader = new FilesApiImageOffloader(8);
		const abortedFetch = vi.fn();
		const abortedRes = await freshOffloader.offloadPayloadImages(
			imgBody,
			"https://api.anthropic.com/v1/messages",
			headers,
			abortedFetch,
			"aborted-sess",
			ac.signal,
		);
		expect(abortedRes.offloadedCount).toBe(0);
		expect(abortedFetch).not.toHaveBeenCalled();
	});

	it("prioritizes text tombstones over evictImages in applyPersistedMicrocompact", () => {
		const rawMessages = [
			{
				role: "toolResult",
				toolCallId: "cm-both",
				content: [
					{ type: "text", text: "X".repeat(20_000) },
					{ type: "image", mimeType: "image/png", data: "AAAA".repeat(100) },
				],
			},
		];
		const cleared = new Map([
			[
				"cm-both",
				{
					evictImages: true,
					tombstone: "[Tool output cleared — codemode, 20,000 chars]",
				},
			],
		]);
		const replayed = applyPersistedMicrocompact(rawMessages, cleared);
		expect(replayed.applied).toBe(1);
		expect(replayed.messages[0].content).toEqual([
			{ type: "text", text: "[Tool output cleared — codemode, 20,000 chars]" },
		]);
	});

	it("strips metadata from stored captures and writes capture files with 0600 permissions", () => {
		const serialized = serializeStoredCapture("sess-sec", {
			modelKey: "anthropic|https://api.anthropic.com|claude-opus-5-5",
			payload: {
				model: "claude-opus-5-5",
				metadata: { user_id: '{"device_id":"secret"}' },
				authorization: "Bearer secret",
				messages: [{ role: "user", content: "hi" }],
			},
		});
		const parsed = JSON.parse(serialized) as {
			payload: Record<string, unknown>;
		};
		expect(parsed.payload.metadata).toBeUndefined();
		expect(parsed.payload.authorization).toBeUndefined();

		const tmp = mkdtempSync(join(tmpdir(), "pi-black-perm-"));
		try {
			const handlers = new Map<string, (...args: unknown[]) => unknown>();
			const fakePi = {
				on: (name: string, fn: (...args: unknown[]) => unknown) => {
					handlers.set(name, fn);
				},
			} as unknown as ExtensionAPI;
			registerAnthropicPrefixCacheCompaction(fakePi, undefined, {
				PI_CODING_AGENT_DIR: tmp,
			});
			const ctx = {
				cwd: tmp,
				model: {
					provider: "anthropic",
					api: "anthropic-messages",
					baseUrl: "https://api.anthropic.com",
					id: "claude-opus-5-5",
				},
				sessionManager: {
					getSessionId: () => "perm-sess",
					getLeafId: () => "leaf-1",
				},
			};
			handlers.get("before_provider_request")?.(
				{
					payload: {
						model: "claude-opus-5-5",
						metadata: { user_id: "should-be-stripped" },
						messages: [{ role: "user", content: "hello" }],
					},
				},
				ctx,
			);
			handlers.get("session_shutdown")?.({}, ctx);

			const capturePath = join(tmp, "cache", "pi-black", "perm-sess.json");
			expect(existsSync(capturePath)).toBe(true);
			if (process.platform !== "win32") {
				expect(statSync(capturePath).mode & 0o777).toBe(0o600);
			}
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("restores baseline TTL on session_shutdown/session_tree and syncs PI_CACHE_RETENTION from settings", () => {
		const env: NodeJS.ProcessEnv = {};
		const handlers = new Map<string, (...args: unknown[]) => unknown>();
		const fakePi = {
			on: (name: string, fn: (...args: unknown[]) => unknown) => {
				handlers.set(name, fn);
			},
		} as unknown as ExtensionAPI;

		registerCacheTtl(fakePi, env);
		setCacheTtl("1h", env);
		expect(env.PI_BLACK_CACHE_TTL).toBe("1h");
		expect(env.PI_CACHE_RETENTION).toBe("long");

		// Switching to an earlier branch without a TTL entry restores baseline (5m).
		handlers.get("session_tree")?.(
			{},
			{ hasUI: false, sessionManager: { getBranch: () => [] } },
		);
		expect(env.PI_BLACK_CACHE_TTL).toBeUndefined();
		expect(env.PI_CACHE_RETENTION).toBeUndefined();
		expect(currentCacheTtl(env)).toBe("5m");

		// Session override on branch A does not leak after session_shutdown into session B.
		handlers.get("session_start")?.(
			{},
			{
				hasUI: false,
				sessionManager: {
					getBranch: () => [
						{ type: "custom", customType: CACHE_TTL_ENTRY_TYPE, data: { ttl: "1h" } },
					],
				},
			},
		);
		expect(env.PI_CACHE_RETENTION).toBe("long");
		handlers.get("session_shutdown")?.({}, {});
		expect(env.PI_BLACK_CACHE_TTL).toBeUndefined();
		expect(env.PI_CACHE_RETENTION).toBeUndefined();

		// Saved cacheTtl setting syncs PI_CACHE_RETENTION both on update and startup.
		const dir = mkdtempSync(join(tmpdir(), "pi-black-ttl-set-"));
		try {
			const cfg = join(dir, "pi-black.json");
			const liveEnv: NodeJS.ProcessEnv = {};
			const upd = updateSavedSetting("cacheTtl", "1h", cfg, liveEnv);
			expect(upd.ok).toBe(true);
			expect(liveEnv.PI_BLACK_CACHE_TTL).toBe("1h");
			expect(liveEnv.PI_CACHE_RETENTION).toBe("long");

			const freshEnv: NodeJS.ProcessEnv = {};
			applySavedSettingsToEnv(cfg, freshEnv);
			expect(freshEnv.PI_BLACK_CACHE_TTL).toBe("1h");
			expect(freshEnv.PI_CACHE_RETENTION).toBe("long");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("uses vision token estimation for base64 screenshots in auto TTL and payload audit", () => {
		const buf = Buffer.alloc(150_000);
		buf[0] = 0x89;
		buf[1] = 0x50;
		buf[2] = 0x4e;
		buf[3] = 0x47;
		buf.writeUInt32BE(1160, 16);
		buf.writeUInt32BE(720, 20);
		const bigPng = buf.toString("base64"); // ~200 KB base64 (~50k chars/4 if naive, ~1,114 vision tok)

		const payload = {
			model: "claude-opus-5-5",
			system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral" } }],
			messages: [
				{
					role: "user",
					content: [
						{
							type: "tool_result",
							tool_use_id: "t1",
							content: [
								{
									type: "image",
									source: {
										type: "base64",
										media_type: "image/png",
										data: bigPng,
									},
								},
							],
							cache_control: { type: "ephemeral" },
						},
					],
				},
			],
		};

		expect(estimatePayloadTokens(payload)).toBeLessThan(3_000);
		const audit = auditAnthropicPayload(payload);
		expect(audit.toolResultTokens).toBeLessThan(3_000);

		const opt = optimizeAnthropicPayload(structuredClone(payload), {
			ttlMode: "auto",
			autoTtlThresholdTokens: 25_000,
		});
		expect(opt.effectiveMessageTtlMs).toBe(5 * 60 * 1000);
	});

	it("merges a second system update on the same user message index instead of dropping it", () => {
		const stabilizer = new PrefixStabilizer();
		const baseLines = Array.from({ length: 20 }, (_, i) => `Rule ${i + 1}`).join("\n");
		const u1 = { role: "user", content: "first" };
		const a1 = { role: "assistant", content: "ok" };
		const u2 = { role: "user", content: "second" };

		stabilizer.stabilize("s-retry", {
			system: [{ type: "text", text: baseLines }],
			messages: [u1],
		});
		const firstAttempt = stabilizer.stabilize("s-retry", {
			system: [{ type: "text", text: `${baseLines}\nBranch: feat-a` }],
			messages: [u1, a1, u2],
		});
		expect((firstAttempt.payload.messages as Array<{ content: string }>)[2].content).toContain(
			"Branch: feat-a",
		);

		// Retry on same targetIdx=2 with a second dynamic line added.
		const retryAttempt = stabilizer.stabilize("s-retry", {
			system: [
				{ type: "text", text: `${baseLines}\nBranch: feat-a\nStatus: dirty` },
			],
			messages: [u1, a1, u2],
		});
		const retryText = (retryAttempt.payload.messages as Array<{ content: string }>)[2]
			.content;
		expect(retryText).toContain("Branch: feat-a");
		expect(retryText).toContain("Status: dirty");
	});

	it("does not mutate caller message content arrays when placing a quantized anchor", () => {
		const messages = Array.from({ length: 12 }, (_, i) => ({
			role: i % 2 === 0 ? "user" : "assistant",
			content: [
				{
					type: "text",
					text: `msg ${i}`,
					...(i === 11 ? { cache_control: { type: "ephemeral" } } : {}),
				},
			],
		}));
		const originalAnchorContent = messages[7].content;
		const input = {
			model: "claude-opus-5-5",
			system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral" } }],
			messages,
		};
		const opt = optimizeAnthropicPayload(input, { ttlMode: "5m" });
		expect(
			(opt.payload.messages as Array<{ content: Array<{ cache_control?: unknown }> }>)[7]
				.content[0].cache_control,
		).toBeDefined();
		expect(originalAnchorContent[0]).not.toHaveProperty("cache_control");
	});

	it("respects the 40k default warm microcompact floor when PI_BLACK_WARM_MIN_RECLAIM_TOKENS is unset", () => {
		const handlers = new Map<string, (...args: unknown[]) => unknown>();
		const fakePi = {
			on: (name: string, fn: (...args: unknown[]) => unknown) => {
				handlers.set(name, fn);
			},
		} as unknown as ExtensionAPI;
		const telemetry = new PiBlackTelemetry();
		const now = 5_000_000;
		registerMicrocompact(
			fakePi,
			telemetry,
			{ PI_BLACK_MICROCOMPACT: "1", PI_BLACK_WARM_MICROCOMPACT: "1" },
			() => now,
		);
		telemetry.recordResponse(200, new Headers(), now - 5_000, "warm-40k");
		const ctx = {
			model: { api: "anthropic-messages" },
			sessionManager: { getSessionId: () => "warm-40k", getBranch: () => [] },
		};
		// ~12k reclaimable tokens (< 40k default floor) must NOT trigger warm sweep.
		const msgs = Array.from({ length: 6 }, (_, i) => ({
			role: "toolResult",
			toolCallId: `w_${i}`,
			toolName: "bash",
			content: [{ type: "text", text: "Z".repeat(24_000) }],
		}));
		expect(handlers.get("context")?.({ type: "context", messages: msgs }, ctx)).toBeUndefined();
	});

	it("lets project .pi/pi-black.json override global settings.prefixCacheCompaction", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-black-prec-"));
		try {
			const agentDir = join(root, "agent");
			const projectDir = join(root, "project");
			mkdirSync(agentDir, { recursive: true });
			mkdirSync(join(projectDir, ".pi"), { recursive: true });

			const globalCfg = join(agentDir, "pi-black.json");
			const env: NodeJS.ProcessEnv = { PI_CODING_AGENT_DIR: agentDir };
			updateSavedSetting("prefixCacheCompaction", true, globalCfg, env);
			applySavedSettingsToEnv(globalCfg, env);
			// Global settings must NOT pollute env over project config.
			expect(env.PI_BLACK_PREFIX_CACHE_COMPACTION).toBeUndefined();

			writeFileSync(
				join(projectDir, ".pi", "pi-black.json"),
				JSON.stringify({ prefixCacheCompaction: { enabled: false } }),
			);
			expect(loadPrefixCacheConfig(projectDir, env).enabled).toBe(false);

			// Legacy top-level prefixCacheCompaction is reflected in formatSettingsSummary.
			const legacyCfg = join(root, "legacy.json");
			writeFileSync(
				legacyCfg,
				JSON.stringify({ prefixCacheCompaction: { enabled: false } }),
			);
			expect(formatSettingsSummary(legacyCfg, {})).toContain(
				"prefixCacheCompaction: off [saved]",
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("keeps trailing mid-convo system effort marker after SUMMARY_PROMPT in buildSummaryPayload", () => {
		const captured = {
			model: "claude-opus-5-5",
			system: [{ type: "text", text: "sys" }],
			output_config: { effort: "low" },
			messages: [
				{ role: "user", content: [{ type: "text", text: "solve it", cache_control: { type: "ephemeral" } }] },
				{ role: "system", content: [], output_config: { effort: "high" } },
			],
		};
		const body = buildSummaryPayload(captured, 8_000);
		const msgs = body.messages as Array<{ role: string; output_config?: { effort: string } }>;
		expect(msgs).toHaveLength(3);
		expect(msgs[0].role).toBe("user");
		expect(msgs[1].role).toBe("user");
		expect(msgs[2]).toEqual({
			role: "system",
			content: [],
			output_config: { effort: "high" },
		});
		expect(() => assertPrefixPreserved(captured, body, 1)).not.toThrow();
	});

	it("maps Claude Code 2.1.336 tool names on the wire in transformClaudeCodePayload", async () => {
		const out = await transformClaudeCodePayload(
			{
				model: "claude-opus-5-5",
				tools: [
					{ name: "agent", description: "spawn", input_schema: { type: "object" } },
					{ name: "toolsearch", description: "search", input_schema: { type: "object" } },
					{ name: "workflow", description: "wf", input_schema: { type: "object" } },
					{ name: "custom_tool", description: "custom", input_schema: { type: "object" } },
				],
				tool_choice: { type: "tool", name: "agent" },
				messages: [
					{ role: "user", content: "run agent" },
					{
						role: "assistant",
						content: [
							{ type: "tool_use", id: "tu_1", name: "schedulewakeup", input: {} },
						],
					},
					{
						role: "system",
						content: [
							{
								type: "tool_addition",
								tool: {
									type: "tool_definition",
									definition: { name: "listagents", input_schema: {} },
								},
							},
							{
								type: "tool_removal",
								tool: { type: "tool_reference", name: "reportfindings" },
							},
						],
					},
				],
			},
			{ messages: [] },
			"sess-tools",
			undefined,
		);
		expect((out.tools as Array<{ name: string }>).map((t) => t.name)).toEqual([
			"Agent",
			"ToolSearch",
			"Workflow",
			"custom_tool",
		]);
		expect(out.tool_choice).toEqual({ type: "tool", name: "Agent" });
		const msgs = out.messages as Array<{ content: Array<Record<string, unknown>> }>;
		expect(msgs[1].content[0].name).toBe("ScheduleWakeup");
		expect(
			(msgs[2].content[0].tool as { definition: { name: string } }).definition.name,
		).toBe("ListAgents");
		expect((msgs[2].content[1].tool as { name: string }).name).toBe("ReportFindings");
	});

	it("captures server compaction synchronously via mergeClaudeCodeOptions.onProviderStreamEvent with exact assistant ordinal", async () => {
		const merged = mergeClaudeCodeOptions<StreamOptions>(
			{ sessionId: "sess-stream-evt" },
			{ messages: [{ role: "user", content: "hello world test prompt", timestamp: 1 }] },
			undefined,
		);
		process.env.PI_BLACK_CONTEXT_MANAGEMENT = "compact";
		try {
			await merged.onPayload?.(
				{
					model: "claude-opus-5-5",
					thinking: { type: "adaptive" },
					messages: [
						{ role: "user", content: "turn 1" },
						{ role: "assistant", content: [{ type: "text", text: "Done." }] },
						{ role: "user", content: "turn 2" },
					],
				},
				{} as never,
			);
			await merged.onProviderStreamEvent?.(
				{
					type: "content_block_start",
					index: 0,
					content_block: { type: "compaction", content: "" },
				},
				{} as never,
			);
			await merged.onProviderStreamEvent?.(
				{
					type: "content_block_delta",
					index: 0,
					delta: { type: "compaction_delta", content: "COMPACT_TURN_2" },
				},
				{} as never,
			);
			await merged.onProviderStreamEvent?.(
				{
					type: "content_block_delta",
					index: 1,
					delta: { type: "text_delta", text: "   \n\nDone." },
				},
				{} as never,
			);
			await merged.onProviderStreamEvent?.({ type: "message_stop" }, {} as never);

			// Re-run onPayload for Turn 3 -> compaction block attaches ONLY to assistant ordinal 1 (not ordinal 0)!
			const turn3 = (await merged.onPayload?.(
				{
					model: "claude-opus-5-5",
					thinking: { type: "adaptive" },
					messages: [
						{ role: "user", content: "turn 1" },
						{ role: "assistant", content: [{ type: "text", text: "Done." }] },
						{ role: "user", content: "turn 2" },
						{ role: "assistant", content: [{ type: "text", text: "Done." }] },
						{ role: "user", content: "turn 3" },
					],
				},
				{} as never,
			)) as { messages: Array<{ content: Array<{ type: string; content?: string }> }> };
			expect(turn3.messages[1].content).toHaveLength(1);
			expect(turn3.messages[3].content[0]).toEqual({
				type: "compaction",
				content: "COMPACT_TURN_2",
			});
		} finally {
			delete process.env.PI_BLACK_CONTEXT_MANAGEMENT;
		}
	});

	it("clears telemetry drift history on resetBranchState so /tree switches do not fire false drift alerts", () => {
		const telemetry = new PiBlackTelemetry();
		telemetry.recordPayload("tree-sess", {
			model: "claude-opus-5-5",
			system: [{ type: "text", text: "sys" }],
			messages: [
				{ role: "user", content: "branch A turn 1" },
				{ role: "assistant", content: "branch A reply 1" },
			],
		});
		telemetry.resetBranchState("tree-sess");
		telemetry.recordPayload("tree-sess", {
			model: "claude-opus-5-5",
			system: [{ type: "text", text: "sys" }],
			messages: [
				{ role: "user", content: "branch B turn 1" },
				{ role: "assistant", content: "branch B reply 1" },
			],
		});
		expect(telemetry.consumePendingDriftAlert("tree-sess")).toBeUndefined();
		expect(telemetry.snapshot().driftEvents).toBe(0);
	});
});
