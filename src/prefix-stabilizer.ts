type JsonObject = Record<string, unknown>;

const MAX_QUARANTINE_DIFF_RATIO = 0.4;
const AGENT_SDK_SYSTEM_PROMPT =
	"You are a Claude agent, built on Anthropic's Claude Agent SDK.";

function isObject(value: unknown): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDisabledFlag(value: string | undefined): boolean {
	const normalized = value?.trim().toLowerCase();
	return (
		normalized === "0" ||
		normalized === "false" ||
		normalized === "no" ||
		normalized === "off"
	);
}

export function resolvePinSystemPrefixEnabled(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return !isDisabledFlag(env.PI_BLACK_PIN_SYSTEM_PREFIX);
}

function isBillingBlock(block: unknown): boolean {
	return (
		isObject(block) &&
		typeof block.text === "string" &&
		block.text.startsWith("x-anthropic-billing-header: ")
	);
}

function extractTailSystemTexts(system: unknown): string[] {
	if (!Array.isArray(system)) return [];
	const texts: string[] = [];
	for (const block of system) {
		if (isBillingBlock(block)) continue;
		if (
			isObject(block) &&
			block.type === "text" &&
			typeof block.text === "string"
		) {
			if (block.text === AGENT_SDK_SYSTEM_PROMPT) continue;
			texts.push(block.text);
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

function appendSystemUpdateToMessages(
	messages: unknown[],
	updateText: string,
): boolean {
	const tag = `<system-update>\n${updateText}\n</system-update>`;
	// Attach to the newest user message (before any trailing empty effort marker)
	// so the model receives the dynamic update with strong recency while keeping
	// the entire system + earlier conversation prefix 100% cache-identical.
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (!isObject(msg) || msg.role !== "user") continue;
		if (typeof msg.content === "string") {
			messages[i] = { ...msg, content: `${msg.content}\n\n${tag}` };
			return true;
		}
		if (Array.isArray(msg.content)) {
			const nextContent = [...msg.content];
			// Insert before any trailing block carrying cache_control if needed, or
			// simply append and keep cache_control on the newest block.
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
			messages[i] = { ...msg, content: nextContent };
			return true;
		}
	}
	return false;
}

export interface StabilizeResult {
	payload: JsonObject;
	quarantined: boolean;
	deltaLines: number;
}

/**
 * Pins Turn 1's system prompt per session and quarantines modest mid-session
 * system mutations (timestamps, git status, dynamic extension rules) into a
 * trailing `<system-update>` block inside `messages`, preventing full prompt
 * cache wipes and thinking-signature invalidation.
 *
 * Intentional full system prompt replacements (>40% line change) reset the pin
 * cleanly instead of being quarantined.
 */
export class PrefixStabilizer {
	private readonly pinnedBySession = new Map<
		string,
		{ blocks: unknown[]; combinedText: string }
	>();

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
				isBillingBlock(block) ||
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
			});
			return { payload: input, quarantined: false, deltaLines: 0 };
		}

		if (existing.combinedText === combinedText) {
			return { payload: input, quarantined: false, deltaLines: 0 };
		}

		const { addedLines, changeRatio } = computeLineDelta(
			existing.combinedText,
			combinedText,
		);
		// Major/intentional system prompt replacement -> accept and re-pin.
		if (changeRatio > MAX_QUARANTINE_DIFF_RATIO) {
			this.pinnedBySession.set(sessionId, {
				blocks: cloneSystemBlocks(tailBlocks),
				combinedText,
			});
			return { payload: input, quarantined: false, deltaLines: 0 };
		}

		const nextMessages = [...input.messages];
		const nonEmptyAdded = addedLines
			.map((line) => line.trimEnd())
			.filter((line) => line.trim().length > 0);

		if (nonEmptyAdded.length > 0) {
			const attached = appendSystemUpdateToMessages(
				nextMessages,
				nonEmptyAdded.join("\n"),
			);
			if (!attached) {
				return { payload: input, quarantined: false, deltaLines: 0 };
			}
		}

		const restoredSystem = [...leading, ...cloneSystemBlocks(existing.blocks)];
		return {
			payload: {
				...input,
				system: restoredSystem,
				messages: nextMessages,
			},
			quarantined: true,
			deltaLines: nonEmptyAdded.length,
		};
	}

	reset(sessionId?: string): void {
		if (sessionId) {
			this.pinnedBySession.delete(sessionId);
		} else {
			this.pinnedBySession.clear();
		}
	}
}
