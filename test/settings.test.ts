import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import piBlack from "../extensions/pi-black.ts";
import {
	DEFAULT_CONTEXT_WINDOW_CAP,
	resolveContextWindowCap,
	wrapAnthropicProvider,
} from "../src/anthropic-provider.ts";
import {
	backgroundStartTokens,
	loadPrefixCacheConfig,
} from "../src/prefix-cache.ts";
import {
	applySavedSettingsToEnv,
	findSettingSpec,
	formatSettingsSummary,
	readSavedSettings,
	resetSavedSettings,
	runInteractiveSettingsMenu,
	updateSavedSetting,
} from "../src/settings.ts";

describe("pi-black persistent settings and /pi-black settings command", () => {
	it("persists settings cleanly without clobbering existing pi-black.json keys and respects explicit env overrides", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-black-settings-"));
		const configPath = join(dir, "pi-black.json");
		try {
			// Existing prefixCacheCompaction config must stay untouched.
			writeFileSync(
				configPath,
				JSON.stringify({ prefixCacheCompaction: { enabled: true, backgroundAt: 0.65 } }),
			);

			const env: NodeJS.ProcessEnv = {};
			const res1 = updateSavedSetting(
				"thinkingDisplay",
				"summarized",
				configPath,
				env,
			);
			expect(res1.ok).toBe(true);
			expect(env.PI_BLACK_THINKING_DISPLAY).toBe("summarized");

			const res2 = updateSavedSetting("microcompact", "off", configPath, env);
			expect(res2.ok).toBe(true);
			expect(env.PI_BLACK_MICROCOMPACT).toBe("0");

			const res3 = updateSavedSetting(
				"effortGovernorThreshold",
				"0.75",
				configPath,
				env,
			);
			expect(res3.ok).toBe(true);
			expect(env.PI_BLACK_EFFORT_GOVERNOR_THRESHOLD).toBe("0.75");

			// Validation rejects bad values.
			expect(
				updateSavedSetting("thinkingDisplay", "invalid", configPath, env).ok,
			).toBe(false);
			expect(
				updateSavedSetting("effortGovernorThreshold", "2.5", configPath, env).ok,
			).toBe(false);
			expect(updateSavedSetting("noSuchKey", "1", configPath, env).ok).toBe(
				false,
			);

			const raw = JSON.parse(readFileSync(configPath, "utf8")) as Record<
				string,
				unknown
			>;
			expect(raw.prefixCacheCompaction).toEqual({
				enabled: true,
				backgroundAt: 0.65,
			});
			expect(readSavedSettings(configPath)).toEqual({
				thinkingDisplay: "summarized",
				microcompact: false,
				effortGovernorThreshold: 0.75,
			});

			// Applying to a fresh env with an explicit shell override keeps shell override intact.
			const freshEnv: NodeJS.ProcessEnv = {
				PI_BLACK_THINKING_DISPLAY: "preserve",
			};
			const applied = applySavedSettingsToEnv(configPath, freshEnv);
			expect(applied).toBe(2);
			expect(freshEnv.PI_BLACK_THINKING_DISPLAY).toBe("preserve");
			expect(freshEnv.PI_BLACK_MICROCOMPACT).toBe("0");
			expect(freshEnv.PI_BLACK_EFFORT_GOVERNOR_THRESHOLD).toBe("0.75");

			const summary = formatSettingsSummary(configPath, freshEnv);
			expect(summary).toContain("thinkingDisplay: preserve [env]");
			expect(summary).toContain("microcompact: off [saved]");

			// Reset single key, then reset all.
			expect(resetSavedSettings("microcompact", configPath, freshEnv).ok).toBe(
				true,
			);
			expect(freshEnv.PI_BLACK_MICROCOMPACT).toBeUndefined();
			expect(readSavedSettings(configPath).microcompact).toBeUndefined();

			expect(resetSavedSettings(undefined, configPath, freshEnv).ok).toBe(true);
			expect(readSavedSettings(configPath)).toEqual({});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("drives interactive select/input menu to toggle boolean, pick enum, and enter number", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-black-menu-"));
		const configPath = join(dir, "pi-black.json");
		const env: NodeJS.ProcessEnv = {};
		try {
			const selectCalls: string[][] = [];
			let step = 0;
			const notify = vi.fn();
			const ui = {
				select: vi.fn(async (_title: string, options: string[]) => {
					selectCalls.push(options);
					step++;
					if (step === 1) {
						// Toggle boolean `microcompact`
						return options.find((o) => o.startsWith("microcompact:"));
					}
					if (step === 2) {
						// Pick enum `thinkingDisplay`
						return options.find((o) => o.startsWith("thinkingDisplay:"));
					}
					if (step === 3) {
						// Choose `omitted` in sub-picker (default is `summarized`)
						return options.find((o) => o === "omitted");
					}
					if (step === 4) {
						// Pick number `autoTtlThreshold`
						return options.find((o) => o.startsWith("autoTtlThreshold:"));
					}
					return "[Done]";
				}),
				input: vi.fn(async () => "40000"),
				notify,
			};

			await runInteractiveSettingsMenu(ui, configPath, env);
			expect(readSavedSettings(configPath)).toEqual({
				microcompact: false,
				thinkingDisplay: "omitted",
				autoTtlThreshold: 40_000,
			});
			expect(env.PI_BLACK_MICROCOMPACT).toBe("0");
			expect(env.PI_BLACK_THINKING_DISPLAY).toBe("omitted");
			expect(env.PI_BLACK_AUTO_TTL_THRESHOLD).toBe("40000");
			expect(notify).toHaveBeenCalledWith(
				expect.stringContaining("Pi Black settings updated"),
				"info",
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("wires /pi-black settings show/set/reset through extension command handler", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-black-cmd-"));
		const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		const prevThinking = process.env.PI_BLACK_THINKING_DISPLAY;
		process.env.PI_CODING_AGENT_DIR = dir;
		delete process.env.PI_BLACK_THINKING_DISPLAY;
		try {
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
			const cmd = commands.get("pi-black");
			expect(cmd).toBeDefined();
			expect(findSettingSpec("thinkingDisplay")).toBeDefined();

			const notify = vi.fn();
			const ctx = { cwd: dir, hasUI: false, ui: { notify } };

			await cmd?.handler("settings show", ctx);
			expect(String(notify.mock.calls[0][0])).toContain("Pi Black Settings");

			await cmd?.handler("settings thinkingDisplay summarized", ctx);
			expect(process.env.PI_BLACK_THINKING_DISPLAY).toBe("summarized");
			expect(String(notify.mock.calls[1][0])).toContain(
				"thinkingDisplay = summarized",
			);

			await cmd?.handler("settings reset thinkingDisplay", ctx);
			expect(process.env.PI_BLACK_THINKING_DISPLAY).toBeUndefined();
		} finally {
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			if (prevThinking === undefined) delete process.env.PI_BLACK_THINKING_DISPLAY;
			else process.env.PI_BLACK_THINKING_DISPLAY = prevThinking;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("exposes warmMinReclaimTokens through /pi-black settings and applies it to env", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-black-settings-"));
		const cfg = join(dir, "pi-black.json");
		try {
			expect(findSettingSpec("warmMinReclaimTokens")).toBeDefined();
			const res = updateSavedSetting("warmMinReclaimTokens", "60000", cfg, {});
			expect(res.ok).toBe(true);
			expect(readSavedSettings(cfg).warmMinReclaimTokens).toBe(60_000);
			const env: NodeJS.ProcessEnv = {};
			applySavedSettingsToEnv(cfg, env);
			expect(env.PI_BLACK_WARM_MIN_RECLAIM_TOKENS).toBe("60000");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("preserves a boolean legacy prefix setting when resetting its other fields", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-black-settings-"));
		const cfg = join(dir, "pi-black.json");
		try {
			writeFileSync(cfg, JSON.stringify({ prefixCacheCompaction: false }));

			expect(resetSavedSettings("prefixCacheBackground", cfg, {}).ok).toBe(true);
			expect(JSON.parse(readFileSync(cfg, "utf8")).prefixCacheCompaction).toBe(false);
			expect(formatSettingsSummary(cfg, {})).toContain("prefixCacheCompaction: off [saved]");

			expect(resetSavedSettings("prefixCacheBackgroundAt", cfg, {}).ok).toBe(true);
			expect(JSON.parse(readFileSync(cfg, "utf8")).prefixCacheCompaction).toBe(false);

			expect(resetSavedSettings("prefixCacheCompaction", cfg, {}).ok).toBe(true);
			expect(JSON.parse(readFileSync(cfg, "utf8")).prefixCacheCompaction).toBeUndefined();
			expect(formatSettingsSummary(cfg, {})).toContain("prefixCacheCompaction: on");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("rejects empty or whitespace strings for numeric settings instead of coercing to 0", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-black-settings-"));
		const cfg = join(dir, "pi-black.json");
		try {
			expect(updateSavedSetting("streamIdleTimeoutMs", "", cfg, {}).ok).toBe(false);
			expect(updateSavedSetting("contextWindowCap", "   ", cfg, {}).ok).toBe(false);
			expect(
				formatSettingsSummary(cfg, { PI_BLACK_STREAM_IDLE_TIMEOUT_MS: "" }),
			).toContain("streamIdleTimeoutMs: 90000");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("caps 1M Anthropic models to 400k by default and scales compaction thresholds proportionally", () => {
		const prevCap = process.env.PI_BLACK_CONTEXT_WINDOW_CAP;
		delete process.env.PI_BLACK_CONTEXT_WINDOW_CAP;
		try {
			expect(resolveContextWindowCap({})).toBe(DEFAULT_CONTEXT_WINDOW_CAP);
			expect(resolveContextWindowCap({ PI_BLACK_CONTEXT_WINDOW_CAP: "0" })).toBe(0);
			expect(
				resolveContextWindowCap({ PI_BLACK_CONTEXT_WINDOW_CAP: "300000" }),
			).toBe(300_000);

			const anthropic = builtinProviders().find((p) => p.id === "anthropic");
			expect(anthropic).toBeDefined();
			if (!anthropic) return;
			const wrapped = wrapAnthropicProvider(anthropic);
			const models = wrapped.getModels();
			const opus55 = models.find((m) => m.id === "claude-opus-5-5");
			const haiku45 = models.find((m) => m.id === "claude-haiku-4-5");
			// 1M model capped to 400k; 200k model stays at 200k.
			expect(opus55?.contextWindow).toBe(400_000);
			expect(haiku45?.contextWindow).toBe(200_000);

			// Background compaction scales automatically to 400k * 0.7 = 280k.
			const pc = loadPrefixCacheConfig(process.cwd(), {
				PI_BLACK_PREFIX_CACHE_BACKGROUND_AT: "0.7",
			});
			expect(backgroundStartTokens(opus55?.contextWindow ?? 0, pc)).toBe(280_000);

			// Disabling cap restores native 1M.
			process.env.PI_BLACK_CONTEXT_WINDOW_CAP = "0";
			const uncapped = wrapped
				.getModels()
				.find((m) => m.id === "claude-opus-5-5");
			expect(uncapped?.contextWindow).toBe(1_000_000);
		} finally {
			if (prevCap === undefined) delete process.env.PI_BLACK_CONTEXT_WINDOW_CAP;
			else process.env.PI_BLACK_CONTEXT_WINDOW_CAP = prevCap;
		}
	});
});
