import type { Api, Message, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type {
	ExtensionContext,
	ModelRoute,
	ModelRouteRequest,
	SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { FusionConfig, FusionPatterns, FusionTier, ModelCandidate, ThinkingLevels } from "../config/schema.ts";
import { getRoleCandidates } from "../config/load.ts";
import {
	lookupFromRegistry,
	resolveEscalationTarget,
	resolveRole,
	resolveRootModel,
	resolveTierCapabilities,
	type AvailabilityLookup,
	type ResolvedCandidate,
} from "./availability.ts";
import {
	classifyIntent,
	type AppendUsageFn,
} from "./classifier.ts";
import { resolvePattern } from "./decision-table.ts";
import {
	estimateContextTokens,
	shouldEnableCascade,
	shouldSwitchRoot,
	type CacheGuardModel,
} from "./cache-guard.ts";
import {
	findEscalateEntry,
	resolveTurnKey,
	turnHasCritiqueMarker,
	turnHasRejectedMarker,
} from "./markers.ts";
import { degradeToSingleNote } from "../workflows/single.ts";
import { FUSION_PROVIDER, fusionStateEqual, type FusionState } from "./state.ts";

export { FUSION_PROVIDER };

export const FUSION_TIER_IDS = ["standard", "high", "max"] as const satisfies readonly FusionTier[];

export const FUSION_THINKING_LEVELS = ["low", "medium", "high", "xhigh"] as const;

export type CreateRouteOptions = {
	getConfig: () => FusionConfig;
	/** Override registry lookup (tests). */
	getLookup?: (ctx: ExtensionContext) => AvailabilityLookup;
	/** Override branch source for turnKey (tests). */
	getBranch?: (ctx: ExtensionContext) => readonly SessionEntry[];
	/** Sidecar usage accounting (pi.appendUsage). Required in production for classifier/judge. */
	appendUsage?: AppendUsageFn;
};

function asChatModel(model: ResolvedCandidate["model"]): Model<Api> {
	return model as Model<Api>;
}

function pickThinking(
	request: ModelRouteRequest<FusionState>,
	candidate?: ModelCandidate,
): ModelThinkingLevel {
	const override = candidate?.thinkingLevel as ThinkingLevels | undefined;
	if (override) return override as ModelThinkingLevel;
	return request.thinkingLevel;
}

function previousCandidate(request: ModelRouteRequest<FusionState>): ModelCandidate | null {
	const previous = request.previous?.model;
	if (!previous) return null;
	return { provider: previous.provider, id: previous.id };
}

function routeResult(
	request: ModelRouteRequest<FusionState>,
	model: Model<Api>,
	thinkingLevel: ModelThinkingLevel,
	nextState: FusionState | undefined,
): ModelRoute<FusionState> {
	if (nextState === undefined || fusionStateEqual(request.state, nextState)) {
		return { model, thinkingLevel };
	}
	return { model, thinkingLevel, state: nextState };
}

/**
 * Conservative virtual-model limits: min contextWindow / maxTokens among the
 * first available candidate for root_workhorse, root_heavy, and drafter (SPEC §4.1).
 */
export async function computeVirtualLimits(
	config: FusionConfig,
	tier: FusionTier,
	lookup: AvailabilityLookup,
): Promise<{ contextWindow?: number; maxTokens?: number }> {
	const roles = ["root_workhorse", "root_heavy", "drafter"] as const;
	const windows: number[] = [];
	const tokens: number[] = [];
	for (const role of roles) {
		const resolved = await resolveRole(config, tier, role, lookup);
		if (!resolved.ok) continue;
		const model = resolved.resolved.model as { contextWindow?: number; maxTokens?: number };
		if (typeof model.contextWindow === "number" && model.contextWindow > 0) {
			windows.push(model.contextWindow);
		}
		if (typeof model.maxTokens === "number" && model.maxTokens > 0) {
			tokens.push(model.maxTokens);
		}
	}
	return {
		contextWindow: windows.length > 0 ? Math.min(...windows) : undefined,
		maxTokens: tokens.length > 0 ? Math.min(...tokens) : undefined,
	};
}

/** Display name for a fusion tier virtual model. */
export function fusionModelName(tier: FusionTier): string {
	return `Fusion ${tier[0]!.toUpperCase()}${tier.slice(1)}`;
}

async function routeEscalated(
	request: ModelRouteRequest<FusionState>,
	config: FusionConfig,
	tier: FusionTier,
	lookup: AvailabilityLookup,
	turnKey: string,
	reason: string,
): Promise<ModelRoute<FusionState>> {
	const target = await resolveEscalationTarget(config, tier, lookup);
	if (!target) {
		const root = await resolveRootModel(config, tier, lookup, previousCandidate(request));
		const nextState: FusionState = {
			pattern: request.state?.pattern ?? "cascade",
			phase: "escalate",
			root: { provider: root.candidate.provider, id: root.candidate.id },
			turnKey,
			lastDecision: `${reason}; escalation target missing → root`,
		};
		return routeResult(
			request,
			asChatModel(root.model),
			pickThinking(request, root.candidate),
			nextState,
		);
	}
	const nextState: FusionState = {
		pattern: request.state?.pattern ?? "cascade",
		phase: "escalate",
		root: { provider: target.candidate.provider, id: target.candidate.id },
		turnKey,
		lastDecision: reason,
	};
	return routeResult(
		request,
		asChatModel(target.model),
		pickThinking(request, target.candidate),
		nextState,
	);
}

/**
 * Detect Cascade escalate for this turn (SPEC §4.4.7).
 * Order: sticky escalate phase → fusion-escalate entry → [fusion:rejected] fallback.
 */
function detectEscalation(
	request: ModelRouteRequest<FusionState>,
	branch: readonly SessionEntry[] | undefined,
	turnKey: string,
): { escalate: true; reason: string } | { escalate: false } {
	if (request.state?.phase === "escalate" && request.state.turnKey === turnKey) {
		return { escalate: true, reason: "phase=escalate sticky" };
	}
	if (branch) {
		const entry = findEscalateEntry(branch, turnKey);
		if (entry) {
			return {
				escalate: true,
				reason: `fusion-escalate: ${entry.data.reason}`.slice(0, 240),
			};
		}
	}
	if (turnHasRejectedMarker(request.messages)) {
		return { escalate: true, reason: "[fusion:rejected] fallback → escalate" };
	}
	return { escalate: false };
}

/**
 * Detect Critique revise for this turn (SPEC section 4.5.5).
 * Order: sticky revise phase -> <fusion-critique> marker in messages.
 */
function detectRevise(
	request: ModelRouteRequest<FusionState>,
	turnKey: string,
): { revise: true; reason: string } | { revise: false } {
	if (request.state?.phase === "revise" && request.state.turnKey === turnKey) {
		return { revise: true, reason: "phase=revise sticky" };
	}
	if (turnHasCritiqueMarker(request.messages)) {
		return { revise: true, reason: "<fusion-critique> -> revise" };
	}
	return { revise: false };
}


function toGuardModel(resolved: ResolvedCandidate): CacheGuardModel {
	const model = resolved.model as {
		cost?: CacheGuardModel["cost"];
		promptCache?: CacheGuardModel["promptCache"];
	};
	return {
		provider: resolved.candidate.provider,
		id: resolved.candidate.id,
		cost: model.cost,
		promptCache: model.promptCache,
	};
}

function currentRootRef(
	request: ModelRouteRequest<FusionState>,
): { provider: string; id: string } | undefined {
	if (request.state?.root) return request.state.root;
	const previous = request.previous?.model;
	if (previous) return { provider: previous.provider, id: previous.id };
	return undefined;
}

/**
 * Fusion router for one tier.
 * M2: user turns classify intent → decision-table pattern; cascade selects drafter (draft phase).
 * M3a: continuation/reject path escalates to root_heavy via route()+state.
 * M3b: cache-guard gates cascade enable and sticky root switches on user turns.
 * M4: critique marker sets phase=revise on same root; critique capability falls back to single.
 */
export function createRoute(tier: FusionTier, options: CreateRouteOptions) {
	return async function route(
		request: ModelRouteRequest<FusionState>,
		ctx: ExtensionContext,
	): Promise<ModelRoute<FusionState>> {
		const config = options.getConfig();
		const lookup = options.getLookup?.(ctx) ?? lookupFromRegistry(ctx.modelRegistry);
		const branch =
			options.getBranch?.(ctx) ??
			(typeof ctx.sessionManager?.getBranch === "function" ? ctx.sessionManager.getBranch() : undefined);

		if (request.reason === "direct") {
			const drafter = await resolveRole(config, tier, "drafter", lookup);
			if (drafter.ok) {
				return {
					model: asChatModel(drafter.resolved.model),
					thinkingLevel: pickThinking(request, drafter.resolved.candidate),
				};
			}
			const root = await resolveRootModel(config, tier, lookup, previousCandidate(request));
			return {
				model: asChatModel(root.model),
				thinkingLevel: pickThinking(request, root.candidate),
			};
		}

		if (request.reason === "retry" && request.failed) {
			return routeResult(
				request,
				request.failed.model,
				request.failed.thinkingLevel ?? request.thinkingLevel,
				undefined,
			);
		}

		const turnKey = resolveTurnKey(request.messages, branch);

		// Cascade escalate (SPEC §4.4.7) — checked on continuation and as a user-turn guard.
		const escalation = detectEscalation(request, branch, turnKey);
		if (escalation.escalate) {
			if (
				request.reason === "continuation" &&
				request.state?.phase === "escalate" &&
				request.state.turnKey === turnKey &&
				request.previous
			) {
				// Already escalated this turn — sticky root_heavy, no state rewrite.
				return routeResult(
					request,
					request.previous.model,
					request.previous.thinkingLevel ?? request.thinkingLevel,
					undefined,
				);
			}
			return routeEscalated(request, config, tier, lookup, turnKey, escalation.reason);
		}

		// Critique revise (SPEC section 4.5.5) — keep same root after feedback injection.
		const revise = detectRevise(request, turnKey);
		if (revise.revise) {
			if (
				request.reason === "continuation" &&
				request.state?.phase === "revise" &&
				request.state.turnKey === turnKey &&
				request.previous
			) {
				return routeResult(
					request,
					request.previous.model,
					request.previous.thinkingLevel ?? request.thinkingLevel,
					undefined,
				);
			}
			const rootRef = request.state?.root;
			let model = request.previous?.model;
			let thinking = request.previous?.thinkingLevel ?? request.thinkingLevel;
			let candidate = rootRef
				? { provider: rootRef.provider, id: rootRef.id }
				: previousCandidate(request);
			if (!model) {
				const resolved = await resolveRootModel(config, tier, lookup, candidate);
				model = asChatModel(resolved.model);
				thinking = pickThinking(request, resolved.candidate);
				candidate = resolved.candidate;
			} else if (rootRef) {
				candidate = rootRef;
			} else {
				candidate = { provider: model.provider, id: model.id };
			}
			const nextState: FusionState = {
				pattern: request.state?.pattern ?? "critique",
				phase: "revise",
				root: { provider: candidate.provider, id: candidate.id },
				turnKey,
				lastDecision: revise.reason,
			};
			return routeResult(request, model, thinking, nextState);
		}

		if (request.reason === "continuation" && request.previous) {
			return routeResult(
				request,
				request.previous.model,
				request.previous.thinkingLevel ?? request.thinkingLevel,
				undefined,
			);
		}

		// user (or continuation without previous): classify → decision table → pattern (M2)
		const classification = await classifyIntent({
			config,
			tier,
			messages: request.messages,
			lookup,
			modelRegistry: ctx.modelRegistry,
			signal: request.signal,
			appendUsage: options.appendUsage,
			branch,
		});
		const decision = resolvePattern(config, {
			tier,
			intent: classification.intent,
			verifiable: classification.verifiable,
		});

		const capabilities = await resolveTierCapabilities(config, tier, lookup);
		let pattern: FusionPatterns = decision.pattern;
		let patternNote = decision.note;

		// Cascade needs drafter + judge path; otherwise stay on single (SPEC §5.1 / §4.8).
		if (pattern === "cascade" && !capabilities.cascadeEnabled) {
			patternNote = `${patternNote ? `${patternNote}; ` : ""}cascade unavailable → single`;
			pattern = "single";
		}
		if (pattern === "critique" && !capabilities.critiqueEnabled) {
			patternNote = `${patternNote ? `${patternNote}; ` : ""}${degradeToSingleNote("critique", "critics unavailable")}`;
			pattern = "single";
		}

		const contextTokens = estimateContextTokens(request.messages);
		const nowMs = Date.now();
		const defaultTtlSeconds = config.cache.defaultTtlSeconds;
		const currentRoot = currentRootRef(request);

		if (pattern === "cascade") {
			const drafter = await resolveRole(config, tier, "drafter", lookup);
			const heavy = await resolveEscalationTarget(config, tier, lookup);
			if (!drafter.ok) {
				pattern = "single";
				patternNote = "drafter unavailable → single";
			} else if (!heavy) {
				pattern = "single";
				patternNote = "escalation target missing → single";
			} else {
				const guard = shouldEnableCascade({
					decisionAllowsCascade: true,
					contextTokens,
					maxContextTokens: config.cascade.maxContextTokens,
					currentRoot,
					drafter: {
						provider: drafter.resolved.candidate.provider,
						id: drafter.resolved.candidate.id,
					},
					heavy: toGuardModel(heavy),
					branch,
					messages: request.messages,
					nowMs,
					defaultTtlSeconds,
				});
				if (!guard.enable) {
					pattern = "single";
					patternNote = `${patternNote ? `${patternNote}; ` : ""}${guard.reason}`;
				} else {
					const lastDecision = [
						classification.detail,
						`→ cascade`,
						decision.allowEscalation ? "escalation=on" : "escalation=off",
						guard.reason,
						patternNote,
					]
						.filter(Boolean)
						.join(" ");
					const nextState: FusionState = {
						pattern: "cascade",
						phase: "draft",
						root: {
							provider: drafter.resolved.candidate.provider,
							id: drafter.resolved.candidate.id,
						},
						turnKey,
						lastDecision,
					};
					return routeResult(
						request,
						asChatModel(drafter.resolved.model),
						pickThinking(request, drafter.resolved.candidate),
						nextState,
					);
				}
			}
		}

		const preferred = await resolveRootModel(config, tier, lookup, previousCandidate(request));
		let chosenModel = asChatModel(preferred.model);
		let chosenCandidate = preferred.candidate;
		const previousModel = request.previous?.model;
		if (
			previousModel &&
			(previousModel.provider !== preferred.candidate.provider || previousModel.id !== preferred.candidate.id)
		) {
			const switchDecision = shouldSwitchRoot({
				candidate: toGuardModel(preferred),
				currentRoot: {
					provider: previousModel.provider,
					id: previousModel.id,
					cost: previousModel.cost,
					promptCache: previousModel.promptCache,
				},
				contextTokens,
				branch,
				messages: request.messages,
				nowMs,
				defaultTtlSeconds,
			});
			patternNote = `${patternNote ? `${patternNote}; ` : ""}${switchDecision.reason}`;
			if (!switchDecision.switch) {
				chosenModel = previousModel;
				chosenCandidate = { provider: previousModel.provider, id: previousModel.id };
			}
		}

		const lastDecision = [
			classification.detail,
			`→ ${pattern}`,
			decision.allowEscalation ? "escalation=on" : "escalation=off",
			patternNote,
		]
			.filter(Boolean)
			.join(" ");

		const nextState: FusionState = {
			pattern,
			phase: "root",
			root: { provider: chosenCandidate.provider, id: chosenCandidate.id },
			turnKey,
			lastDecision,
		};
		return routeResult(
			request,
			chosenModel,
			pickThinking(request, chosenCandidate),
			nextState,
		);
	};
}

/** First configured candidate for a role (ignores availability) — useful for limit fallbacks. */
export function firstConfiguredCandidate(
	config: FusionConfig,
	tier: FusionTier,
	role: "root_workhorse" | "root_heavy" | "drafter",
): ModelCandidate | undefined {
	return getRoleCandidates(config, tier, role)[0];
}

/** Re-export turnKey helper for tests / workflows. */
export { resolveTurnKey };
