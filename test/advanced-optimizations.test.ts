import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import piBlack from "../extensions/pi-black.ts";
import {
	canonicalizeJsonKeys,
	canonicalizeTools,
	optimizeAnthropicPayload,
} from "../src/cache-optimizer.ts";
import {
	createClaudeCodeFetch,
	wrapSseResponseWithIdleTimeout,
} from "../src/claude-code-protocol.ts";
import {
	microcompactMessages,
	registerMicrocompact,
	spillOversizedToolResult,
} from "../src/microcompact.ts";
import { PrefixStabilizer } from "../src/prefix-stabilizer.ts";
import {
	formatStatsLedger,
	readStatsLedger,
	recordStatsLedgerDelta,
} from "../src/stats-ledger.ts";
import {
	PiBlackTelemetry,
	readWarmthState,
	WARMTH_ENTRY_TYPE,
} from "../src/telemetry.ts";

describe("PrefixStabilizer (system-prompt volatility quarantine)", () => {
	it("pins Turn 1 system blocks and quarantines small mid-session mutations into trailing user <system-update>", () => {
		const stabilizer = new PrefixStabilizer();
		const baseLines = Array.from(
			{ length: 20 },
			(_, i) => `Static instruction line ${i}`,
		).join("\n");

		const turn1 = stabilizer.stabilize("s1", {
			system: [
				{
					type: "text",
					text: "x-anthropic-billing-header: cc_version=2.1.336.b06; cc_entrypoint=cli; cch=00000;",
				},
				{
					type: "text",
					text: "You are a Claude agent, built on Anthropic's Claude Agent SDK.",
				},
				{
					type: "text",
					text: `${baseLines}\nClock: 18:00:00`,
					cache_control: { type: "ephemeral" },
				},
			],
			messages: [{ role: "user", content: "Turn 1" }],
		});
		expect(turn1.quarantined).toBe(false);

		// Turn 2: dynamic extension changes Clock line -> quarantined!
		const turn2 = stabilizer.stabilize("s1", {
			system: [
				{
					type: "text",
					text: "x-anthropic-billing-header: cc_version=2.1.336.b06; cc_entrypoint=cli; cch=00000;",
				},
				{
					type: "text",
					text: "You are a Claude agent, built on Anthropic's Claude Agent SDK.",
				},
				{
					type: "text",
					text: `${baseLines}\nClock: 18:01:00`,
					cache_control: { type: "ephemeral" },
				},
			],
			messages: [
				{ role: "user", content: "Turn 1" },
				{
					role: "user",
					content: [
						{
							type: "text",
							text: "Turn 2",
							cache_control: { type: "ephemeral" },
						},
					],
				},
			],
		});
		expect(turn2.quarantined).toBe(true);
		expect(turn2.deltaLines).toBe(1);
		// System block stayed byte-identical to Turn 1!
		expect(
			(turn2.payload.system as Array<{ text: string }>)[2].text,
		).toContain("Clock: 18:00:00");
		// Trailing user message received <system-update> and preserved cache_control on newest block.
		const lastUserContent = (
			turn2.payload.messages as Array<{
				content: Array<{ text: string; cache_control?: unknown }>;
			}>
		)[1].content;
		expect(lastUserContent[0].cache_control).toBeUndefined();
		expect(lastUserContent[1].text).toBe(
			"<system-update>\nClock: 18:01:00\n</system-update>",
		);
		expect(lastUserContent[1].cache_control).toEqual({ type: "ephemeral" });
	});

	it("resets the pin instead of quarantining on intentional full system prompt replacements (>40% diff)", () => {
		const stabilizer = new PrefixStabilizer();
		stabilizer.stabilize("s2", {
			system: [{ type: "text", text: "Line A\nLine B\nLine C" }],
			messages: [{ role: "user", content: "hi" }],
		});
		const replaced = stabilizer.stabilize("s2", {
			system: [
				{ type: "text", text: "Completely new system prompt\nDifferent role\nNew rules" },
			],
			messages: [{ role: "user", content: "next" }],
		});
		expect(replaced.quarantined).toBe(false);
		expect((replaced.payload.system as Array<{ text: string }>)[0].text).toBe(
			"Completely new system prompt\nDifferent role\nNew rules",
		);
	});
});

describe("recursive tool JSON schema canonicalization and warm-ping pinning", () => {
	it("sorts nested object keys inside tool input_schema while keeping array order intact", () => {
		const schemaA = {
			required: ["z", "a"],
			type: "object",
			properties: {
				z: { type: "string", enum: ["second", "first"] },
				a: { type: "number" },
			},
		};
		const schemaB = {
			type: "object",
			properties: {
				a: { type: "number" },
				z: { enum: ["second", "first"], type: "string" },
			},
			required: ["z", "a"],
		};
		expect(JSON.stringify(canonicalizeJsonKeys(schemaA))).toBe(
			JSON.stringify(canonicalizeJsonKeys(schemaB)),
		);

		const p1: Record<string, unknown> = {
			tools: [{ name: "Foo", input_schema: schemaA }],
		};
		const p2: Record<string, unknown> = {
			tools: [{ name: "Foo", input_schema: schemaB }],
		};
		canonicalizeTools(p1);
		canonicalizeTools(p2);
		expect(JSON.stringify(p1.tools)).toBe(JSON.stringify(p2.tools));
		// Array order inside required/enum was NOT altered.
		const sortedSchema = (
			p1.tools as Array<{ input_schema: { required: string[] } }>
		)[0].input_schema;
		expect(sortedSchema.required).toEqual(["z", "a"]);
	});

	it("pins previous TTL and effort on max_tokens=1 warm pings so warm pings never cause cache writes", () => {
		const warmPing = optimizeAnthropicPayload(
			{
				max_tokens: 1,
				system: [
					{
						type: "text",
						text: "sys",
						cache_control: { type: "ephemeral" },
					},
				],
				messages: [
					{
						role: "user",
						content: [
							{
								type: "text",
								text: "hello",
								cache_control: { type: "ephemeral" },
							},
						],
					},
					{ role: "system", content: [], output_config: { effort: "high" } },
				],
				betas: ["oauth-2025-04-20"],
			},
			{
				// Even though auto mode + 85% utilization would normally promote/downgrade,
				// warmPingPin locks exact previous values!
				ttlMode: "auto",
				observedCachedTokens: 50_000,
				fiveHourUtilization: 0.9,
				warmPingPin: {
					prefixTtl: "1h",
					messageTtl: "5m",
					trailingEffort: "high",
				},
			},
		);

		expect(warmPing.effectiveMessageTtlMs).toBe(5 * 60 * 1000);
		expect(warmPing.effortDowngraded).toBe(false);
		expect(
			(
				warmPing.payload.messages as Array<{
					content: Array<{ cache_control?: unknown }>;
				}>
			)[0].content[0].cache_control,
		).toEqual({ type: "ephemeral" });
		expect(
			(
				warmPing.payload.messages as Array<{
					output_config?: { effort?: string };
				}>
			)[1].output_config?.effort,
		).toBe("high");
	});
});

describe("duplicate read short-circuiting and cold-cache screenshot eviction", () => {
	it("collapses byte-identical duplicate reads while keeping changed reads and invalidated reads verbatim", () => {
		const handlers = new Map<string, (...args: unknown[]) => unknown>();
		const telemetry = new PiBlackTelemetry();
		const fakePi = {
			on: (name: string, fn: (...args: unknown[]) => unknown) => {
				handlers.set(name, fn);
			},
		} as unknown as ExtensionAPI;

		const controller = registerMicrocompact(fakePi, telemetry, {});
		const ctx = {
			model: { api: "anthropic-messages" },
			sessionManager: { getSessionId: () => "dedup-sess" },
		};
		const fileContent = Array.from({ length: 40 }, (_, i) => `line ${i}`).join(
			"\n",
		);

		// First read: stored and returned untouched.
		handlers.get("tool_call")?.({
			toolCallId: "rc1",
			toolName: "read",
			input: { path: "src/foo.ts" },
		});
		expect(
			handlers.get("tool_result")?.(
				{
					toolCallId: "rc1",
					toolName: "read",
					content: [{ type: "text", text: fileContent }],
				},
				ctx,
			),
		).toBeUndefined();

		// Second identical read: short-circuited!
		handlers.get("tool_call")?.({
			toolCallId: "rc2",
			toolName: "read",
			input: { path: "src/foo.ts" },
		});
		const dup = handlers.get("tool_result")?.(
			{
				toolCallId: "rc2",
				toolName: "read",
				content: [{ type: "text", text: fileContent }],
			},
			ctx,
		) as { content: Array<{ text: string }> };
		expect(dup.content[0].text).toContain("Unchanged — byte-identical");
		expect(telemetry.snapshot().duplicateReadsCollapsed).toBe(1);

		// Third read after file changed on disk: returned verbatim!
		handlers.get("tool_call")?.({
			toolCallId: "rc3",
			toolName: "read",
			input: { path: "src/foo.ts" },
		});
		expect(
			handlers.get("tool_result")?.(
				{
					toolCallId: "rc3",
					toolName: "read",
					content: [{ type: "text", text: `${fileContent}\n// edited` }],
				},
				ctx,
			),
		).toBeUndefined();

		// After session compaction reset, re-reading returns full content again.
		controller.resetSession("dedup-sess");
		handlers.get("tool_call")?.({
			toolCallId: "rc4",
			toolName: "read",
			input: { path: "src/foo.ts" },
		});
		expect(
			handlers.get("tool_result")?.(
				{
					toolCallId: "rc4",
					toolName: "read",
					content: [{ type: "text", text: `${fileContent}\n// edited` }],
				},
				ctx,
			),
		).toBeUndefined();
	});

	it("evicts older tool-generated images on cold cache while keeping the 2 newest images intact", () => {
		const fakeImg = "A".repeat(40_000);
		const messages = [
			{
				role: "toolResult",
				toolCallId: "img1",
				toolName: "screenshot",
				content: [{ type: "image", mimeType: "image/png", data: fakeImg }],
			},
			{
				role: "toolResult",
				toolCallId: "img2",
				toolName: "screenshot",
				content: [{ type: "image", mimeType: "image/png", data: fakeImg }],
			},
			{
				role: "toolResult",
				toolCallId: "img3",
				toolName: "screenshot",
				content: [{ type: "image", mimeType: "image/png", data: fakeImg }],
			},
		];

		const res = microcompactMessages(messages, {
			evictColdImages: true,
			keepRecentImages: 2,
		});
		expect(res).toBeDefined();
		expect(res?.imagesEvicted).toBe(1);
		expect(res?.imageBytesSaved).toBeGreaterThan(25_000);
		expect(
			(res?.messages[0].content as Array<{ type: string; text?: string }>)[0]
				.type,
		).toBe("text");
		expect(
			(res?.messages[1].content as Array<{ type: string }>)[0].type,
		).toBe("image");
		expect(
			(res?.messages[2].content as Array<{ type: string }>)[0].type,
		).toBe("image");
	});
});

describe("x-stainless-retry-count parity and SSE zombie-stream watchdog", () => {
	it("increments x-stainless-retry-count on retries within a single stream fetch", async () => {
		const body = JSON.stringify({
			model: "claude-opus-5-5",
			messages: [],
			max_tokens: 1,
			stream: true,
			system: [
				{
					type: "text",
					text: "x-anthropic-billing-header: cc_version=2.1.336.b06; cc_entrypoint=cli; cch=00000;",
				},
			],
		});
		const seenRetryCounts: Array<string | null> = [];
		const transport = vi.fn<typeof fetch>(async (_input, init) => {
			seenRetryCounts.push(
				new Headers(init?.headers).get("x-stainless-retry-count"),
			);
			return new Response(null, { status: 200 });
		});

		const wrapped = createClaudeCodeFetch(transport, {
			streamIdleTimeoutMs: 0,
		});
		await wrapped("https://api.anthropic.com/v1/messages", {
			method: "POST",
			headers: { "x-stainless-retry-count": "0" },
			body,
		});
		await wrapped("https://api.anthropic.com/v1/messages", {
			method: "POST",
			headers: { "x-stainless-retry-count": "0" },
			body,
		});
		await wrapped("https://api.anthropic.com/v1/messages", {
			method: "POST",
			headers: { "x-stainless-retry-count": "0" },
			body,
		});

		expect(seenRetryCounts).toEqual(["0", "1", "2"]);
	});

	it("aborts stalled SSE streams cleanly after idle timeout", async () => {
		let stalled = false;
		const hangingStream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode("event: ping\ndata: {}\n\n"));
				// Never enqueues another chunk or closes.
			},
		});
		const res = new Response(hangingStream, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
		const guarded = wrapSseResponseWithIdleTimeout(res, 40, () => {
			stalled = true;
		});
		const reader = guarded.body?.getReader();
		expect(reader).toBeDefined();
		// First chunk arrives immediately.
		const first = await reader?.read();
		expect(first?.done).toBe(false);
		// Second pull stalls and triggers idle watchdog.
		await expect(reader?.read()).rejects.toThrow(/aborted stalled Anthropic SSE/u);
		expect(stalled).toBe(true);
	});
});

describe("cache-miss forensics, quota mileage, Haiku cliff guard, and CacheWarmer coordination", () => {
	it("classifies cache misses, computes quota mileage, and warns before Haiku 100k cliff", () => {
		const telemetry = new PiBlackTelemetry();
		telemetry.recordResponse(200, new Headers(), 1_000);
		telemetry.recordUsage({ input: 500, cacheRead: 0, cacheWrite: 20_000, cacheWrite1h: 0 }, 1_000);

		// Turn 2: huge cache hit -> high quota mileage.
		telemetry.recordResponse(200, new Headers(), 30_000);
		expect(
			telemetry.recordUsage({ input: 200, cacheRead: 20_000, cacheWrite: 500 }, 30_000),
		).toBeUndefined();
		expect(telemetry.effectiveQuotaMultiplier()).toBeGreaterThan(1.4);

		// Turn 3 after MCP change -> classified as mcp-tools-changed.
		telemetry.recordMcpToolsChanged();
		telemetry.recordResponse(200, new Headers(), 60_000);
		const mcpMiss = telemetry.recordUsage(
			{ input: 100, cacheRead: 2_000, cacheWrite: 19_000 },
			60_000,
		);
		expect(mcpMiss?.reason).toBe("mcp-tools-changed");

		// Turn 4 after 10m idle on 5m TTL -> classified as ttl-expired.
		telemetry.recordResponse(200, new Headers(), 660_000);
		const ttlMiss = telemetry.recordUsage(
			{ input: 100, cacheRead: 1_000, cacheWrite: 20_000 },
			660_000,
		);
		expect(ttlMiss?.reason).toBe("ttl-expired");

		// Haiku 100k pricing cliff guard triggers once at >= 85k tokens.
		expect(
			telemetry.checkHaikuPricingCliff("s1", "claude-opus-5-5", 95_000),
		).toBeUndefined();
		const warn = telemetry.checkHaikuPricingCliff("s1", "claude-haiku-5-5", 90_000);
		expect(warn).toContain("100k 5x pricing cliff");
		// Does not spam twice for same session.
		expect(
			telemetry.checkHaikuPricingCliff("s1", "claude-haiku-5-5", 95_000),
		).toBeUndefined();
	});

	it("suppresses redundant CacheWarmer pings via cache_warming_decision hook", () => {
		const handlers = new Map<string, (...args: unknown[]) => unknown>();
		const fakePi = {
			registerProvider: vi.fn(),
			on: vi.fn((name: string, fn: (...args: unknown[]) => unknown) => {
				handlers.set(name, fn);
			}),
			registerCommand: vi.fn(),
		} as unknown as ExtensionAPI;

		piBlack(fakePi);
		expect(handlers.has("cache_warming_decision")).toBe(true);
		expect(handlers.has("mcp_servers_change")).toBe(true);
		// When action is already "stop", returns undefined cleanly.
		expect(
			handlers.get("cache_warming_decision")?.({ action: "stop" }),
		).toBeUndefined();
	});
});

describe("warmth persistence, self-tuning TTL, tool spill, codemode nestedCalls, and stats ledger", () => {
	it("skips microcompaction on quick /reload or pi -c when persisted warmth stamp is still warm, and runs once expired", () => {
		let now = 2_000_000;
		const handlers = new Map<string, (...args: unknown[]) => unknown>();
		const telemetry = new PiBlackTelemetry();
		const fakePi = {
			on: (name: string, fn: (...args: unknown[]) => unknown) => {
				handlers.set(name, fn);
			},
		} as unknown as ExtensionAPI;

		registerMicrocompact(fakePi, telemetry, {}, () => now);
		const branch = [
			{
				type: "custom",
				customType: WARMTH_ENTRY_TYPE,
				data: {
					version: 1,
					lastResponseAt: now - 30_000, // 30s ago -> still warm!
					lastCacheTtlMs: 5 * 60 * 1000,
				},
			},
		];
		expect(readWarmthState(branch)?.lastResponseAt).toBe(now - 30_000);

		const history = Array.from({ length: 7 }, (_, i) => ({
			role: "toolResult",
			toolName: "bash",
			content: [{ type: "text", text: `out-${i}-`.repeat(250) }],
		}));
		const ctx = {
			model: { api: "anthropic-messages" },
			sessionManager: {
				getSessionId: () => "resumed-sess",
				getBranch: () => branch,
			},
		};

		// First sighting right after /reload or quick pi -c -> STILL WARM -> must NOT compact!
		expect(handlers.get("context")?.({ messages: history }, ctx)).toBeUndefined();

		// Advance 6 minutes -> genuinely COLD -> compacts now!
		now += 6 * 60 * 1000;
		const compacted = handlers.get("context")?.({ messages: history }, ctx);
		expect(compacted).toBeDefined();
	});

	it("ratchets auto messages TTL to 1h after a ttl-expired miss and uses 5m for tiny headless subagents", () => {
		const telemetry = new PiBlackTelemetry();
		telemetry.recordResponse(200, new Headers(), 1_000);
		telemetry.recordUsage(
			{ input: 200, cacheRead: 0, cacheWrite: 12_000 },
			1_000,
			"s-ratchet",
		);
		// 10m idle pause -> ttl-expired miss -> ratchets session to 1h!
		telemetry.recordResponse(200, new Headers(), 601_000);
		const miss = telemetry.recordUsage(
			{ input: 100, cacheRead: 0, cacheWrite: 12_000 },
			601_000,
			"s-ratchet",
		);
		expect(miss?.reason).toBe("ttl-expired");
		expect(telemetry.isMessageTtlRatcheted("s-ratchet")).toBe(true);

		const basePayload = {
			system: [
				{ type: "text", text: "sys", cache_control: { type: "ephemeral" } },
			],
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: "hi", cache_control: { type: "ephemeral" } },
					],
				},
			],
			betas: ["oauth-2025-04-20"],
		};

		// Even at 5k tokens (<25k), ratcheted session promotes messages to 1h!
		const ratcheted = optimizeAnthropicPayload(basePayload, {
			ttlMode: "auto",
			observedCachedTokens: 5_000,
			ratchetMessageTtl: true,
		});
		expect(ratcheted.effectiveMessageTtlMs).toBe(60 * 60 * 1000);

		// Tiny headless subagent (<10k tokens) stays on 5m for both prefix & messages!
		const headless = optimizeAnthropicPayload(basePayload, {
			ttlMode: "auto",
			observedCachedTokens: 2_000,
			headlessThrift: true,
		});
		expect(headless.usedLongTtl).toBe(false);
		expect(headless.effectiveMessageTtlMs).toBe(5 * 60 * 1000);
	});

	it("spills runaway non-read tool outputs to disk with head+tail preview while leaving read untouched", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-black-spill-"));
		try {
			const huge = `${"HEAD-LINE\n".repeat(1500)}${"MID\n".repeat(3000)}${"TAIL-LINE\n".repeat(1500)}`;
			const spilled = spillOversizedToolResult(huge, "mcp_query", {
				maxChars: 2_000,
				spillDir: dir,
			});
			expect(spilled).toBeDefined();
			expect(spilled?.charsSaved).toBeGreaterThan(20_000);
			expect(spilled?.text).toContain("HEAD-LINE");
			expect(spilled?.text).toContain("TAIL-LINE");
			expect(spilled?.text).toContain(spilled?.spillPath ?? "");
			expect(readFileSync(spilled?.spillPath ?? "", "utf8")).toBe(huge);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("recognizes codemode nestedCalls edits as superseding earlier file reads", () => {
		const messages = [
			{
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "r1",
						name: "read",
						arguments: { path: "src/codemode.ts" },
					},
				],
			},
			{
				role: "toolResult",
				toolCallId: "r1",
				toolName: "read",
				content: [{ type: "text", text: "old-content\n".repeat(30) }],
			},
			{
				role: "toolResult",
				toolCallId: "cm1",
				toolName: "execute",
				content: [{ type: "text", text: "ok" }],
				nestedCalls: {
					calls: [
						{ name: "edit", arguments: { path: "src/codemode.ts" } },
					],
				},
			},
			{
				role: "toolResult",
				toolCallId: "t2",
				toolName: "bash",
				content: [{ type: "text", text: "recent" }],
			},
		];

		const res = microcompactMessages(messages, {
			keepRecentToolResults: 2,
			minChars: 5_000,
		});
		expect(res?.supersededCount).toBe(1);
		expect(
			(res?.messages[1].content as Array<{ text: string }>)[0].text,
		).toContain("superseded");
	});

	it("persists anonymous cross-session daily stats and formats 7d + all-time mileage", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-black-stats-"));
		const statsPath = join(dir, "stats.json");
		try {
			const dayMs = 24 * 3600_000;
			const now = Date.parse("2026-12-03T12:00:00Z");
			// 10 days ago (all-time only)
			recordStatsLedgerDelta(
				statsPath,
				{
					requests: 2,
					inputTokens: 1_000,
					cacheReadTokens: 10_000,
					cacheWrite5mTokens: 2_000,
					tokensSaved: 3_000,
				},
				now - 10 * dayMs,
			);
			// Today (7d + all-time)
			recordStatsLedgerDelta(
				statsPath,
				{
					requests: 3,
					inputTokens: 500,
					cacheReadTokens: 30_000,
					cacheWrite1hTokens: 1_000,
					tokensSaved: 8_000,
					missReason: "ttl-expired",
				},
				now,
			);

			const loaded = readStatsLedger(statsPath);
			expect(Object.keys(loaded.days)).toHaveLength(2);
			const text = formatStatsLedger(loaded, now);
			expect(text).toContain("2 day(s) recorded");
			expect(text).toContain("Last 7d : 3 req");
			expect(text).toContain("All-time: 5 req");
			expect(text).toContain("ttl-expired=1");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
