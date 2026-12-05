import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context, Provider } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import piBlack from "../extensions/pi-black.ts";
import {
	CONTEXT_MANAGEMENT_BETA,
	resolveContextManagementMode,
	toClaudeCodeToolName,
	transformClaudeCodePayload,
} from "../src/claude-code-protocol.ts";
import {
	appendTelemetryEvent,
	formatTelemetryEventsSummary,
	readTelemetryEvents,
} from "../src/stats-ledger.ts";
import {
	enforceCacheControlBudget,
	MAX_ANTHROPIC_CACHE_BREAKPOINTS,
	PiBlackTelemetry,
	PrefixDriftTracker,
	parseAnthropicRateLimitHeaders,
} from "../src/telemetry.ts";

describe("prefix-cache breakpoint guard, drift detector, and telemetry", () => {
	it("enforces the 4-breakpoint Anthropic cache_control budget while keeping system/tools/newest messages", () => {
		const payload: Record<string, unknown> = {
			tools: [
				{ name: "Read", cache_control: { type: "ephemeral" } },
			],
			system: [
				{ type: "text", text: "System", cache_control: { type: "ephemeral" } },
			],
			messages: [
				{
					role: "user",
					content: [{ type: "text", text: "old-1", cache_control: { type: "ephemeral" } }],
				},
				{
					role: "user",
					content: [{ type: "text", text: "old-2", cache_control: { type: "ephemeral" } }],
				},
				{
					role: "user",
					content: [{ type: "text", text: "mid", cache_control: { type: "ephemeral" } }],
				},
				{
					role: "user",
					content: [{ type: "text", text: "newest", cache_control: { type: "ephemeral" } }],
				},
			],
		};

		const trimmed = enforceCacheControlBudget(
			payload,
			MAX_ANTHROPIC_CACHE_BREAKPOINTS,
		);
		expect(trimmed).toBe(2);
		expect((payload.tools as Array<Record<string, unknown>>)[0].cache_control).toBeDefined();
		expect((payload.system as Array<Record<string, unknown>>)[0].cache_control).toBeDefined();
		const messages = payload.messages as Array<{
			content: Array<Record<string, unknown>>;
		}>;
		expect(messages[0].content[0].cache_control).toBeUndefined();
		expect(messages[1].content[0].cache_control).toBeUndefined();
		expect(messages[2].content[0].cache_control).toBeDefined();
		expect(messages[3].content[0].cache_control).toBeDefined();
	});

	it("detects prefix-cache drift and ignores volatile billing headers and moving cache_control", () => {
		const tracker = new PrefixDriftTracker();
		const base = {
			model: "claude-opus-5-5",
			system: [
				{
					type: "text",
					text: "x-anthropic-billing-header: cc_version=2.1.336.b06; cc_entrypoint=cli; cch=11111;",
				},
				{ type: "text", text: "Agent SDK" },
				{ type: "text", text: "Stable system", cache_control: { type: "ephemeral" } },
			],
			tools: [{ name: "Read" }],
			thinking: { type: "adaptive" },
			messages: [{ role: "user", content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }] }],
		};

		expect(tracker.observe("s1", base)).toBeUndefined();

		// Turn 2: new cch, cache_control moved, new message appended -> NO drift.
		expect(
			tracker.observe("s1", {
				...base,
				system: [
					{
						type: "text",
						text: "x-anthropic-billing-header: cc_version=2.1.336.b06; cc_entrypoint=cli; cch=22222;",
					},
					base.system[1],
					base.system[2],
				],
				messages: [
					{ role: "user", content: [{ type: "text", text: "hi" }] },
					{ role: "assistant", content: [{ type: "text", text: "hello" }] },
				],
			}),
		).toBeUndefined();

		// Turn 3: tool list changed + system changed -> reports both fields.
		const drift = tracker.observe("s1", {
			...base,
			system: [
				base.system[0],
				base.system[1],
				{ type: "text", text: "Mutated system" },
			],
			tools: [{ name: "Read" }, { name: "Bash" }],
			messages: [
				{ role: "user", content: [{ type: "text", text: "hi" }] },
				{ role: "assistant", content: [{ type: "text", text: "hello" }] },
				{ role: "user", content: "next" },
			],
		});
		expect(drift).toEqual({ driftedFields: ["system", "tools"], turn: 3 });
	});

	it("parses non-sensitive Anthropic rate-limit headers and formats /pi-black status", async () => {
		const headers = new Headers({
			"anthropic-ratelimit-unified-status": "allowed",
			"anthropic-ratelimit-unified-5h-utilization": "0.42",
			"anthropic-ratelimit-unified-7d-utilization": "0.18",
			"anthropic-ratelimit-requests-remaining": "95",
			authorization: "Bearer secret-never-logged",
		});
		const parsed = parseAnthropicRateLimitHeaders(headers, 1000);
		expect(parsed).toEqual({
			status: "allowed",
			fiveHourUtilization: 0.42,
			sevenDayUtilization: 0.18,
			requestsRemaining: 95,
			updatedAt: 1000,
		});

		const telemetry = new PiBlackTelemetry();
		telemetry.recordResponse(200, headers);
		telemetry.recordUsage({ input: 500, cacheRead: 9500, cacheWrite: 0 });
		const text = telemetry.formatStatus({
			version: "2.1.336",
			entrypoint: "cli",
			identityMode: "file",
			prefixCacheEnabled: true,
			contextManagementEnabled: false,
		});
		expect(text).toContain("cc_version=2.1.336");
		expect(text).toContain("cache hit: 95.0%");
		expect(text).toContain("5h=42%");
		expect(text).toContain("7d=18%");
		expect(text).not.toContain("secret-never-logged");

		// Verify /pi-black command registers and notifies cleanly (isolated from user's ~/.pi/agent/pi-black.json).
		const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		const prevThinking = process.env.PI_BLACK_THINKING_DISPLAY;
		process.env.PI_CODING_AGENT_DIR = "/tmp/pi-black-test-nonexistent";
		delete process.env.PI_BLACK_THINKING_DISPLAY;
		try {
			const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
			const pi = {
				registerProvider: vi.fn<(provider: Provider) => void>(),
				on: vi.fn(),
				registerCommand: vi.fn((name: string, cmd: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) => {
					commands.set(name, cmd);
				}),
			} as unknown as ExtensionAPI;
			piBlack(pi);
			expect(commands.has("pi-black")).toBe(true);
			const notify = vi.fn();
			await commands.get("pi-black")?.handler("", {
				cwd: "/tmp",
				ui: { notify },
			} as unknown as ExtensionContext);
			expect(notify).toHaveBeenCalledOnce();
			expect(String(notify.mock.calls[0][0])).toContain("Pi Black:");
		} finally {
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			if (prevThinking === undefined) delete process.env.PI_BLACK_THINKING_DISPLAY;
			else process.env.PI_BLACK_THINKING_DISPLAY = prevThinking;
		}
	});

	it("supports default cc and aggressive context_management parity and 2.1.336 tool name mapping", async () => {
		expect(resolveContextManagementMode({})).toBe("cc");
		expect(
			resolveContextManagementMode({ PI_BLACK_CONTEXT_MANAGEMENT: "0" }),
		).toBe("off");
		expect(toClaudeCodeToolName("agent")).toBe("Agent");
		expect(toClaudeCodeToolName("schedulewakeup")).toBe("ScheduleWakeup");
		expect(toClaudeCodeToolName("toolsearch")).toBe("ToolSearch");
		expect(toClaudeCodeToolName("workflow")).toBe("Workflow");
		expect(toClaudeCodeToolName("custom_tool")).toBe("custom_tool");

		const ctx: Context = {
			messages: [{ role: "user", content: "hi", timestamp: 1 }],
		};
		const transformed = await transformClaudeCodePayload(
			{
				model: "claude-opus-5-5",
				messages: [{ role: "user", content: "hi" }],
				thinking: { type: "adaptive", display: "summarized" },
				betas: ["claude-code-20250219", "oauth-2025-04-20"],
			},
			ctx,
			undefined,
			undefined,
		);
		expect(transformed.thinking).toEqual({
			type: "adaptive",
			display: "summarized",
		});
		expect(transformed.context_management).toEqual({
			edits: [{ type: "clear_thinking_20251015", keep: "all" }],
		});
		expect(transformed.betas).toContain(CONTEXT_MANAGEMENT_BETA);

		const aggressive = await transformClaudeCodePayload(
			{
				model: "claude-opus-5-5",
				messages: [{ role: "user", content: "hi" }],
				thinking: { type: "adaptive" },
				betas: ["claude-code-20250219", "oauth-2025-04-20"],
			},
			ctx,
			undefined,
			undefined,
			{ contextManagement: "aggressive" },
		);
		expect(
			(aggressive.context_management as { edits: Array<{ type: string; keep?: unknown }> })
				.edits.map((e) => e.type),
		).toEqual(["clear_thinking_20251015", "clear_tool_uses_20250919"]);
		expect(
			(aggressive.context_management as { edits: Array<{ keep?: unknown }> })
				.edits[0].keep,
		).toEqual({ type: "thinking_turns", value: 2 });
	});

	it("classifies idle expiry before drift/microcompact and does not flag deliberate microcompact as prefix-drift", () => {
		const telemetry = new PiBlackTelemetry();
		const sid = "forensics-sess";
		const basePayload = {
			model: "claude-opus-5-5",
			system: [{ type: "text", text: "sys" }],
			tools: [{ name: "Read" }],
			messages: [
				{ role: "user", content: "turn 1" },
				{ role: "assistant", content: "reply 1" },
				{ role: "user", content: "huge tool output" },
			],
		};

		// Turn 1 at t=1000
		telemetry.recordPayload(sid, basePayload, {
			effectiveMessageTtlMs: 5 * 60 * 1000,
		});
		telemetry.recordResponse(200, new Headers(), 1000, sid);
		telemetry.recordUsage({ input: 2, cacheRead: 0, cacheWrite: 50_000 }, 1000, sid);

		// Turn 2: 10 minutes later (TTL expired!) + cold microcompact mutates messages[2]
		const t2 = 1000 + 10 * 60 * 1000;
		telemetry.recordIntentionalMutation(sid, "microcompact");
		telemetry.recordPayload(
			sid,
			{
				...basePayload,
				messages: [
					basePayload.messages[0],
					basePayload.messages[1],
					{ role: "user", content: "[Tool output cleared]" },
					{ role: "user", content: "turn 2" },
				],
			},
			{ effectiveMessageTtlMs: 5 * 60 * 1000 },
		);
		telemetry.recordResponse(200, new Headers(), t2, sid);
		const miss1 = telemetry.recordUsage(
			{ input: 2, cacheRead: 5_000, cacheWrite: 30_000 },
			t2,
			sid,
		);
		expect(miss1?.reason).toBe("ttl-expired");
		expect(telemetry.isMessageTtlRatcheted(sid)).toBe(true);
		expect(telemetry.snapshot().driftEvents).toBe(0);
		expect(telemetry.consumePendingDriftAlert(sid)).toBeUndefined();

		// Turn 3: 10s later (warm!) + warm microcompact mutates messages[0]
		const t3 = t2 + 10_000;
		telemetry.recordIntentionalMutation(sid, "microcompact");
		telemetry.recordPayload(
			sid,
			{
				...basePayload,
				messages: [
					{ role: "user", content: "[Cleared]" },
					basePayload.messages[1],
					{ role: "user", content: "[Tool output cleared]" },
					{ role: "user", content: "turn 2" },
					{ role: "user", content: "turn 3" },
				],
			},
			{ effectiveMessageTtlMs: 5 * 60 * 1000 },
		);
		telemetry.recordResponse(200, new Headers(), t3, sid);
		const miss2 = telemetry.recordUsage(
			{ input: 2, cacheRead: 5_000, cacheWrite: 20_000 },
			t3,
			sid,
		);
		expect(miss2?.reason).toBe("microcompact");
		expect(telemetry.snapshot().driftEvents).toBe(0);
		expect(telemetry.consumePendingDriftAlert(sid)).toBeUndefined();
	});

	it("appends, caps/rotates, reads, and summarizes anonymous JSONL telemetry events", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-black-events-"));
		const eventsPath = join(dir, "events.jsonl");
		try {
			const t0 = 1_700_000_000_000;
			appendTelemetryEvent(eventsPath, {
				v: 1,
				ts: t0,
				kind: "cache_miss",
				reason: "ttl-expired",
				cacheRead: 5_000,
				cacheWrite: 42_000,
				detail: "idle 12m00s",
			});
			appendTelemetryEvent(eventsPath, {
				v: 1,
				ts: t0 + 5_000,
				kind: "prefix_binding_mismatch",
				droppedThinking: 14,
				earliestMessageIndex: 12,
				cacheRead: 10_000,
				cacheWrite: 30_000,
			});
			appendTelemetryEvent(eventsPath, {
				v: 1,
				ts: t0 + 10_000,
				kind: "prefix_drift",
				driftedFields: ["tools"],
				cacheWrite: 15_000,
			});

			const all = readTelemetryEvents(eventsPath);
			expect(all).toHaveLength(3);
			const recent = readTelemetryEvents(eventsPath, t0 + 4_000);
			expect(recent).toHaveLength(2);

			const summary = formatTelemetryEventsSummary(all, "24h");
			expect(summary).toContain("ttl-expired=1");
			expect(summary).toContain("prefix_binding_mismatch: 1 (14 blocks dropped)");
			expect(summary).toContain("prefix_drift: 1");

			// Rotation keeps newest entries when maxBytes is exceeded.
			for (let i = 0; i < 30; i++) {
				appendTelemetryEvent(
					eventsPath,
					{
						v: 1,
						ts: t0 + 20_000 + i * 1000,
						kind: "cache_miss",
						reason: "server-evicted",
						cacheWrite: 10_000,
					},
					1024,
				);
			}
			const rotated = readTelemetryEvents(eventsPath);
			expect(rotated.length).toBeGreaterThan(0);
			expect(rotated.length).toBeLessThan(33);
			expect(rotated.at(-1)?.ts).toBe(t0 + 20_000 + 29 * 1000);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
