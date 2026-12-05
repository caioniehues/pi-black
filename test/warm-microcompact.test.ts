import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { optimizeAnthropicPayload } from "../src/cache-optimizer.ts";
import { mergeClaudeCodeOptions } from "../src/claude-code-protocol.ts";
import {
	MICROCOMPACT_ENTRY_TYPE,
	registerMicrocompact,
} from "../src/microcompact.ts";
import { PrefixStabilizer } from "../src/prefix-stabilizer.ts";
import { PiBlackTelemetry } from "../src/telemetry.ts";
import { registerThinkingBinding } from "../src/thinking-binding.ts";

describe("regression fixes for Bugs 1-4", () => {
	it("Bug 1: persists microcompaction tombstones across subsequent warm turns so ephemeral context never flips back", () => {
		const handlers = new Map<string, (...args: unknown[]) => unknown>();
		const branch: Array<{ type: string; customType: string; data: unknown }> = [];
		const fakePi = {
			on: (name: string, fn: (...args: unknown[]) => unknown) => {
				handlers.set(name, fn);
			},
			appendEntry: (customType: string, data: unknown) => {
				branch.push({ type: "custom", customType, data });
			},
		} as unknown as ExtensionAPI;

		const telemetry = new PiBlackTelemetry();
		let now = 1_000_000;
		registerMicrocompact(
			fakePi,
			telemetry,
			{ PI_BLACK_MICROCOMPACT: "1" },
			() => now,
		);

		const agentMessages: Array<Record<string, unknown>> = [];
		for (let i = 1; i <= 6; i++) {
			agentMessages.push(
				{ role: "user", content: [{ type: "text", text: `Prompt ${i}` }] },
				{
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: `tc_${i}`,
							name: "bash",
							arguments: { command: `cmd ${i}` },
						},
					],
				},
				{
					role: "toolResult",
					toolCallId: `tc_${i}`,
					toolName: "bash",
					content: [{ type: "text", text: "X".repeat(2_000) }],
				},
			);
		}
		const ctx = {
			model: { api: "anthropic-messages" },
			sessionManager: { getSessionId: () => "persist-sess", getBranch: () => branch },
		};

		// Turn 1: establishes warm cache
		telemetry.recordResponse(200, new Headers(), now);
		const runContext = () => {
			// Mirror Pi's runner.js ephemeral clone
			const cloned = structuredClone(agentMessages);
			const res = handlers.get("context")?.(
				{ type: "context", messages: cloned },
				ctx,
			) as { messages?: Array<Record<string, unknown>> } | undefined;
			return res?.messages ?? cloned;
		};

		// Turn 2 (6m later, cold): triggers microcompact & persists to branch
		now += 6 * 60 * 1000;
		const turn2 = runContext();
		telemetry.recordResponse(200, new Headers(), now);
		const turn2Text = (turn2[2].content as Array<{ text: string }>)[0].text;
		expect(turn2Text).toContain("[Tool output cleared");
		expect(branch.some((e) => e.customType === MICROCOMPACT_ENTRY_TYPE)).toBe(
			true,
		);

		// Turn 3 (10s later, warm): replays exact same tombstone instead of reverting!
		now += 10 * 1000;
		const turn3 = runContext();
		const turn3Text = (turn3[2].content as Array<{ text: string }>)[0].text;
		expect(turn3Text).toBe(turn2Text);
	});

	it("Bug 2: PrefixStabilizer replays quarantined <system-update> onto historical user messages with 0 prefix drift", () => {
		const stabilizer = new PrefixStabilizer();
		const telemetry = new PiBlackTelemetry();
		const baseSys = Array.from({ length: 12 }, (_, i) => `Rule ${i}`).join("\n");

		const makeTurn = (turn: number, clock: string) => {
			const messages: Array<Record<string, unknown>> = [];
			for (let t = 1; t <= turn; t++) {
				messages.push({
					role: "user",
					content: [
						{
							type: "text",
							text: `User turn ${t}`,
							...(t === turn ? { cache_control: { type: "ephemeral" } } : {}),
						},
					],
				});
				if (t < turn) {
					messages.push({
						role: "assistant",
						content: [{ type: "text", text: `Assistant turn ${t}` }],
					});
				}
			}
			return {
				model: "claude-opus-5-5",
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
						text: "x-anthropic-billing-header: cc_version=2.1.336.abc; cc_entrypoint=cli; cch=00000;",
					},
					{
						type: "text",
						text: "You are a Claude agent, built on Anthropic's Claude Agent SDK.",
					},
					{
						type: "text",
						text: `${baseSys}\nClock: ${clock}`,
						cache_control: { type: "ephemeral" },
					},
				],
				messages,
			};
		};

		const t1 = stabilizer.stabilize("s1", makeTurn(1, "18:01"));
		const t2 = stabilizer.stabilize("s1", makeTurn(2, "18:02"));
		const t3 = stabilizer.stabilize("s1", makeTurn(3, "18:03"));

		telemetry.recordPayload("s1", t1.payload, {
			systemQuarantined: t1.quarantined,
		});
		telemetry.recordPayload("s1", t2.payload, {
			systemQuarantined: t2.quarantined,
		});
		telemetry.recordPayload("s1", t3.payload, {
			systemQuarantined: t3.quarantined,
		});

		expect(t2.quarantined).toBe(true);
		expect(t3.quarantined).toBe(true);
		expect(telemetry.snapshot().driftEvents).toBe(0);

		const u2InT2 = (
			t2.payload.messages as Array<{ content: Array<{ text: string }> }>
		)[2].content.map((b) => b.text);
		const u2InT3 = (
			t3.payload.messages as Array<{ content: Array<{ text: string }> }>
		)[2].content.map((b) => b.text);
		expect(u2InT3).toEqual(u2InT2);
	});

	it("Bug 3: keeps quantized message anchor alive within 4-breakpoint budget when system is split", () => {
		const piSystem = `${"You are a coding assistant running inside pi. ".repeat(10)}\n\n<cwd>\n/repo\n</cwd>`;
		const messages: Array<Record<string, unknown>> = Array.from(
			{ length: 12 },
			(_, i) => ({
				role: i % 2 === 0 ? "user" : "assistant",
				content: [
					{
						type: "text",
						text: `msg-${i}`,
						...(i === 10 ? { cache_control: { type: "ephemeral" } } : {}),
					},
				],
			}),
		);
		messages.push({ role: "system", content: [], output_config: { effort: "high" } });

		const res = optimizeAnthropicPayload(
			{
				model: "claude-opus-5-5",
				tools: [
					{ name: "Read", input_schema: { type: "object" } },
					{
						name: "Bash",
						input_schema: { type: "object" },
						cache_control: { type: "ephemeral" },
					},
				],
				system: [
					{
						type: "text",
						text: "x-anthropic-billing-header: cc_version=2.1.336.abc; cc_entrypoint=cli; cch=00000;",
					},
					{
						type: "text",
						text: "You are a Claude agent, built on Anthropic's Claude Agent SDK.",
					},
					{
						type: "text",
						text: piSystem,
						cache_control: { type: "ephemeral" },
					},
				],
				messages,
			},
			{ ttlMode: "5m" },
		);

		expect(res.breakpointsTrimmed).toBe(0);
		const outMsgs = res.payload.messages as Array<{
			content: Array<{ cache_control?: unknown }>;
		}>;
		// Anchor at index 7 survives AND tail at index 10 survives!
		expect(outMsgs[7].content[0].cache_control).toEqual({ type: "ephemeral" });
		expect(outMsgs[10].content[0].cache_control).toEqual({ type: "ephemeral" });
	});

	it("Bug 4: thinking-binding ignores quarantined system ticks and shuffled tool schemas", async () => {
		const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
		const branch: Array<{ type: string; customType: string; data: unknown }> = [];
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
		registerThinkingBinding(fakePi, telemetry, process.env, stabilizer);

		const ctx = {
			model: { api: "anthropic-messages" },
			sessionManager: { getSessionId: () => "tb-sess", getBranch: () => branch },
		};

		const merged = mergeClaudeCodeOptions(
			{
				sessionId: "tb-sess",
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
			{ messages: [{ role: "user", content: "hello world test prompt", timestamp: 1 }] },
			undefined,
			telemetry,
			stabilizer,
		);

		handlers.get("context")?.[0]?.(
			{ type: "context", messages: [{ role: "user", content: "hi" }] },
			ctx,
		);
		await merged.onPayload?.(
			{
				model: "claude-opus-5-5",
				tools: [
					{
						name: "Read",
						input_schema: {
							type: "object",
							properties: { a: { type: "string" }, b: { type: "string" } },
						},
					},
					{
						name: "Bash",
						input_schema: { type: "object" },
						cache_control: { type: "ephemeral" },
					},
				],
				system: [
					{
						type: "text",
						text: "L1\nL2\nL3\nL4\nL5\nL6\nClock: 18:01",
						cache_control: { type: "ephemeral" },
					},
				],
				messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
			},
		);

		// Turn 2: shuffled tools + minor system clock tick -> thinking MUST stay intact!
		handlers.get("context")?.[0]?.(
			{
				type: "context",
				messages: [
					{ role: "user", content: "hi" },
					{
						role: "assistant",
						timestamp: 1000,
						content: [
							{ type: "thinking", thinking: "deep", signature: "sig1" },
							{ type: "text", text: "ok" },
						],
					},
					{ role: "user", content: "next" },
				],
			},
			ctx,
		);
		const out2 = (await merged.onPayload?.(
			{
				model: "claude-opus-5-5",
				tools: [
					{ name: "Bash", input_schema: { type: "object" } },
					{
						name: "Read",
						input_schema: {
							type: "object",
							properties: { b: { type: "string" }, a: { type: "string" } },
						},
						cache_control: { type: "ephemeral" },
					},
				],
				system: [
					{
						type: "text",
						text: "L1\nL2\nL3\nL4\nL5\nL6\nClock: 18:02",
						cache_control: { type: "ephemeral" },
					},
				],
				messages: [
					{ role: "user", content: [{ type: "text", text: "hi" }] },
					{
						role: "assistant",
						content: [
							{ type: "thinking", thinking: "deep", signature: "sig1" },
							{ type: "text", text: "ok" },
						],
					},
					{ role: "user", content: [{ type: "text", text: "next" }] },
				],
			},
		)) as { messages: Array<{ content: Array<{ type: string }> }> };

		expect(out2.messages[1].content.map((b) => b.type)).toEqual([
			"thinking",
			"text",
		]);
		expect(telemetry.snapshot().thinkingBlocksStripped).toBe(0);
	});
});

describe("warm-cache breakeven microcompaction", () => {
	it("skips small warm reclaims and triggers + persists once threshold is crossed", () => {
		const handlers = new Map<string, (...args: unknown[]) => unknown>();
		const branch: Array<{ type: string; customType: string; data: unknown }> = [];
		const fakePi = {
			on: (name: string, fn: (...args: unknown[]) => unknown) => {
				handlers.set(name, fn);
			},
			appendEntry: (customType: string, data: unknown) => {
				branch.push({ type: "custom", customType, data });
			},
		} as unknown as ExtensionAPI;

		const telemetry = new PiBlackTelemetry();
		const now = 5_000_000;
		registerMicrocompact(
			fakePi,
			telemetry,
			{
				PI_BLACK_MICROCOMPACT: "1",
				PI_BLACK_WARM_MICROCOMPACT: "breakeven",
				PI_BLACK_WARM_MIN_RECLAIM_TOKENS: "10000",
			},
			() => now,
		);
		// Cache is WARM (last response 10s ago).
		telemetry.recordResponse(200, new Headers(), now - 10_000);

		const ctx = {
			model: { api: "anthropic-messages" },
			sessionManager: { getSessionId: () => "be-sess", getBranch: () => branch },
		};

		const makeMsgs = (bodyChars: number) => {
			const out: Array<Record<string, unknown>> = [];
			for (let i = 1; i <= 6; i++) {
				out.push(
					{
						role: "assistant",
						content: [{ type: "toolCall", id: `be_${i}`, name: "bash", arguments: {} }],
					},
					{
						role: "toolResult",
						toolCallId: `be_${i}`,
						toolName: "bash",
						content: [{ type: "text", text: "Y".repeat(bodyChars) }],
					},
				);
			}
			return out;
		};

		// Small payloads (2 * 2000 chars = ~1000 tok < 10,000 threshold) -> skipped while warm!
		const smallRes = handlers.get("context")?.(
			{ type: "context", messages: makeMsgs(2_000) },
			ctx,
		);
		expect(smallRes).toBeUndefined();

		// Large payloads (2 * 24,000 chars = ~12,000 tok >= 10,000 threshold) -> triggers & persists!
		const bigMsgs = makeMsgs(24_000);
		const bigRes = handlers.get("context")?.(
			{ type: "context", messages: structuredClone(bigMsgs) },
			ctx,
		) as { messages: Array<{ content: Array<{ text: string }> }> };
		expect(bigRes).toBeDefined();
		expect(bigRes.messages[1].content[0].text).toContain("[Tool output cleared");

		// Next warm turn: exact same tombstone replayed!
		const replayRes = handlers.get("context")?.(
			{ type: "context", messages: structuredClone(bigMsgs) },
			ctx,
		) as { messages: Array<{ content: Array<{ text: string }> }> };
		expect(replayRes.messages[1].content[0].text).toBe(
			bigRes.messages[1].content[0].text,
		);
	});

	it("strips downstream thinking blocks on the same turn microcompact clears toolResults and replays identically", () => {
		const handlers = new Map<string, (...args: unknown[]) => unknown>();
		const branch: Array<{ type: string; customType: string; data: unknown }> = [];
		const fakePi = {
			on: (name: string, fn: (...args: unknown[]) => unknown) => {
				handlers.set(name, fn);
			},
			appendEntry: (customType: string, data: unknown) => {
				branch.push({ type: "custom", customType, data });
			},
		} as unknown as ExtensionAPI;

		const telemetry = new PiBlackTelemetry();
		let now = 1_000_000;
		registerMicrocompact(
			fakePi,
			telemetry,
			{ PI_BLACK_MICROCOMPACT: "1" },
			() => now,
		);

		const agentMessages: Array<Record<string, unknown>> = [];
		for (let i = 1; i <= 6; i++) {
			agentMessages.push(
				{ role: "user", content: [{ type: "text", text: `Prompt ${i}` }] },
				{
					role: "assistant",
					timestamp: i * 1000,
					content: [
						{ type: "thinking", thinking: `think-${i}`, signature: `sig-${i}` },
						{
							type: "toolCall",
							id: `tc_${i}`,
							name: "bash",
							arguments: { command: `cmd ${i}` },
						},
					],
				},
				{
					role: "toolResult",
					toolCallId: `tc_${i}`,
					toolName: "bash",
					content: [{ type: "text", text: "X".repeat(2_000) }],
				},
			);
		}
		const ctx = {
			model: { api: "anthropic-messages" },
			sessionManager: {
				getSessionId: () => "mc-think-sess",
				getBranch: () => branch,
			},
		};

		// Turn 1 establishes warm cache
		telemetry.recordResponse(200, new Headers(), now, "mc-think-sess");
		const runContext = (msgs: Array<Record<string, unknown>>) => {
			const cloned = structuredClone(msgs);
			const res = handlers.get("context")?.(
				{ type: "context", messages: cloned },
				ctx,
			) as { messages?: Array<Record<string, unknown>> } | undefined;
			return res?.messages ?? cloned;
		};

		// Turn 2 (cold): clears tc_1 and tc_2 (indices 2 and 5).
		// Assistant #1 (index 1, BEFORE index 2) must KEEP thinking.
		// Assistants #2..#6 (indices 4, 7, 10, 13, 16, AFTER index 2) must have thinking STRIPPED on Turn 2!
		now += 6 * 60 * 1000;
		const turn2 = runContext(agentMessages);
		telemetry.recordResponse(200, new Headers(), now, "mc-think-sess");

		expect(
			(turn2[1].content as Array<{ type: string }>).map((b) => b.type),
		).toEqual(["thinking", "toolCall"]);
		for (const idx of [4, 7, 10, 13, 16]) {
			expect(
				(turn2[idx].content as Array<{ type: string }>).map((b) => b.type),
			).toEqual(["toolCall"]);
		}

		// Turn 3 (warm, 10s later): new assistant #7 appended with fresh thinking.
		// Replay must keep #1 and #7 thinking intact, and keep #2..#6 thinking stripped!
		now += 10_000;
		const turn3Input = [
			...agentMessages,
			{
				role: "assistant",
				timestamp: 7000,
				content: [
					{ type: "thinking", thinking: "think-7", signature: "sig-7" },
					{ type: "text", text: "done" },
				],
			},
		];
		const turn3 = runContext(turn3Input);
		expect(
			(turn3[1].content as Array<{ type: string }>).map((b) => b.type),
		).toEqual(["thinking", "toolCall"]);
		for (const idx of [4, 7, 10, 13, 16]) {
			expect(
				(turn3[idx].content as Array<{ type: string }>).map((b) => b.type),
			).toEqual(["toolCall"]);
		}
		expect(
			(turn3[18].content as Array<{ type: string }>).map((b) => b.type),
		).toEqual(["thinking", "text"]);
	});
});
