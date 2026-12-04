import type { Provider } from "@earendil-works/pi-ai";
import {
	type ExtensionAPI,
	VERSION,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import piBlack from "../extensions/pi-black.ts";
import {
	isSupportedPiVersion,
	MINIMUM_SUPPORTED_PI_VERSION,
} from "../src/compatibility.ts";

describe("Pi Black extension", () => {
	it("registers the wrapped Anthropic provider with the installed Pi version", () => {
		expect(isSupportedPiVersion(VERSION)).toBe(true);
		if (process.env.EXPECTED_PI_VERSION)
			expect(VERSION).toBe(process.env.EXPECTED_PI_VERSION);
		const registerProvider = vi.fn<(provider: Provider) => void>();

		piBlack({ registerProvider } as unknown as ExtensionAPI);

		expect(registerProvider).toHaveBeenCalledOnce();
		expect(registerProvider.mock.calls[0][0].id).toBe("anthropic");
	});

	it("supports the minimum Pi version and newer stable versions", () => {
		expect(MINIMUM_SUPPORTED_PI_VERSION).toBe("1.8.0");
		for (const version of ["1.8.0", "1.8.1", "1.9.0", "2.0.0"])
			expect(isSupportedPiVersion(version)).toBe(true);
	});

	it("rejects Pi versions below the minimum or with an invalid format", () => {
		for (const version of [
			"0.84.4",
			"1.6.0",
			"1.7.0",
			"1.8",
			"1.8.0-beta.1",
			"invalid",
		])
			expect(isSupportedPiVersion(version)).toBe(false);
	});

	it("wires session_start, turn_end, session_tree, session_compact, and session_shutdown cleanly", async () => {
		const prevStats = process.env.PI_BLACK_PERSIST_STATS;
		const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_BLACK_PERSIST_STATS = "0";
		process.env.PI_CODING_AGENT_DIR = "/nonexistent-pi-black-lifecycle-test";
		try {
			const handlers = new Map<
				string,
				Array<(event: unknown, ctx: unknown) => unknown>
			>();
			const appended: Array<{ type: string; customType: string; data: unknown }> =
				[];
			const notifications: Array<[string, string]> = [];
			const statuses: Array<[string, string | undefined]> = [];
			let registeredProvider: Provider | undefined;

			const fakePi = {
				registerProvider: (provider: Provider) => {
					registeredProvider = provider;
				},
				on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => {
					const list = handlers.get(name) ?? [];
					list.push(fn);
					handlers.set(name, list);
				},
				appendEntry: (customType: string, data: unknown) => {
					appended.push({ type: "custom", customType, data });
				},
				registerCommand: () => {},
			} as unknown as ExtensionAPI;

			piBlack(fakePi);
			expect(registeredProvider?.id).toBe("anthropic");

			const emit = (name: string, event: unknown, ctx: unknown) => {
				for (const fn of handlers.get(name) ?? []) fn(event, ctx);
			};

			const branch: unknown[] = [];
			const ctx = {
				cwd: process.cwd(),
				hasUI: true,
				model: {
					id: "claude-opus-5-5",
					api: "anthropic-messages",
					provider: "anthropic",
				},
				ui: {
					notify: (msg: string, level: string) => notifications.push([msg, level]),
					setStatus: (k: string, v: string | undefined) => statuses.push([k, v]),
				},
				sessionManager: {
					getSessionId: () => "lifecycle-sess",
					getBranch: () => branch,
					getLeafId: () => null,
					getEntries: () => [],
				},
			};

			emit("session_start", { reason: "startup" }, ctx);
			emit(
				"turn_end",
				{
					message: {
						model: "claude-opus-5-5",
						usage: { input: 100, cacheRead: 10_000, cacheWrite: 200 },
					},
				},
				ctx,
			);
			expect(
				statuses.some(
					([k, v]) => k === "pi-black-telemetry" && v?.includes("cache:"),
				),
			).toBe(true);

			// /tree resets drift tracker so switching branches never fires false drift toasts.
			emit("session_tree", { newLeafId: "branch-b" }, ctx);
			emit("session_compact", { fromExtension: false, willRetry: false }, ctx);
			emit("session_shutdown", { reason: "quit" }, ctx);
			expect(statuses.at(-1)).toEqual(["pi-black-telemetry", undefined]);
			expect(notifications.some(([msg]) => msg.includes("prefix drift"))).toBe(
				false,
			);
		} finally {
			if (prevStats === undefined) delete process.env.PI_BLACK_PERSIST_STATS;
			else process.env.PI_BLACK_PERSIST_STATS = prevStats;
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		}
	});
});
