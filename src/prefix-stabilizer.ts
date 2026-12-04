import { createHash } from "node:crypto";
import {
	AGENT_SDK_SYSTEM_PROMPT,
	LEGACY_PI_OAUTH_SYSTEM_PROMPT,
	resolveScrubHarnessIdentityEnabled,
	scrubStockHarnessIdentity,
} from "./claude-code-protocol.ts";
import {
	isBillingHeaderBlock,
	isDisabledFlag,
	isObject,
	type JsonObject,
	stripCacheControl,
} from "./utils.ts";

const MAX_QUARANTINE_DIFF_RATIO = 0.4;

export function resolvePinSystemPrefixEnabled(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return !isDisabledFlag(env.PI_BLACK_PIN_SYSTEM_PREFIX);
}

function extractTailSystemTexts(
	system: unknown,
	scrubHarness = false,
): string[] {
	if (!Array.isArray(system)) return [];
	const texts: string[] = [];
	for (const block of system) {
		if (isBillingHeaderBlock(block)) continue;
		if (
			isObject(block) &&
			block.type === "text" &&
			typeof block.text === "string"
		) {
			if (
				block.text === AGENT_SDK_SYSTEM_PROMPT ||
				block.text === LEGACY_PI_OAUTH_SYSTEM_PROMPT
			) {
				continue;
			}
			texts.push(scrubHarness ? scrubStockHarnessIdentity(block.text) : block.text);
		}
	}
	return texts;
}

function cloneSystemBlocks(blocks: unknown[]): unknown[] {
	return blocks.map((block) => (isObject(block) ? { ...block } : block));
}

function computeLineDelta(
	pinnedText: string,
	currentText: string,
): { addedLines: string[]; changeRatio: number } {
	const pinnedLines = pinnedText.split("\n");
	const currentLines = currentText.split("\n");
	const pinnedSet = new Set(pinnedLines);
	const currentSet = new Set(currentLines);

	const addedLines = currentLines.filter((line) => !pinnedSet.has(line));
	let removedCount = 0;
	for (const line of pinnedLines) {
		if (!currentSet.has(line)) removedCount++;
	}

	const denom = Math.max(1, pinnedLines.length, currentLines.length);
	const changeRatio = Math.max(addedLines.length, removedCount) / denom;
	return { addedLines, changeRatio };
}

function hashMessageWithoutCacheControl(msg: unknown): string {
	return createHash("sha256")
		.update(JSON.stringify(stripCacheControl(msg)) ?? "")
		.digest("hex")
		.slice(0, 16);
}

function appendSystemUpdateAtIndex(
	messages: unknown[],
	index: number,
	updateText: string,
): boolean {
	const msg = messages[index];
	if (!isObject(msg) || msg.role !== "user") return false;
	const tag = `<system-update>\n${updateText}\n</system-update>`;
	if (typeof msg.content === "string") {
		messages[index] = { ...msg, content: `${msg.content}\n\n${tag}` };
		return true;
	}
	if (Array.isArray(msg.content)) {
		const nextContent = [...msg.content];
		// Move cache_control onto the newest block if the last block carried it.
		const last = nextContent[nextContent.length - 1];
		if (isObject(last) && last.cache_control != null) {
			const movedCC = last.cache_control;
			const strippedLast = { ...last };
			delete strippedLast.cache_control;
			nextContent[nextContent.length - 1] = strippedLast;
			nextContent.push({ type: "text", text: tag, cache_control: movedCC });
		} else {
			nextContent.push({ type: "text", text: tag });
		}
		messages[index] = { ...msg, content: nextContent };
		return true;
	}
	return false;
}

function findNewestUserMessageIndex(messages: unknown[]): number {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (
			isObject(msg) &&
			msg.role === "user" &&
			(typeof msg.content === "string" || Array.isArray(msg.content))
		) {
			return i;
		}
	}
	return -1;
}

export const PREFIX_STABILIZER_ENTRY_TYPE = "pi-black:prefix-stabilizer";

export interface PersistedPrefixStabilizerState {
	version: 1;
	blocks: unknown[];
	combinedText: string;
	lastSeenText: string;
	injectedUpdates: Array<[number, { originalHash: string; updateText: string }]>;
}

export function readPrefixStabilizerState(
	branch: readonly unknown[] | undefined,
): PersistedPrefixStabilizerState | undefined {
	if (!Array.isArray(branch)) return undefined;
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (
			isObject(entry) &&
			entry.type === "custom" &&
			entry.customType === PREFIX_STABILIZER_ENTRY_TYPE &&
			isObject(entry.data) &&
			entry.data.version === 1 &&
			Array.isArray(entry.data.blocks) &&
			typeof entry.data.combinedText === "string" &&
			typeof entry.data.lastSeenText === "string" &&
			Array.isArray(entry.data.injectedUpdates)
		) {
			const injectedUpdates: Array<
				[number, { originalHash: string; updateText: string }]
			> = [];
			for (const pair of entry.data.injectedUpdates) {
				if (
					Array.isArray(pair) &&
					pair.length === 2 &&
					typeof pair[0] === "number" &&
					isObject(pair[1]) &&
					typeof pair[1].originalHash === "string" &&
					typeof pair[1].updateText === "string"
				) {
					injectedUpdates.push([
						pair[0],
						{
							originalHash: pair[1].originalHash,
							updateText: pair[1].updateText,
						},
					]);
				}
			}
			return {
				version: 1,
				blocks: cloneSystemBlocks(entry.data.blocks),
				combinedText: entry.data.combinedText,
				lastSeenText: entry.data.lastSeenText,
				injectedUpdates,
			};
		}
	}
	return undefined;
}

export interface StabilizeResult {
	payload: JsonObject;
	quarantined: boolean;
	deltaLines: number;
}

interface PinnedSessionState {
	blocks: unknown[];
	combinedText: string;
	lastSeenText: string;
	injectedUpdates: Map<number, { originalHash: string; updateText: string }>;
	dirty: boolean;
}

/**
 * Pins Turn 1's system prompt per session and quarantines modest mid-session
 * system mutations (timestamps, git status, dynamic extension rules) into a
 * trailing `<system-update>` block inside `messages`, preventing full prompt
 * cache wipes and thinking-signature invalidation.
 *
 * Replays previously injected `<system-update>` blocks onto their original
 * historical user messages on subsequent turns so `messages[]` stays 100%
 * byte-identical to Anthropic's prompt cache.
 *
 * Intentional full system prompt replacements (>40% line change) reset the pin
 * cleanly instead of being quarantined.
 */
export class PrefixStabilizer {
	private readonly pinnedBySession = new Map<string, PinnedSessionState>();

	stabilize(
		sessionId: string | undefined,
		input: JsonObject,
		env: NodeJS.ProcessEnv = process.env,
	): StabilizeResult {
		if (
			!sessionId ||
			!resolvePinSystemPrefixEnabled(env) ||
			!Array.isArray(input.system) ||
			!Array.isArray(input.messages) ||
			input.messages.length === 0
		) {
			return { payload: input, quarantined: false, deltaLines: 0 };
		}

		const tailTexts = extractTailSystemTexts(input.system);
		if (tailTexts.length === 0) {
			return { payload: input, quarantined: false, deltaLines: 0 };
		}
		const combinedText = tailTexts.join("\n\n");
		const existing = this.pinnedBySession.get(sessionId);

		// Separate leading billing + Agent SDK blocks from the rest.
		const leading: unknown[] = [];
		const tailBlocks: unknown[] = [];
		for (const block of input.system) {
			if (
				isBillingHeaderBlock(block) ||
				(isObject(block) && block.text === AGENT_SDK_SYSTEM_PROMPT)
			) {
				leading.push(block);
			} else {
				tailBlocks.push(block);
			}
		}

		if (!existing) {
			this.pinnedBySession.set(sessionId, {
				blocks: cloneSystemBlocks(tailBlocks),
				combinedText,
				lastSeenText: combinedText,
				injectedUpdates: new Map(),
				dirty: true,
			});
			return { payload: input, quarantined: false, deltaLines: 0 };
		}

		// Prune any recorded indices beyond current message array (e.g. after compaction).
		for (const idx of existing.injectedUpdates.keys()) {
			if (idx >= input.messages.length) {
				existing.injectedUpdates.delete(idx);
				existing.dirty = true;
			}
		}

		const { addedLines: diffFromPin, changeRatio } =
			existing.combinedText === combinedText
				? { addedLines: [] as string[], changeRatio: 0 }
				: computeLineDelta(existing.combinedText, combinedText);

		// Major/intentional system prompt replacement -> accept and re-pin.
		if (changeRatio > MAX_QUARANTINE_DIFF_RATIO) {
			this.pinnedBySession.set(sessionId, {
				blocks: cloneSystemBlocks(tailBlocks),
				combinedText,
				lastSeenText: combinedText,
				injectedUpdates: new Map(),
				dirty: true,
			});
			return { payload: input, quarantined: false, deltaLines: 0 };
		}

		const nextMessages = [...input.messages];
		let replayedCount = 0;

		// Replay prior quarantined updates onto their original historical user
		// messages so the cached message prefix stays byte-identical on Turn N+1.
		for (const [idx, rec] of existing.injectedUpdates.entries()) {
			if (idx >= nextMessages.length) continue;
			if (hashMessageWithoutCacheControl(nextMessages[idx]) !== rec.originalHash) {
				existing.injectedUpdates.delete(idx);
				existing.dirty = true;
				continue;
			}
			if (appendSystemUpdateAtIndex(nextMessages, idx, rec.updateText)) {
				replayedCount++;
			}
		}

		const systemMutatedFromPin = existing.combinedText !== combinedText;
		const systemMutatedFromLast = existing.lastSeenText !== combinedText;

		if (!systemMutatedFromPin && replayedCount === 0) {
			return { payload: input, quarantined: false, deltaLines: 0 };
		}

		let newDeltaLines = 0;
		if (systemMutatedFromLast) {
			const { addedLines: deltaSinceLast } = computeLineDelta(
				existing.lastSeenText,
				combinedText,
			);
			const candidateLines =
				deltaSinceLast.length > 0 ? deltaSinceLast : diffFromPin;
			const nonEmptyAdded = candidateLines
				.map((line) => line.trimEnd())
				.filter((line) => line.trim().length > 0);

			if (nonEmptyAdded.length > 0) {
				const targetIdx = findNewestUserMessageIndex(nextMessages);
				if (targetIdx < 0) {
					return { payload: input, quarantined: false, deltaLines: 0 };
				}
				const updateText = nonEmptyAdded.join("\n");
				const originalHash = hashMessageWithoutCacheControl(
					input.messages[targetIdx],
				);
				const prevRec = existing.injectedUpdates.get(targetIdx);
				if (!prevRec) {
					if (!appendSystemUpdateAtIndex(nextMessages, targetIdx, updateText)) {
						return { payload: input, quarantined: false, deltaLines: 0 };
					}
					existing.injectedUpdates.set(targetIdx, {
						originalHash,
						updateText,
					});
					existing.lastSeenText = combinedText;
					existing.dirty = true;
					newDeltaLines = nonEmptyAdded.length;
				} else if (prevRec.originalHash === originalHash) {
					const existingLines = new Set(prevRec.updateText.split("\n"));
					const freshLines = nonEmptyAdded.filter((l) => !existingLines.has(l));
					if (freshLines.length > 0) {
						const mergedUpdate = `${prevRec.updateText}\n${freshLines.join("\n")}`;
						nextMessages[targetIdx] = input.messages[targetIdx];
						if (
							!appendSystemUpdateAtIndex(nextMessages, targetIdx, mergedUpdate)
						) {
							return { payload: input, quarantined: false, deltaLines: 0 };
						}
						existing.injectedUpdates.set(targetIdx, {
							originalHash,
							updateText: mergedUpdate,
						});
						newDeltaLines = freshLines.length;
					}
					existing.lastSeenText = combinedText;
					existing.dirty = true;
				}
			} else {
				existing.lastSeenText = combinedText;
				existing.dirty = true;
			}
		}

		const restoredSystem = [...leading, ...cloneSystemBlocks(existing.blocks)];
		return {
			payload: {
				...input,
				system: restoredSystem,
				messages: nextMessages,
			},
			quarantined: systemMutatedFromPin,
			deltaLines: newDeltaLines,
		};
	}

	/**
	 * Read-only preview of the `system` array that `stabilize()` will emit on the
	 * wire for this session. Allows `thinking-binding` (which runs in
	 * `before_provider_request` before `onPayload`) to fingerprint the effective
	 * wire system prompt instead of false-triggering on quarantined mutations.
	 */
	previewEffectiveSystem(
		sessionId: string | undefined,
		system: unknown,
		env: NodeJS.ProcessEnv = process.env,
	): unknown {
		if (
			!sessionId ||
			!resolvePinSystemPrefixEnabled(env) ||
			!Array.isArray(system)
		) {
			return system;
		}
		const existing = this.pinnedBySession.get(sessionId);
		if (!existing) return system;
		const tailTexts = extractTailSystemTexts(
			system,
			resolveScrubHarnessIdentityEnabled(env),
		);
		if (tailTexts.length === 0) return system;
		const combinedText = tailTexts.join("\n\n");
		if (existing.combinedText === combinedText) return system;
		const { changeRatio } = computeLineDelta(existing.combinedText, combinedText);
		if (changeRatio > MAX_QUARANTINE_DIFF_RATIO) return system;
		const leading: unknown[] = [];
		for (const block of system) {
			if (
				isBillingHeaderBlock(block) ||
				(isObject(block) && block.text === AGENT_SDK_SYSTEM_PROMPT)
			) {
				leading.push(block);
			}
		}
		return [...leading, ...cloneSystemBlocks(existing.blocks)];
	}

	exportState(
		sessionId: string | undefined,
	): PersistedPrefixStabilizerState | undefined {
		if (!sessionId) return undefined;
		const existing = this.pinnedBySession.get(sessionId);
		if (!existing) return undefined;
		return {
			version: 1,
			blocks: cloneSystemBlocks(existing.blocks),
			combinedText: existing.combinedText,
			lastSeenText: existing.lastSeenText,
			injectedUpdates: [...existing.injectedUpdates.entries()].map(
				([idx, rec]) => [idx, { ...rec }],
			),
		};
	}

	consumeDirtyState(
		sessionId: string | undefined,
	): PersistedPrefixStabilizerState | undefined {
		if (!sessionId) return undefined;
		const existing = this.pinnedBySession.get(sessionId);
		if (!existing || !existing.dirty) return undefined;
		existing.dirty = false;
		return this.exportState(sessionId);
	}

	restoreState(
		sessionId: string | undefined,
		state: PersistedPrefixStabilizerState | undefined,
	): void {
		if (!sessionId) return;
		if (!state) {
			this.pinnedBySession.delete(sessionId);
			return;
		}
		this.pinnedBySession.set(sessionId, {
			blocks: cloneSystemBlocks(state.blocks),
			combinedText: state.combinedText,
			lastSeenText: state.lastSeenText,
			injectedUpdates: new Map(
				state.injectedUpdates.map(([idx, rec]) => [idx, { ...rec }]),
			),
			dirty: false,
		});
	}

	reset(sessionId?: string): void {
		if (sessionId) {
			this.pinnedBySession.delete(sessionId);
		} else {
			this.pinnedBySession.clear();
		}
	}
}
