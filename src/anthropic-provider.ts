import type {
	Api,
	ApiStreamOptions,
	Model,
	Provider,
	SimpleStreamOptions,
	TranscriptContext,
} from "@earendil-works/pi-ai";
import {
	type ClaudeCodeIdentitySource,
	createIdentityResolver,
	isAnthropicOAuthToken,
	mergeClaudeCodeOptions,
} from "./claude-code-protocol.ts";
import type { PrefixStabilizer } from "./prefix-stabilizer.ts";
import type { PiBlackTelemetry } from "./telemetry.ts";

// Pi's message threads (pi-ai 1.5+) strip `system` and `tools` from continued
// requests after `onPayload`, dropping the billing block, and add a `thread`
// field and beta header that Claude Code never sends. OAuth requests always
// go out as full, thread-less requests instead.
// The cast is needed because `compat` is typed per API and `T` stays generic.
function withoutMessageThreads<T extends Api>(model: Model<T>): Model<T> {
	const compat: object = { ...model.compat, supportsMessageThreads: false };
	return { ...model, compat } as Model<T>;
}

export const DEFAULT_CONTEXT_WINDOW_CAP = 400_000;

export function resolveContextWindowCap(
	env: NodeJS.ProcessEnv = process.env,
): number {
	const raw = env.PI_BLACK_CONTEXT_WINDOW_CAP?.trim().toLowerCase();
	if (!raw) return DEFAULT_CONTEXT_WINDOW_CAP;
	if (raw === "0" || raw === "false" || raw === "off" || raw === "none") {
		return 0;
	}
	const parsed = Number(raw);
	return Number.isFinite(parsed) && parsed > 0
		? Math.floor(parsed)
		: DEFAULT_CONTEXT_WINDOW_CAP;
}

function capModelContextWindow<T extends object>(model: T, cap: number): T {
	if (cap <= 0 || !("contextWindow" in model)) return model;
	const cw = (model as { contextWindow?: unknown }).contextWindow;
	if (typeof cw !== "number" || cw <= cap) return model;
	return { ...model, contextWindow: cap };
}

function capModelsList<T extends object>(
	models: readonly T[],
	cap: number,
): readonly T[] {
	if (cap <= 0) return models;
	return models.map((model) => capModelContextWindow(model, cap));
}

function hasInjectedClient(options: unknown): boolean {
	return (
		typeof options === "object" &&
		options !== null &&
		"client" in options &&
		Boolean((options as { client?: unknown }).client)
	);
}

export function wrapAnthropicProvider(
	provider: Provider,
	identity: ClaudeCodeIdentitySource = createIdentityResolver(),
	telemetry?: PiBlackTelemetry,
	stabilizer?: PrefixStabilizer,
): Provider {
	if (provider.id !== "anthropic")
		throw new Error(`Pi Black cannot wrap provider "${provider.id}"`);

	const getCap = () => resolveContextWindowCap();

	return {
		...provider,
		getModels() {
			return capModelsList(provider.getModels(), getCap());
		},
		...(provider.getAllModels
			? {
					getAllModels() {
						return capModelsList(provider.getAllModels?.() ?? [], getCap());
					},
				}
			: {}),
		...(provider.filterModels
			? {
					filterModels(models, credential) {
						return capModelsList(
							provider.filterModels?.(models, credential) ?? models,
							getCap(),
						);
					},
				}
			: {}),
		...(provider.filterAllModels
			? {
					filterAllModels(models, credential) {
						return capModelsList(
							provider.filterAllModels?.(models, credential) ?? models,
							getCap(),
						);
					},
				}
			: {}),
		stream<T extends Api>(
			model: Model<T>,
			context: TranscriptContext,
			options?: ApiStreamOptions<T>,
		) {
			const effectiveModel = capModelContextWindow(model, getCap());
			if (
				!options ||
				!isAnthropicOAuthToken(options.apiKey) ||
				hasInjectedClient(options)
			) {
				return provider.stream(effectiveModel, context, options);
			}
			const transformed = mergeClaudeCodeOptions(
				options,
				context,
				identity,
				telemetry,
				stabilizer,
			);
			return provider.stream(
				withoutMessageThreads(effectiveModel),
				context,
				transformed,
			);
		},
		streamSimple(
			model: Model<Api>,
			context: TranscriptContext,
			options?: SimpleStreamOptions,
		) {
			const effectiveModel = capModelContextWindow(model, getCap());
			if (
				!options ||
				!isAnthropicOAuthToken(options.apiKey) ||
				hasInjectedClient(options)
			) {
				return provider.streamSimple(effectiveModel, context, options);
			}
			return provider.streamSimple(
				withoutMessageThreads(effectiveModel),
				context,
				mergeClaudeCodeOptions(
					options,
					context,
					identity,
					telemetry,
					stabilizer,
				),
			);
		},
	};
}
