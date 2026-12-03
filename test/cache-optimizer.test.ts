import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import piBlack from "../extensions/pi-black.ts";
import {
	applyQuantizedMessageAnchor,
	applyQuotaEffortGovernor,
	canonicalizeTools,
	EXTENDED_CACHE_TTL_BETA,
	enforceMonotonicCacheTtl,
	optimizeAnthropicPayload,
	splitStaticDynamicSystem,
} from "../src/cache-optimizer.ts";
import {
	microcompactMessages,
	registerMicrocompact,
	sanitizeToolResultText,
} from "../src/microcompact.ts";
import {
	auditAnthropicPayload,
	PiBlackTelemetry,
} from "../src/telemetry.ts";

describe("cache optimizer engine", () => {
	it("canonicalizes tool order alphabetically while keeping deferred placeholders last and cache_control on last active tool", () => {
		const payload: Record<string, unknown> = {
			tools: [
				{ name: "Write", input_schema: { type: "object" } },
				{ name: "Bash", input_schema: { type: "object" } },
				{
					name: "Read",
					input_schema: { type: "object" },
					cache_control: { type: "ephemeral" },
				},
				{
					name: "__pi_deferred_placeholder__",
					defer_loading: true,
					input_schema: { type: "object" },
				},
			],
		};

		expect(canonicalizeTools(payload)).toBe(true);
		const tools = payload.tools as Array<Record<string, unknown>>;
		expect(tools.map((t) => t.name)).toEqual([
			"Bash",
			"Read",
			"Write",
			"__pi_deferred_placeholder__",
		]);
		expect(tools[1].cache_control).toBeUndefined();
		expect(tools[2].cache_control).toEqual({ type: "ephemeral" });
		expect(tools[3].cache_control).toBeUndefined();
	});

	it("splits Pi static vs dynamic system sections losslessly and idempotently", () => {
		const staticSection = `${"You are Claude Code, Anthropic's official CLI for Claude.\n".repeat(6)}<rules>\n- Be concise\n</rules>`;
		const dynamicSection = "<project_context>\nAGENTS.md content\n</project_context>\n\n<cwd>\n/repo\n</cwd>";
		const payload: Record<string, unknown> = {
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
					text: `${staticSection}\n\n${dynamicSection}`,
					cache_control: { type: "ephemeral" },
				},
			],
		};

		expect(splitStaticDynamicSystem(payload)).toBe(true);
		const sys = payload.system as Array<{
			text: string;
			cache_control?: unknown;
		}>;
		expect(sys).toHaveLength(4);
		expect(sys[2].text).toBe(staticSection);
		expect(sys[3].text).toBe(dynamicSection);
		expect(`${sys[2].text}\n\n${sys[3].text}`).toBe(
			`${staticSection}\n\n${dynamicSection}`,
		);
		// Second run is a no-op (idempotent).
		expect(splitStaticDynamicSystem(payload)).toBe(false);
	});

	it("places a quantized conversation anchor breakpoint that stays pinned across turns", () => {
		const makeMessages = (count: number) =>
			Array.from({ length: count }, (_, i) => ({
				role: i % 2 === 0 ? "user" : "assistant",
				content: [{ type: "text", text: `msg-${i}` }],
			}));

		const p10: Record<string, unknown> = { messages: makeMessages(10) };
		const p12: Record<string, unknown> = { messages: makeMessages(12) };
		expect(
			applyQuantizedMessageAnchor(p10, { type: "ephemeral" }),
		).toBe(true);
		expect(
			applyQuantizedMessageAnchor(p12, { type: "ephemeral" }),
		).toBe(true);

		const m10 = p10.messages as Array<{ content: Array<Record<string, unknown>> }>;
		const m12 = p12.messages as Array<{ content: Array<Record<string, unknown>> }>;
		// Both 10 and 12 pin the anchor at index 7 (floor((len-2)/8)*8 - 1 = 7).
		expect(m10[7].content[0].cache_control).toEqual({ type: "ephemeral" });
		expect(m12[7].content[0].cache_control).toEqual({ type: "ephemeral" });
	});

	it("applies hybrid auto TTL (1h prefix, 5m small messages -> 1h large messages) and enforces monotonic TTL + <=4 breakpoints", () => {
		const makePayload = (msgCount: number) => ({
			tools: [
				{
					name: "Read",
					input_schema: { type: "object" },
					cache_control: { type: "ephemeral" },
				},
			],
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
					text: "System prompt",
					cache_control: { type: "ephemeral" },
				},
			],
			messages: Array.from({ length: msgCount }, (_, i) => ({
				role: i % 2 === 0 ? "user" : "assistant",
				content: [
					{
						type: "text",
						text: `turn-${i}`,
						...(i === msgCount - 1
							? { cache_control: { type: "ephemeral" } }
							: {}),
					},
				],
			})),
			betas: ["claude-code-20250219", "oauth-2025-04-20"],
		});

		// Small conversation in auto mode: tools+system get 1h, messages stay 5m.
		const small = optimizeAnthropicPayload(makePayload(4), {
			ttlMode: "auto",
			autoTtlThresholdTokens: 25_000,
			observedCachedTokens: 3_000,
		});
		expect(small.usedLongTtl).toBe(true);
		expect(small.effectiveMessageTtlMs).toBe(5 * 60 * 1000);
		expect(small.payload.betas).toContain(EXTENDED_CACHE_TTL_BETA);
		expect(
			(small.payload.tools as Array<{ cache_control?: unknown }>)[0]
				.cache_control,
		).toEqual({ type: "ephemeral", ttl: "1h" });
		const smallMsgs = small.payload.messages as Array<{
			content: Array<{ cache_control?: unknown }>;
		}>;
		expect(smallMsgs[3].content[0].cache_control).toEqual({
			type: "ephemeral",
		});

		// Large conversation (>= 25k tokens): messages auto-promote to 1h, anchor placed, total breakpoints <= 4.
		const large = optimizeAnthropicPayload(makePayload(12), {
			ttlMode: "auto",
			autoTtlThresholdTokens: 25_000,
			observedCachedTokens: 30_000,
		});
		expect(large.effectiveMessageTtlMs).toBe(60 * 60 * 1000);
		const audit = auditAnthropicPayload(large.payload);
		expect(audit.cacheBreakpoints).toBeLessThanOrEqual(4);
		expect(audit.longTtlBreakpoints).toBe(audit.cacheBreakpoints);

		// Respects cacheRetention: "none" (zero cache_control in -> zero out).
		const noCache = optimizeAnthropicPayload(
			{
				system: [{ type: "text", text: "plain" }],
				messages: [{ role: "user", content: "hi" }],
				betas: ["oauth-2025-04-20"],
			},
			{ ttlMode: "auto" },
		);
		expect(noCache.usedLongTtl).toBe(false);
		expect(noCache.payload.betas).not.toContain(EXTENDED_CACHE_TTL_BETA);

		// Monotonic TTL guard fixes any 1h placed after a 5m marker.
		const nonMonotonic: Record<string, unknown> = {
			system: [
				{ type: "text", text: "a", cache_control: { type: "ephemeral" } },
			],
			messages: [
				{
					role: "user",
					content: [
						{
							type: "text",
							text: "b",
							cache_control: { type: "ephemeral", ttl: "1h" },
						},
					],
				},
			],
		};
		expect(enforceMonotonicCacheTtl(nonMonotonic)).toBe(1);
		expect(
			(
				nonMonotonic.messages as Array<{
					content: Array<{ cache_control: unknown }>;
				}>
			)[0].content[0].cache_control,
		).toEqual({ type: "ephemeral" });
	});

	it("steps down trailing mid-conversation effort when 5h utilization crosses threshold without touching prefix", () => {
		const payload: Record<string, unknown> = {
			output_config: { effort: "low" },
			messages: [
				{ role: "user", content: "work" },
				{ role: "system", content: [], output_config: { effort: "high" } },
			],
		};
		expect(applyQuotaEffortGovernor(payload, 0.5, 0.8)).toBe(false);
		expect(applyQuotaEffortGovernor(payload, 0.85, 0.8)).toBe(true);
		expect(
			(payload.messages as Array<{ output_config?: { effort?: string } }>)[1]
				.output_config?.effort,
		).toBe("medium");
		// Top-level cached effort remains unchanged!
		expect(payload.output_config).toEqual({ effort: "low" });
	});
});

describe("cold-cache microcompaction and ingestion-time tool hygiene", () => {
	it("strips ANSI escapes, collapses carriage-return progress frames, and trims blank-line spam", () => {
		const raw =
			"\x1b[32mPASS\x1b[0m\r\nDownloading 10%\rDownloading 50%\rDownloading 100%\n\n\n\nDone   \n\x1b]0;title\x07ok";
		expect(sanitizeToolResultText(raw)).toBe(
			"PASS\nDownloading 100%\n\nDone\nok",
		);
	});

	it("clears superseded file reads and bulky old tool results while preserving recent turns and errors", () => {
		const messages = [
			{
				role: "assistant",
				content: [
					{ type: "toolCall", id: "c1", name: "read", arguments: { path: "src/app.ts" } },
				],
			},
			{
				role: "toolResult",
				toolCallId: "c1",
				toolName: "read",
				content: [{ type: "text", text: "a".repeat(350) }],
			},
			{
				role: "assistant",
				content: [
					{ type: "toolCall", id: "c2", name: "bash", arguments: { command: "npm test" } },
				],
			},
			{
				role: "toolResult",
				toolCallId: "c2",
				toolName: "bash",
				content: [{ type: "text", text: "log-line\n".repeat(200) }],
			},
			{
				role: "assistant",
				content: [
					{ type: "toolCall", id: "c3", name: "edit", arguments: { path: "src/app.ts" } },
				],
			},
			{
				role: "toolResult",
				toolCallId: "c3",
				toolName: "edit",
				content: [{ type: "text", text: "edited ok" }],
			},
			{
				role: "toolResult",
				toolCallId: "c4",
				toolName: "bash",
				content: [{ type: "text", text: "recent-1".repeat(200) }],
			},
			{
				role: "toolResult",
				toolCallId: "c5",
				toolName: "bash",
				content: [{ type: "text", text: "recent-2".repeat(200) }],
			},
			{
				role: "toolResult",
				toolCallId: "c6",
				toolName: "bash",
				content: [{ type: "text", text: "recent-3".repeat(200) }],
			},
		];

		const res = microcompactMessages(messages, {
			keepRecentToolResults: 3,
			minChars: 800,
		});
		expect(res).toBeDefined();
		expect(res?.clearedCount).toBe(2);
		expect(res?.supersededCount).toBe(1);
		// c1 (350 chars, below 800) was cleared because src/app.ts was later edited!
		expect(
			(res?.messages[1].content as Array<{ text: string }>)[0].text,
		).toContain("superseded");
		// c2 (bulky bash log) was cleared.
		expect(
			(res?.messages[3].content as Array<{ text: string }>)[0].text,
		).toContain("Tool output cleared");
		// c3 (tiny edit result) and c4..c6 (recent 3) stay intact.
		expect(res?.messages[5]).toEqual(messages[5]);
		expect(res?.messages[6]).toEqual(messages[6]);
	});

	it("skips microcompaction while cache is warm, runs once cache expires, and skips hygiene on read tool", () => {
		let now = 1_000_000;
		const handlers = new Map<string, (...args: unknown[]) => unknown>();
		const telemetry = new PiBlackTelemetry();
		const fakePi = {
			on: (name: string, fn: (...args: unknown[]) => unknown) => {
				handlers.set(name, fn);
			},
		} as unknown as ExtensionAPI;

		const controller = registerMicrocompact(fakePi, telemetry, {}, () => now);

		// Hygiene strips ANSI from bash output but leaves `read` byte-exact.
		const bashCleaned = handlers.get("tool_result")?.({
			toolName: "bash",
			content: [{ type: "text", text: "\x1b[31mERR\x1b[0m   \n\n\nend" }],
		}) as { content: Array<{ text: string }> };
		expect(bashCleaned.content[0].text).toBe("ERR\n\nend");
		expect(
			handlers.get("tool_result")?.({
				toolName: "read",
				content: [{ type: "text", text: "line   \n\n\nexact" }],
			}),
		).toBeUndefined();

		const makeHistory = () => [
			{ role: "toolResult", toolName: "bash", content: [{ type: "text", text: "x".repeat(1500) }] },
			{ role: "toolResult", toolName: "bash", content: [{ type: "text", text: "y".repeat(1500) }] },
			{ role: "toolResult", toolName: "bash", content: [{ type: "text", text: "z".repeat(1500) }] },
			{ role: "toolResult", toolName: "bash", content: [{ type: "text", text: "w".repeat(1500) }] },
			{ role: "toolResult", toolName: "bash", content: [{ type: "text", text: "v".repeat(1500) }] },
		];
		const ctx = {
			model: { api: "anthropic-messages" },
			sessionManager: { getSessionId: () => "sess-1" },
		};

		// Record a fresh response -> cache is WARM for 5m -> context hook does NOT compact.
		telemetry.recordResponse(200, new Headers(), now);
		expect(
			handlers.get("context")?.({ messages: makeHistory() }, ctx),
		).toBeUndefined();

		// Advance clock past 5m TTL -> cache is COLD -> context hook microcompacts!
		now += 6 * 60 * 1000;
		const compacted = handlers.get("context")?.(
			{ messages: makeHistory() },
			ctx,
		) as { messages: Array<{ content: Array<{ text: string }> }> };
		expect(compacted).toBeDefined();
		expect(compacted.messages[0].content[0].text).toContain(
			"Tool output cleared",
		);
		expect(telemetry.snapshot().microcompactCleared).toBe(1);

		// Manual /pi-black microcompact triggers even while warm.
		telemetry.recordResponse(200, new Headers(), now);
		controller.requestNextTurn();
		expect(
			handlers.get("context")?.({ messages: makeHistory() }, ctx),
		).toBeDefined();
	});
});

describe("live footer telemetry, drift alerts, and /pi-black audit", () => {
	it("formats footer status, audit breakdown, and fires drift warning toast on turn_end", async () => {
		const telemetry = new PiBlackTelemetry();
		telemetry.recordPayload(
			"s1",
			{
				tools: [
					{
						name: "BigTool",
						description: "d".repeat(400),
						cache_control: { type: "ephemeral", ttl: "1h" },
					},
				],
				system: [
					{
						type: "text",
						text: "sys",
						cache_control: { type: "ephemeral", ttl: "1h" },
					},
				],
				messages: [
					{
						role: "user",
						content: [
							{ type: "tool_result", content: "r".repeat(800) },
							{
								type: "text",
								text: "hello",
								cache_control: { type: "ephemeral" },
							},
						],
					},
				],
			},
			{ effectiveMessageTtlMs: 5 * 60 * 1000 },
		);
		telemetry.recordResponse(
			200,
			new Headers({ "anthropic-ratelimit-unified-5h-utilization": "0.74" }),
			100_000,
		);
		telemetry.recordUsage({ input: 200, cacheRead: 9_800, cacheWrite: 0 });

		const footer = telemetry.formatFooterStatus("auto", 160_000);
		expect(footer).toBe("5h:74% · cache:98% (4m00s)");

		const auditText = telemetry.formatAudit();
		expect(auditText).toContain("Pi Black Token Audit");
		expect(auditText).toContain("BigTool");
		expect(auditText).toContain("3/4 cache breakpoints, 2 × 1h");

		// Verify /pi-black audit and /pi-black microcompact subcommands register cleanly.
		const commands = new Map<
			string,
			{ handler: (args: string, ctx: unknown) => Promise<void> }
		>();
		const fakePi = {
			registerProvider: vi.fn(),
			on: vi.fn(),
			registerCommand: vi.fn(
				(
					name: string,
					def: { handler: (args: string, ctx: unknown) => Promise<void> },
				) => {
					commands.set(name, def);
				},
			),
		} as unknown as ExtensionAPI;
		piBlack(fakePi);

		const notify = vi.fn();
		const cmdCtx = { cwd: "/tmp", ui: { notify } };
		await commands.get("pi-black")?.handler("audit", cmdCtx);
		expect(String(notify.mock.calls[0][0])).toContain("Pi Black audit:");
		await commands.get("pi-black")?.handler("microcompact", cmdCtx);
		expect(String(notify.mock.calls[1][0])).toContain("microcompaction");
	});
});
