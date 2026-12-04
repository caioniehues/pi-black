import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import piBlackExtension from "../extensions/pi-black.ts";
import {
	COMPACT_BETA,
	createClaudeCodeFetch,
	resolveServerCompactTrigger,
	ServerCompactionStore,
	sharedCompactionStore,
	transformClaudeCodePayload,
} from "../src/claude-code-protocol.ts";
import { FILES_API_BETA, FilesApiImageOffloader } from "../src/files-api.ts";
import {
	estimateImageTokens,
	registerMicrocompact,
} from "../src/microcompact.ts";
import {
	PREFIX_STABILIZER_ENTRY_TYPE,
	PrefixStabilizer,
	readPrefixStabilizerState,
} from "../src/prefix-stabilizer.ts";
import { PiBlackTelemetry } from "../src/telemetry.ts";

function makePngBase64(width: number, height: number, padBytes = 0): string {
	// Valid PNG signature + IHDR chunk header (first 24 bytes carry width/height)
	const buf = Buffer.alloc(32 + padBytes);
	buf[0] = 0x89;
	buf[1] = 0x50;
	buf[2] = 0x4e;
	buf[3] = 0x47;
	buf[4] = 0x0d;
	buf[5] = 0x0a;
	buf[6] = 0x1a;
	buf[7] = 0x0a;
	buf.writeUInt32BE(13, 8);
	buf.write("IHDR", 12, "ascii");
	buf.writeUInt32BE(width, 16);
	buf.writeUInt32BE(height, 20);
	return buf.toString("base64");
}

function createFakePi() {
	const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
	const appended: Array<{ type: string; customType: string; data: unknown }> = [];
	const pi = {
		on(event: string, fn: (event: unknown, ctx: unknown) => unknown) {
			const list = handlers.get(event) ?? [];
			list.push(fn);
			handlers.set(event, list);
		},
		appendEntry(customType: string, data: unknown) {
			appended.push({ type: "custom", customType, data });
		},
		registerProvider() {},
		registerCommand() {},
	};
	const emit = (event: string, payload: unknown, ctx?: unknown) => {
		let lastResult: unknown;
		for (const fn of handlers.get(event) ?? []) {
			const res = fn(payload, ctx);
			if (res !== undefined) lastResult = res;
		}
		return lastResult;
	};
	return { pi: pi as unknown as ExtensionAPI, emit, appended };
}

afterEach(() => {
	sharedCompactionStore.reset();
	delete process.env.PI_BLACK_CONTEXT_MANAGEMENT;
	delete process.env.PI_BLACK_SERVER_COMPACT_TRIGGER;
	delete process.env.PI_BLACK_MAX_IDLE_WARM_PINGS;
});

describe("Part A: Image dedup, vision tokens, and Files API offloading", () => {
	it("estimates PNG vision tokens accurately from IHDR dimensions", () => {
		const shot1160 = makePngBase64(1160, 720);
		expect(estimateImageTokens({ type: "image", data: shot1160 })).toBe(
			Math.round((1160 * 720) / 750),
		);
		const huge2400 = makePngBase64(2400, 1200);
		const scale = 1568 / 2400;
		expect(estimateImageTokens({ type: "image", data: huge2400 })).toBe(
			Math.round((2400 * scale * 1200 * scale) / 750),
		);
		expect(estimateImageTokens({ type: "image", data: "not-a-png" })).toBe(1600);
	});

	it("deduplicates byte-identical images across Read and codemode at ingestion", () => {
		const { pi, emit } = createFakePi();
		const telemetry = new PiBlackTelemetry();
		registerMicrocompact(pi, telemetry, {});
		const ctx = { sessionManager: { getSessionId: () => "img-sess" } };
		const png = makePngBase64(1160, 720, 128);

		// First image passes through untouched
		const first = emit(
			"tool_result",
			{
				toolCallId: "tc-1",
				toolName: "codemode",
				content: [{ type: "image", mimeType: "image/png", data: png }],
			},
			ctx,
		);
		expect(first).toBeUndefined();

		// Identical image from Read is collapsed to a pointer
		const second = emit(
			"tool_result",
			{
				toolCallId: "tc-2",
				toolName: "Read",
				content: [{ type: "image", mimeType: "image/png", data: png }],
			},
			ctx,
		) as { content: Array<{ type: string; text?: string }> };

		expect(second).toBeDefined();
		expect(second.content[0].type).toBe("text");
		expect(second.content[0].text).toContain("Identical image to earlier codemode result");
		// Image dedup has its own counter and must not inflate read dedup.
		expect(telemetry.snapshot().duplicateReadsCollapsed).toBe(0);
		expect(telemetry.snapshot().duplicateImagesCollapsed).toBe(1);
	});

	it("skips the dedup hook entirely for non-OAuth Anthropic requests", () => {
		const { pi, emit } = createFakePi();
		const telemetry = new PiBlackTelemetry();
		registerMicrocompact(pi, telemetry, {});
		const ctx = {
			sessionManager: { getSessionId: () => "apikey-sess" },
			model: { api: "anthropic-messages" },
			modelRegistry: { isUsingOAuth: () => false },
		};
		const png = makePngBase64(1160, 720, 128);
		const first = emit(
			"tool_result",
			{
				toolCallId: "tc-1",
				toolName: "codemode",
				content: [{ type: "image", mimeType: "image/png", data: png }],
			},
			ctx,
		);
		const second = emit(
			"tool_result",
			{
				toolCallId: "tc-2",
				toolName: "Read",
				content: [{ type: "image", mimeType: "image/png", data: png }],
			},
			ctx,
		);
		// API-key request: dedup hook is gated off, so the duplicate survives.
		expect(first).toBeUndefined();
		expect(second).toBeUndefined();
		expect(telemetry.snapshot().duplicateImagesCollapsed).toBe(0);
	});

	it("offloads base64 images via Files API once, caches file_id, and falls back on error", async () => {
		const largePng = makePngBase64(1160, 720, 10_000);
		let uploadCount = 0;
		const seenMessageBodies: Array<{ body: Record<string, unknown>; beta: string | null }> = [];

		const fakeFetch = async (input: string | URL | Request, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.endsWith("/v1/files")) {
				uploadCount++;
				return new Response(JSON.stringify({ id: `file_test_${uploadCount}` }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			const headers = new Headers(init?.headers);
			seenMessageBodies.push({
				body: JSON.parse(String(init?.body)),
				beta: headers.get("anthropic-beta"),
			});
			return new Response(JSON.stringify({ ok: true }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		};

		const offloader = new FilesApiImageOffloader(8 * 1024);
		const wrappedFetch = createClaudeCodeFetch(fakeFetch, {
			filesApiImages: true,
			filesOffloader: offloader,
		});

		const makeBody = () =>
			JSON.stringify({
				model: "claude-sonnet-4-6",
				system: [{ type: "text", text: "x-anthropic-billing-header: cc_version=2.1.332.abc; cc_entrypoint=cli; cch=00000;" }],
				messages: [
					{
						role: "user",
						content: [
							{
								type: "tool_result",
								tool_use_id: "tu_1",
								content: [
									{
										type: "image",
										source: {
											type: "base64",
											media_type: "image/png",
											data: largePng,
										},
									},
								],
							},
						],
					},
				],
			});

		// Turn 1: uploads once and rewrites to file_id
		await wrappedFetch("https://api.anthropic.com/v1/messages?beta=true", {
			method: "POST",
			headers: { "anthropic-beta": "claude-code-20250219" },
			body: makeBody(),
		});
		// Turn 2: same image reuses cached file_id without re-uploading
		await wrappedFetch("https://api.anthropic.com/v1/messages?beta=true", {
			method: "POST",
			headers: { "anthropic-beta": "claude-code-20250219" },
			body: makeBody(),
		});

		expect(uploadCount).toBe(1);
		expect(seenMessageBodies).toHaveLength(2);
		for (const call of seenMessageBodies) {
			expect(call.beta).toContain(FILES_API_BETA);
			const msgs = call.body.messages as Array<{ content: Array<{ content: Array<{ source: Record<string, unknown> }> }> }>;
			expect(msgs[0].content[0].content[0].source).toEqual({
				type: "file",
				file_id: "file_test_1",
			});
		}

		// Graceful fallback when /v1/files fails
		const failingOffloader = new FilesApiImageOffloader(8 * 1024);
		const res = await failingOffloader.offloadPayloadImages(
			makeBody(),
			"https://api.anthropic.com/v1/messages",
			new Headers(),
			async () => new Response("server error", { status: 500 }),
		);
		expect(res.offloadedCount).toBe(0);
		expect(res.body).toContain('"base64"');
	});
});

describe("Part B: Server-side compaction (compact_20260112) + SSE replay", () => {
	it("emits compact_20260112 with clamped trigger and compact-2026-01-12 beta", async () => {
		process.env.PI_BLACK_SERVER_COMPACT_TRIGGER = "10000";
		expect(resolveServerCompactTrigger()).toBe(50_000);

		process.env.PI_BLACK_SERVER_COMPACT_TRIGGER = "120000";
		const out = await transformClaudeCodePayload(
			{
				model: "claude-sonnet-4-6",
				thinking: { type: "adaptive" },
				messages: [{ role: "user", content: "hello" }],
			},
			{ messages: [] },
			"sess-compact",
			undefined,
			{ contextManagement: "compact" },
		);

		expect(out.betas).toContain(COMPACT_BETA);
		const cm = out.context_management as { edits: Array<Record<string, unknown>> };
		expect(cm.edits).toEqual([
			{ type: "clear_thinking_20251015", keep: "all" },
			{
				type: "compact_20260112",
				trigger: { type: "input_tokens", value: 120_000 },
			},
		]);
	});

	it("captures streamed compaction block synchronously via onProviderStreamEvent and replays it on the next turn", () => {
		const store = new ServerCompactionStore();
		const observe = store.createStreamEventObserver("sess-sse", () => 0);
		observe({
			type: "content_block_start",
			index: 0,
			content_block: { type: "compaction", content: "" },
		});
		observe({
			type: "content_block_delta",
			index: 0,
			delta: { type: "compaction_delta", content: "Summary of earlier turns." },
		});
		observe({ type: "content_block_stop", index: 0 });
		observe({
			type: "content_block_start",
			index: 1,
			content_block: { type: "text", text: "" },
		});
		observe({
			type: "content_block_delta",
			index: 1,
			delta: { type: "text_delta", text: "Continuing with your task." },
		});
		observe({ type: "message_stop" });

		// Synchronously dirty immediately on message_stop (before turn_end).
		expect(store.consumeDirtyState("sess-sse")?.records).toHaveLength(1);

		const nextMessages = store.injectCompactionBlocks("sess-sse", [
			{ role: "user", content: "old turn" },
			{
				role: "assistant",
				content: [{ type: "text", text: "Continuing with your task." }],
			},
			{ role: "user", content: "next turn" },
		]);

		const assistant = nextMessages[1] as { content: Array<Record<string, unknown>> };
		expect(assistant.content[0]).toEqual({
			type: "compaction",
			content: "Summary of earlier turns.",
		});
		expect(assistant.content[1]).toEqual({
			type: "text",
			text: "Continuing with your task.",
		});
	});
});

describe("Part C: PrefixStabilizer persistence, CacheWarmer idle cap, subset read dedup", () => {
	it("persists PrefixStabilizer state across /tree and /reload without prefix drift", () => {
		const s1 = new PrefixStabilizer();
		const baseSystem = [
			{ type: "text", text: "Static line 1\nStatic line 2\nStatic line 3\nStatic line 4\nStatic line 5" },
		];
		const mutatedSystem = [
			{ type: "text", text: "Static line 1\nStatic line 2\nStatic line 3\nStatic line 4\nStatic line 5\nDynamic git branch: feat-x" },
		];
		const u1 = { role: "user", content: "first prompt" };
		const a1 = { role: "assistant", content: "ok" };
		const u2 = { role: "user", content: "second prompt" };

		s1.stabilize("s-tree", { system: baseSystem, messages: [u1] });
		const t2 = s1.stabilize("s-tree", {
			system: mutatedSystem,
			messages: [u1, a1, u2],
		});
		expect(t2.quarantined).toBe(true);

		const exported = s1.consumeDirtyState("s-tree");
		expect(exported).toBeDefined();
		// Second consume returns undefined until mutated again
		expect(s1.consumeDirtyState("s-tree")).toBeUndefined();

		const branch = [
			{ type: "custom", customType: PREFIX_STABILIZER_ENTRY_TYPE, data: exported },
		];
		const restored = readPrefixStabilizerState(branch);
		expect(restored).toBeDefined();

		// Simulate fresh stabilizer after /tree or /reload
		const s2 = new PrefixStabilizer();
		s2.restoreState("s-tree", restored);
		const u3 = { role: "user", content: "third prompt" };
		const t3 = s2.stabilize("s-tree", {
			system: mutatedSystem,
			messages: [u1, a1, u2, { role: "assistant", content: "done" }, u3],
		});
		expect(t3.quarantined).toBe(true);
		// Historical u2 still receives the exact replayed <system-update>
		const msgs3 = t3.payload.messages as Array<{ content: string }>;
		expect(msgs3[2].content).toContain("<system-update>");
		expect(msgs3[2].content).toContain("Dynamic git branch: feat-x");
		expect(msgs3[4].content).toBe("third prompt");
	});

	it("caps consecutive unattended CacheWarmer pings and resets on turn_start", () => {
		process.env.PI_BLACK_MAX_IDLE_WARM_PINGS = "2";
		const { pi, emit } = createFakePi();
		piBlackExtension(pi);

		// First 2 idle pings allowed
		expect(emit("cache_warming_decision", { action: "warm" })).toBeUndefined();
		expect(emit("cache_warming_decision", { action: "warm" })).toBeUndefined();
		// 3rd consecutive idle ping is stopped
		expect(emit("cache_warming_decision", { action: "warm" })).toEqual({
			action: "stop",
		});

		// User activity resets the idle counter
		emit("turn_start", {});
		expect(emit("cache_warming_decision", { action: "warm" })).toBeUndefined();
	});

	it("deduplicates subset line-range reads and preserves per-file dirty tracking", () => {
		const { pi, emit } = createFakePi();
		const telemetry = new PiBlackTelemetry();
		registerMicrocompact(pi, telemetry, {});
		const ctx = { sessionManager: { getSessionId: () => "sub-sess" } };

		const lines = Array.from({ length: 40 }, (_, i) => `line ${i + 1}: const value_${i} = "padding-content-for-min-chars";`);
		const fullFile = lines.join("\n");
		const subsetSlice = lines.slice(5, 25).join("\n");

		// Full read of src/a.ts
		emit("tool_call", { toolCallId: "r1", toolName: "Read", input: { path: "src/a.ts" } }, ctx);
		expect(
			emit("tool_result", {
				toolCallId: "r1",
				toolName: "Read",
				input: { path: "src/a.ts" },
				content: [{ type: "text", text: fullFile }],
			}, ctx),
		).toBeUndefined();

		// Editing a DIFFERENT file (src/b.ts) must NOT invalidate src/a.ts
		emit("tool_result", {
			toolCallId: "e1",
			toolName: "Edit",
			input: { path: "src/b.ts" },
			content: [{ type: "text", text: "ok" }],
		}, ctx);

		// Subset read of src/a.ts (lines 6-25) is collapsed
		emit("tool_call", { toolCallId: "r2", toolName: "Read", input: { path: "src/a.ts", offset: 6, limit: 20 } }, ctx);
		const subRes = emit("tool_result", {
			toolCallId: "r2",
			toolName: "Read",
			input: { path: "src/a.ts", offset: 6, limit: 20 },
			content: [{ type: "text", text: subsetSlice }],
		}, ctx) as { content: Array<{ text: string }> };
		expect(subRes).toBeDefined();
		expect(subRes.content[0].text).toContain("already covered by earlier read");

		// Editing src/a.ts invalidates src/a.ts -> next read passes through
		emit("tool_result", {
			toolCallId: "e2",
			toolName: "Edit",
			input: { path: "src/a.ts" },
			content: [{ type: "text", text: "ok" }],
		}, ctx);
		emit("tool_call", { toolCallId: "r3", toolName: "Read", input: { path: "src/a.ts", offset: 6, limit: 20 } }, ctx);
		expect(
			emit("tool_result", {
				toolCallId: "r3",
				toolName: "Read",
				input: { path: "src/a.ts", offset: 6, limit: 20 },
				content: [{ type: "text", text: subsetSlice }],
			}, ctx),
		).toBeUndefined();
	});

	it("ignores nested codemode tool calls for image/read dedup and hygiene while keeping write invalidation", () => {
		const { pi, emit } = createFakePi();
		const telemetry = new PiBlackTelemetry();
		registerMicrocompact(pi, telemetry, {});
		const ctx = { sessionManager: { getSessionId: () => "nested-sess" } };

		const png = makePngBase64(568, 644, 4_000);

		// 1. Nested tools.read() on an image inside codemode must NOT register the hash
		expect(
			emit("tool_result", {
				toolCallId: "cm1/1",
				parentToolCallId: "cm1",
				toolName: "read",
				input: { path: "/tmp/screenshot.png" },
				content: [
					{ type: "text", text: "Read image file [image/png]" },
					{ type: "image", mimeType: "image/png", data: png },
				],
			}, ctx),
		).toBeUndefined();

		// Outer codemode returning the same image via image() MUST pass through untouched
		expect(
			emit("tool_result", {
				toolCallId: "cm1",
				toolName: "codemode",
				content: [
					{ type: "text", text: "[Image saved to /tmp/pi-codemode-abc.png]" },
					{ type: "image", mimeType: "image/png", data: png },
				],
			}, ctx),
		).toBeUndefined();

		// A subsequent top-level duplicate read IS now deduped (since cm1 put it in context)
		const dupImg = emit("tool_result", {
			toolCallId: "r-dup",
			toolName: "read",
			input: { path: "/tmp/screenshot.png" },
			content: [
				{ type: "text", text: "Read image file [image/png]" },
				{ type: "image", mimeType: "image/png", data: png },
			],
		}, ctx) as { content: Array<{ type: string; text?: string }> };
		expect(dupImg).toBeDefined();
		expect(dupImg.content[1].type).toBe("text");
		expect(dupImg.content[1].text).toContain("Identical image to earlier codemode result");

		// 2. Nested tools.read() on text must neither record nor collapse
		const fileText = "const a = 1;\n".repeat(40);
		emit("tool_call", {
			toolCallId: "cm2/1",
			parentToolCallId: "cm2",
			toolName: "read",
			input: { path: "src/x.ts" },
		}, ctx);
		expect(
			emit("tool_result", {
				toolCallId: "cm2/1",
				parentToolCallId: "cm2",
				toolName: "read",
				input: { path: "src/x.ts" },
				content: [{ type: "text", text: fileText }],
			}, ctx),
		).toBeUndefined();

		// Top-level read of src/x.ts passes through because cm2/1 never entered context
		emit("tool_call", { toolCallId: "r-x1", toolName: "read", input: { path: "src/x.ts" } }, ctx);
		expect(
			emit("tool_result", {
				toolCallId: "r-x1",
				toolName: "read",
				input: { path: "src/x.ts" },
				content: [{ type: "text", text: fileText }],
			}, ctx),
		).toBeUndefined();

		// A later nested tools.read() inside codemode still gets raw content (not a dedup pointer)
		expect(
			emit("tool_result", {
				toolCallId: "cm3/1",
				parentToolCallId: "cm3",
				toolName: "read",
				input: { path: "src/x.ts" },
				content: [{ type: "text", text: fileText }],
			}, ctx),
		).toBeUndefined();

		// 3. Nested tools.bash() with ANSI/oversized output must not be modified before JS sees it
		expect(
			emit("tool_result", {
				toolCallId: "cm3/2",
				parentToolCallId: "cm3",
				toolName: "bash",
				content: [{ type: "text", text: `\x1b[32m${"x".repeat(30_000)}\x1b[0m` }],
			}, ctx),
		).toBeUndefined();

		// 4. Nested tools.edit() still invalidates active reads for src/x.ts
		emit("tool_result", {
			toolCallId: "cm3/3",
			parentToolCallId: "cm3",
			toolName: "edit",
			input: { path: "src/x.ts" },
			content: [{ type: "text", text: "ok" }],
		}, ctx);
		emit("tool_call", { toolCallId: "r-x2", toolName: "read", input: { path: "src/x.ts" } }, ctx);
		expect(
			emit("tool_result", {
				toolCallId: "r-x2",
				toolName: "read",
				input: { path: "src/x.ts" },
				content: [{ type: "text", text: fileText }],
			}, ctx),
		).toBeUndefined();
	});
});
