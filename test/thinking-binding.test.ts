import type { Api, Model, Provider } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import piBlack from "../extensions/pi-black.ts";
import { wrapAnthropicProvider } from "../src/anthropic-provider.ts";
import {
	CACHE_TTL_ENTRY_TYPE,
	currentCacheTtl,
	readCacheTtl,
	registerCacheTtl,
} from "../src/cache-ttl.ts";
import {
	scrubStockHarnessIdentity,
	transformClaudeCodePayload,
} from "../src/claude-code-protocol.ts";
import { PiBlackTelemetry } from "../src/telemetry.ts";
import {
	BINDING_ENTRY_TYPE,
	fingerprintPrefix,
	readBindingState,
	registerThinkingBinding,
	reportsPrefixMismatch,
	stripPayloadThinking,
	stripStaleThinking,
} from "../src/thinking-binding.ts";

describe("thinking-block signature binding", () => {
	it("masks per-request cch in system[0] while detecting real prefix changes", () => {
		const base = {
			system: [
				{
					type: "text",
					text: "x-anthropic-billing-header: cc_version=2.1.336.b06; cc_entrypoint=cli; cch=12345;",
				},
				{ type: "text", text: "System prompt" },
			],
			tools: [{ name: "Read" }],
			messages: [{ role: "user", content: "hi" }],
		};
		const differentCch = {
			...base,
			system: [
				{
					type: "text",
					text: "x-anthropic-billing-header: cc_version=2.1.336.b06; cc_entrypoint=cli; cch=abcde;",
				},
				{ type: "text", text: "System prompt" },
			],
		};
		const withAttribution = {
			...base,
			system: [
				{
					type: "text",
					text: "x-anthropic-billing-header: cc_version=2.1.336.b06; cc_entrypoint=cli; cch=9f8e7; cc_prompt_id=a0f3dbf2-69a2-4af0-a3d0-325c28366a17; cc_turn_origin=human; cc_prompt_index=2; cc_turn_index=2;",
				},
				{ type: "text", text: "System prompt" },
			],
		};
		const differentVersion = {
			...base,
			system: [
				{
					type: "text",
					text: "x-anthropic-billing-header: cc_version=2.1.337.b06; cc_entrypoint=cli; cch=12345;",
				},
				{ type: "text", text: "System prompt" },
			],
		};
		const differentTools = {
			...base,
			tools: [{ name: "Read" }, { name: "Bash" }],
		};

		expect(fingerprintPrefix(base)).toBe(fingerprintPrefix(differentCch));
		expect(fingerprintPrefix(base)).toBe(fingerprintPrefix(withAttribution));
		expect(fingerprintPrefix(base)).not.toBe(
			fingerprintPrefix(differentVersion),
		);
		expect(fingerprintPrefix(base)).not.toBe(fingerprintPrefix(differentTools));
	});

	it("strips thinking from mixed assistant messages while leaving thinking-only messages intact", () => {
		const res = stripPayloadThinking({
			messages: [
				{
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "secret", signature: "sig1" },
						{ type: "redacted_thinking", data: "opaque" },
						{ type: "text", text: "visible" },
					],
				},
				{
					role: "assistant",
					content: [{ type: "thinking", thinking: "only-thinking" }],
				},
			],
		});
		expect(res.stripped).toBe(2);
		expect(res.payload.messages[0]?.content).toEqual([
			{ type: "text", text: "visible" },
		]);
		expect(res.payload.messages[1]?.content).toEqual([
			{ type: "thinking", thinking: "only-thinking" },
		]);
	});

	it("detects Anthropic prefix_binding_mismatch diagnostic", () => {
		expect(
			reportsPrefixMismatch({
				role: "assistant",
				diagnostics: [
					{
						type: "anthropic_input_transformations",
						details: {
							transformations: [
								{
									type: "thinking_dropped",
									reason: "prefix_binding_mismatch",
								},
							],
						},
					},
				],
			}),
		).toBe(true);
		expect(reportsPrefixMismatch({ role: "assistant", diagnostics: [] })).toBe(
			false,
		);
	});

	it("strips stale thinking via context/before_provider_request and handles message_end fallback", () => {
		const handlers = new Map<string, (...args: unknown[]) => unknown>();
		const branch: Array<{ type: string; customType?: string; data?: unknown }> =
			[];
		const telemetry = new PiBlackTelemetry();
		const fakePi = {
			on: (name: string, fn: (...args: unknown[]) => unknown) => {
				handlers.set(name, fn);
			},
			appendEntry: (customType: string, data: unknown) => {
				branch.push({ type: "custom", customType, data });
			},
		} as unknown as ExtensionAPI;

		registerThinkingBinding(fakePi, telemetry, {});
		const ctx = {
			model: { api: "anthropic-messages" },
			sessionManager: { getBranch: () => branch },
		};

		const msg1 = {
			role: "assistant",
			timestamp: 100,
			content: [
				{ type: "thinking", thinking: "t1" },
				{ type: "text", text: "a1" },
			],
		};
		const msg2 = {
			role: "assistant",
			timestamp: 200,
			content: [
				{ type: "thinking", thinking: "t2" },
				{ type: "text", text: "a2" },
			],
		};

		// Turn 1: initial fingerprint recorded, nothing stripped
		expect(handlers.get("context")?.({ messages: [msg1] }, ctx)).toBeUndefined();
		const payload1 = {
			system: [{ type: "text", text: "sys-v1" }],
			tools: [{ name: "Read" }],
			messages: [
				{
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "t1" },
						{ type: "text", text: "a1" },
					],
				},
			],
		};
		expect(
			handlers.get("before_provider_request")?.({ payload: payload1 }, ctx),
		).toBeUndefined();
		expect(readBindingState(branch)?.staleThrough).toBeUndefined();

		// Turn 2: system changes -> strips outgoing payload thinking & records staleThrough=100
		const payload2 = {
			...payload1,
			system: [{ type: "text", text: "sys-v2" }],
		};
		const patched = handlers.get("before_provider_request")?.(
			{ payload: payload2 },
			ctx,
		) as { messages: Array<{ content: unknown[] }> };
		expect(patched.messages[0]?.content).toEqual([
			{ type: "text", text: "a1" },
		]);
		expect(readBindingState(branch)?.staleThrough).toBe(100);
		expect(telemetry.snapshot().thinkingBlocksStripped).toBe(1);

		// Turn 3: context strips msg1 (<=100) but keeps msg2 (>100)
		const ctxResult = handlers.get("context")?.(
			{ messages: [msg1, msg2] },
			ctx,
		) as { messages: Array<{ content: unknown[] }> };
		expect(ctxResult.messages[0]?.content).toEqual([
			{ type: "text", text: "a1" },
		]);
		expect(ctxResult.messages[1]?.content).toEqual(msg2.content);
		expect(telemetry.snapshot().thinkingBlocksStripped).toBe(2);

		// message_end fallback updates staleThrough to newestAssistant (200)
		handlers.get("message_end")?.(
			{
				message: {
					role: "assistant",
					diagnostics: [
						{
							type: "anthropic_input_transformations",
							details: {
								transformations: [
									{
										type: "thinking_dropped",
										reason: "prefix_binding_mismatch",
									},
								],
							},
						},
					],
				},
			},
			ctx,
		);
		expect(readBindingState(branch)?.staleThrough).toBe(200);
		expect(
			branch.filter((e) => e.customType === BINDING_ENTRY_TYPE).length,
		).toBeGreaterThanOrEqual(3);
	});

	it("respects PI_BLACK_THINKING_BINDING=0 opt-out", () => {
		const handlers = new Map<string, (...args: unknown[]) => unknown>();
		const branch: Array<{ type: string; customType?: string; data?: unknown }> =
			[];
		const fakePi = {
			on: (name: string, fn: (...args: unknown[]) => unknown) => {
				handlers.set(name, fn);
			},
			appendEntry: (customType: string, data: unknown) => {
				branch.push({ type: "custom", customType, data });
			},
		} as unknown as ExtensionAPI;

		registerThinkingBinding(fakePi, undefined, {
			PI_BLACK_THINKING_BINDING: "0",
		});
		handlers.get("before_provider_request")?.(
			{
				payload: {
					system: [{ type: "text", text: "sys" }],
					messages: [{ role: "user", content: "hi" }],
				},
			},
			{
				model: { api: "anthropic-messages" },
				sessionManager: { getBranch: () => branch },
			},
		);
		expect(branch).toHaveLength(0);
	});

	it("stripStaleThinking returns undefined when nothing matches cutoff", () => {
		expect(
			stripStaleThinking(
				[
					{
						role: "assistant",
						timestamp: 500,
						content: [
							{ type: "thinking", thinking: "fresh" },
							{ type: "text", text: "ok" },
						],
					},
				],
				100,
			),
		).toBeUndefined();
	});

	it("marks kept pre-compaction assistant thinking blocks stale on session_compact", () => {
		const handlers = new Map<string, (...args: unknown[]) => unknown>();
		const branch: Array<{ type: string; customType?: string; data?: unknown; message?: unknown }> =
			[];
		const telemetry = new PiBlackTelemetry();
		const fakePi = {
			on: (name: string, fn: (...args: unknown[]) => unknown) => {
				handlers.set(name, fn);
			},
			appendEntry: (customType: string, data: unknown) => {
				branch.push({ type: "custom", customType, data });
			},
		} as unknown as ExtensionAPI;

		registerThinkingBinding(fakePi, telemetry, {});
		const ctx = {
			model: { api: "anthropic-messages" },
			sessionManager: {
				getSessionId: () => "compact-sess",
				getBranch: () => branch,
			},
		};

		const keptAsst = {
			role: "assistant",
			timestamp: 250,
			content: [
				{ type: "thinking", thinking: "pre-compact-thought", signature: "old" },
				{ type: "text", text: "kept reply" },
			],
		};
		// Establish baseline fingerprint before compaction
		handlers.get("context")?.({ messages: [keptAsst] }, ctx);
		handlers.get("before_provider_request")?.(
			{
				payload: {
					system: [{ type: "text", text: "sys-v1" }],
					tools: [{ name: "Read" }],
					messages: [{ role: "user", content: "hi" }],
				},
			},
			ctx,
		);
		// Compaction happens while keeping keptAsst
		branch.push({ type: "message", message: keptAsst });
		handlers.get("session_compact")?.({}, ctx);

		// Next turn's context must immediately strip keptAsst's pre-compaction thinking!
		const ctxResult = handlers.get("context")?.(
			{
				messages: [
					{ role: "user", content: "<summary>compacted</summary>" },
					keptAsst,
				],
			},
			ctx,
		) as { messages: Array<{ content: unknown[] }> } | undefined;
		expect(ctxResult).toBeDefined();
		expect(ctxResult?.messages[1]?.content).toEqual([
			{ type: "text", text: "kept reply" },
		]);
	});

	it("strips only from the earliest mismatched path onward in message_end (preserving earlier cached thinking)", () => {
		const handlers = new Map<string, (...args: unknown[]) => unknown>();
		const branch: Array<{ type: string; customType?: string; data?: unknown }> =
			[];
		const telemetry = new PiBlackTelemetry();
		const fakePi = {
			on: (name: string, fn: (...args: unknown[]) => unknown) => {
				handlers.set(name, fn);
			},
			appendEntry: (customType: string, data: unknown) => {
				branch.push({ type: "custom", customType, data });
			},
		} as unknown as ExtensionAPI;

		registerThinkingBinding(fakePi, telemetry, {});
		const ctx = {
			model: { api: "anthropic-messages" },
			sessionManager: {
				getSessionId: () => "path-aware-sess",
				getBranch: () => branch,
			},
		};

		const asst1 = {
			role: "assistant",
			timestamp: 100,
			content: [
				{ type: "thinking", thinking: "old-valid", signature: "s1" },
				{ type: "text", text: "r1" },
			],
		};
		const asst2 = {
			role: "assistant",
			timestamp: 200,
			content: [
				{ type: "thinking", thinking: "mismatched", signature: "s2" },
				{ type: "text", text: "r2" },
			],
		};
		const asst3 = {
			role: "assistant",
			timestamp: 300,
			content: [
				{ type: "thinking", thinking: "turn-n-reply", signature: "s3" },
				{ type: "text", text: "r3" },
			],
		};

		// Turn N: context has asst1 and asst2; outgoing payload places them at indices 1 and 3.
		handlers.get("context")?.(
			{
				messages: [
					{ role: "user", content: "u1" },
					asst1,
					{ role: "user", content: "u2" },
					asst2,
					{ role: "user", content: "u3" },
				],
			},
			ctx,
		);
		handlers.get("before_provider_request")?.(
			{
				payload: {
					system: [{ type: "text", text: "sys" }],
					tools: [{ name: "Read" }],
					messages: [
						{ role: "user", content: "u1" },
						{ role: "assistant", content: asst1.content },
						{ role: "user", content: "u2" },
						{ role: "assistant", content: asst2.content },
						{ role: "user", content: "u3" },
					],
				},
			},
			ctx,
		);

		// Anthropic reports ONLY messages.3.content.0 mismatched (asst2, NOT asst1!)
		handlers.get("message_end")?.(
			{
				message: {
					...asst3,
					diagnostics: [
						{
							type: "anthropic_input_transformations",
							details: {
								transformations: [
									{
										type: "thinking_dropped",
										path: "messages.3.content.0",
										reason: "prefix_binding_mismatch",
									},
								],
							},
						},
					],
				},
			},
			ctx,
		);

		// Turn N+1: asst1 MUST keep its thinking (cache preserved!),
		// while asst2 AND asst3 (to prevent chain reaction) are stripped.
		const nextCtx = handlers.get("context")?.(
			{
				messages: [
					{ role: "user", content: "u1" },
					asst1,
					{ role: "user", content: "u2" },
					asst2,
					{ role: "user", content: "u3" },
					asst3,
				],
			},
			ctx,
		) as { messages: Array<{ content: unknown[] }> } | undefined;

		expect(nextCtx).toBeDefined();
		expect(nextCtx?.messages[1]?.content).toEqual(asst1.content);
		expect(nextCtx?.messages[3]?.content).toEqual([{ type: "text", text: "r2" }]);
		expect(nextCtx?.messages[5]?.content).toEqual([{ type: "text", text: "r3" }]);
	});
});

describe("stock Pi harness identity scrubbing", () => {
	it("replaces exact stock Pi sentences without mangling unrelated pi mentions", async () => {
		const input =
			"You are a coding assistant running inside pi, a coding agent harness.\nTarget device: Raspberry Pi 5 (pi = 3.14159, ~/.pi/agent).";
		const scrubbed = scrubStockHarnessIdentity(input);
		expect(scrubbed).toContain(
			"You are Claude Code, Anthropic's official CLI for Claude.",
		);
		expect(scrubbed).toContain("Raspberry Pi 5 (pi = 3.14159, ~/.pi/agent).");

		const transformed = await transformClaudeCodePayload(
			{
				system: [
					{
						type: "text",
						text: "You are an expert coding assistant operating inside pi, a coding agent harness.",
						cache_control: { type: "ephemeral" },
					},
				],
				messages: [{ role: "user", content: "hello world from pi test" }],
			},
			{ messages: [] },
			"session-1",
			undefined,
		);
		const sys = transformed.system as Array<{
			text: string;
			cache_control?: unknown;
		}>;
		expect(sys[2]).toEqual({
			type: "text",
			text: "You are Claude Code, Anthropic's official CLI for Claude.",
			cache_control: { type: "ephemeral" },
		});

		const optOut = await transformClaudeCodePayload(
			{
				system: [
					{
						type: "text",
						text: "You are a coding assistant running inside pi, a coding agent harness.",
					},
				],
				messages: [{ role: "user", content: "hello" }],
			},
			{ messages: [] },
			"session-1",
			undefined,
			{ scrubHarnessIdentity: false },
		);
		expect((optOut.system as Array<{ text: string }>)[2]?.text).toBe(
			"You are a coding assistant running inside pi, a coding agent harness.",
		);
	});
});

describe("injected options.client guard", () => {
	it("skips OAuth shaping when caller passes a custom Anthropic SDK client", () => {
		let receivedOptions: unknown;
		let receivedModel: Model<Api> | undefined;
		const fakeProvider = {
			id: "anthropic",
			name: "Anthropic",
			stream: ((model, _context, options) => {
				receivedModel = model;
				receivedOptions = options;
				return {} as ReturnType<Provider["stream"]>;
			}) as Provider["stream"],
			streamSimple: ((model, _context, options) => {
				receivedModel = model;
				receivedOptions = options;
				return {} as ReturnType<Provider["streamSimple"]>;
			}) as Provider["streamSimple"],
		} as unknown as Provider;

		const wrapped = wrapAnthropicProvider(fakeProvider, undefined);
		const model = {
			id: "claude-sonnet-4-6",
			provider: "anthropic",
			api: "anthropic-messages",
			compat: { supportsMessageThreads: true },
		} as unknown as Model<Api>;
		const customClient = { custom: true };
		const opts = {
			apiKey: "sk-ant-oat01-fake-token",
			client: customClient,
			headers: { "x-custom": "1" },
		} as unknown as Parameters<Provider["stream"]>[2];

		wrapped.stream(
			model,
			{ messages: [] } as unknown as Parameters<Provider["stream"]>[1],
			opts,
		);
		expect(receivedOptions).toBe(opts);
		expect(receivedModel).toBe(model);
	});
});

describe("cache TTL session toggle", () => {
	it("defaults to 5m TTL and restores saved session TTL", () => {
		const env: NodeJS.ProcessEnv = {};
		const handlers = new Map<string, (...args: unknown[]) => unknown>();
		const statuses: Array<[string, string | undefined]> = [];
		const fakePi = {
			on: (name: string, fn: (...args: unknown[]) => unknown) => {
				handlers.set(name, fn);
			},
		} as unknown as ExtensionAPI;

		registerCacheTtl(fakePi, env);
		const branch: unknown[] = [];
		const ctx = {
			hasUI: true,
			ui: {
				setStatus: (k: string, v: string | undefined) => statuses.push([k, v]),
			},
			sessionManager: { getBranch: () => branch },
		};

		// No saved entry -> stays in default "5m" mode without forcing PI_CACHE_RETENTION
		handlers.get("session_start")?.({}, ctx);
		expect(env.PI_CACHE_RETENTION).toBeUndefined();
		expect(currentCacheTtl(env)).toBe("5m");
		expect(statuses.at(-1)).toEqual(["pi-black-cache-ttl", undefined]);

		// Saved "1h" entry -> restores "long" and sets status pill
		branch.push({
			type: "custom",
			customType: CACHE_TTL_ENTRY_TYPE,
			data: { ttl: "1h" },
		});
		expect(readCacheTtl(branch)).toBe("1h");
		handlers.get("session_start")?.({}, ctx);
		expect(env.PI_CACHE_RETENTION).toBe("long");
		expect(currentCacheTtl(env)).toBe("1h");
		expect(statuses.at(-1)).toEqual(["pi-black-cache-ttl", "cache:1h"]);
	});

	it("cycles and sets cache TTL via /pi-black ttl [auto|5m|1h]", async () => {
		const previousRetention = process.env.PI_CACHE_RETENTION;
		const previousBlackTtl = process.env.PI_BLACK_CACHE_TTL;
		const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
		delete process.env.PI_CACHE_RETENTION;
		delete process.env.PI_BLACK_CACHE_TTL;
		process.env.PI_CODING_AGENT_DIR = "/nonexistent-pi-black-test-dir";
		try {
			const commands = new Map<
				string,
				{ handler: (args: string, ctx: unknown) => Promise<void> }
			>();
			const appended: Array<[string, unknown]> = [];
			const notifications: Array<[string, string]> = [];
			const statuses: Array<[string, string | undefined]> = [];

			const fakePi = {
				registerProvider: () => {},
				on: () => {},
				appendEntry: (customType: string, data: unknown) => {
					appended.push([customType, data]);
				},
				registerCommand: (
					name: string,
					def: { handler: (args: string, ctx: unknown) => Promise<void> },
				) => {
					commands.set(name, def);
				},
			} as unknown as ExtensionAPI;

			piBlack(fakePi);
			const cmd = commands.get("pi-black");
			expect(cmd).toBeDefined();

			const ctx = {
				cwd: process.cwd(),
				hasUI: true,
				ui: {
					notify: (msg: string, level: string) =>
						notifications.push([msg, level]),
					setStatus: (k: string, v: string | undefined) =>
						statuses.push([k, v]),
				},
			};

			// Cycle 5m -> auto -> 1h
			await cmd?.handler("ttl", ctx);
			expect(process.env.PI_CACHE_RETENTION).toBeUndefined();
			expect(appended.at(-1)).toEqual([CACHE_TTL_ENTRY_TYPE, { ttl: "auto" }]);
			expect(statuses.at(-1)).toEqual(["pi-black-cache-ttl", "cache:auto"]);

			await cmd?.handler("ttl", ctx);
			expect(process.env.PI_CACHE_RETENTION).toBe("long");
			expect(appended.at(-1)).toEqual([CACHE_TTL_ENTRY_TYPE, { ttl: "1h" }]);
			expect(statuses.at(-1)).toEqual(["pi-black-cache-ttl", "cache:1h"]);

			// Explicit 5m
			await cmd?.handler("ttl 5m", ctx);
			expect(process.env.PI_CACHE_RETENTION).toBe("short");
			expect(appended.at(-1)).toEqual([CACHE_TTL_ENTRY_TYPE, { ttl: "5m" }]);
			expect(statuses.at(-1)).toEqual(["pi-black-cache-ttl", undefined]);

			// Explicit auto
			await cmd?.handler("ttl auto", ctx);
			expect(process.env.PI_CACHE_RETENTION).toBeUndefined();
			expect(appended.at(-1)).toEqual([CACHE_TTL_ENTRY_TYPE, { ttl: "auto" }]);
			expect(statuses.at(-1)).toEqual(["pi-black-cache-ttl", "cache:auto"]);

			// Invalid argument
			await cmd?.handler("ttl 2h", ctx);
			expect(notifications.at(-1)?.[1]).toBe("error");
		} finally {
			if (previousRetention === undefined) {
				delete process.env.PI_CACHE_RETENTION;
			} else {
				process.env.PI_CACHE_RETENTION = previousRetention;
			}
			if (previousBlackTtl === undefined) {
				delete process.env.PI_BLACK_CACHE_TTL;
			} else {
				process.env.PI_BLACK_CACHE_TTL = previousBlackTtl;
			}
			if (previousAgentDir === undefined) {
				delete process.env.PI_CODING_AGENT_DIR;
			} else {
				process.env.PI_CODING_AGENT_DIR = previousAgentDir;
			}
		}
	});
});
