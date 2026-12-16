import type { Api, Message, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type {
	ExtensionContext,
	ModelRoute,
	ModelRouteRequest,
	SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { FusionConfig, FusionIntents, FusionPatterns, FusionRoles, FusionTier, ModelCandidate, ThinkingLevels } from "../config/schema.ts";
import { getRoleCandidates } from "../config/load.ts";
import {
	cooledCandidateKeys,
	lookupFromRegistry,
	resolveEscalationTarget,
	resolveRole,
	resolveRootModel,
	resolveTierCapabilities,
	type AvailabilityLookup,
	type ResolvedCandidate,
	type ResolveRoleOptions,
} from "./availability.ts";
import {
	classifyIntent,
	type AppendUsageFn,
} from "./classifier.ts";
import { resolvePattern } from "./decision-table.ts";
import {
	estimateContextTokens,
	estimateUsd,
	isCacheHot,
	shouldEnableCascade,
	shouldSwitchRoot,
	type CacheGuardModel,
	type ModelCostRates,
} from "./cache-guard.ts";
import {
	FUSION_DECISION_CUSTOM_TYPE,
	FUSION_RETRY_CUSTOM_TYPE,
	findEscalateEntry,
	resolveTurnKey,
	turnHasCritiqueMarker,
	turnHasRejectedMarker,
	type FusionRetryData,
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
	/** Decision/retry telemetry via pi.appendEntry — never enters LLM context (F5/F11). */
	appendEntry?: (customType: string, data: unknown) => void;
};

function asChatModel(model: ResolvedCandidate["model"]): Model<Api> {
	return model as Model<Api>;
}

function pickThinking(
	request: ModelRouteRequest<FusionState>,
	candidate?: ModelCandidate,
	config?: FusionConfig,
	intent?: FusionIntents,
): ModelThinkingLevel {
	const override = candidate?.thinkingLevel as ThinkingLevels | undefined;
	if (override) return override as ModelThinkingLevel;
	// F7: optional thinking.byIntent mapping (default {} = disabled). Cache-hot guard
	// is applied by callers on user turns; here we only read the configured mapping.
	// Model-switching paths (escalate / retry-switch) pass config and fall back
	// to the turn's persisted intent — the cache is cold there anyway.
	const effectiveIntent = intent ?? request.state?.intent;
	const byIntent = config?.thinking?.byIntent?.[effectiveIntent ?? ""] as ThinkingLevels | undefined;
	if (byIntent) return byIntent as ModelThinkingLevel;
	return request.thinkingLevel;
}

/** Preserve intent/verifiable/allowEscalation/confidence when route() rewrites state (F3). */
function preservedStateFields(request: ModelRouteRequest<FusionState>): Partial<FusionState> {
	const state = request.state;
	if (!state) return {};
	return {
		intent: state.intent,
		verifiable: state.verifiable,
		allowEscalation: state.allowEscalation,
		confidence: state.confidence,
	};
}

/** Projected USD gain from switching roots: price diff × estimated remaining tokens (F6). */
export function estimateProjectedGainUsd(input: {
	fromCost?: ModelCostRates;
	toCost?: ModelCostRates;
	contextTokens: number;
	intent: FusionIntents;
}): number {
	if (!input.fromCost || !input.toCost) return 0;
	const factor: Record<FusionIntents, number> = {
		chat: 0.2,
		edit: 0.4,
		multi_file: 0.5,
		architecture: 0.6,
		debug: 0.5,
	};
	const remaining = Math.max(0, Math.round(input.contextTokens * factor[input.intent]));
	const output = Math.round(remaining * 0.2);
	const from = estimateUsd({ input: remaining, output }, input.fromCost);
	const to = estimateUsd({ input: remaining, output }, input.toCost);
	return from - to;
}

/** Context-overflow failures: retrying the same (too-small) model cannot help (SPEC §5.1). */
function isContextOverflowFailure(message: unknown): boolean {
	const text = typeof message === "string" ? message : JSON.stringify(message ?? "");
	return /context[^.]{0,80}(exceed|overflow|too\s+(long|large|many)|length)|too\s+many\s+tokens|maximum\s+context|context\s+window|prompt\s+is\s+too\s+long/i.test(text);
}

function isNonTransientFailure(message: unknown): boolean {
	const text = typeof message === "string" ? message : JSON.stringify(message ?? "");
	return /\b(401|403|404)\b|unauthorized|forbidden|not[_\s-]?found|model[_\s-]?not|invalid[_\s-]?(api[_\s-]?key|key)|authentication|permission denied/i.test(text);
}

function roleOfCandidate(
	config: FusionConfig,
	tier: FusionTier,
	ref: { provider: string; id: string },
): FusionRoles {
	const key = `${ref.provider}/${ref.id}`;
	const order: FusionRoles[] = ["root_workhorse", "root_heavy", "drafter", "judge", "critics", "classifier"];
	for (const role of order) {
		if (getRoleCandidates(config, tier, role).some((c) => `${c.provider}/${c.id}` === key)) return role;
	}
	return "root_workhorse";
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
 * first available candidate for root_workhorse and root_heavy only (F12).
 */
export async function computeVirtualLimits(
	config: FusionConfig,
	tier: FusionTier,
	lookup: AvailabilityLookup,
): Promise<{ contextWindow?: number; maxTokens?: number }> {
	const roles = ["root_workhorse", "root_heavy"] as const;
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

function pickUserThinking(
	request: ModelRouteRequest<FusionState>,
	config: FusionConfig,
	intent: FusionIntents,
	candidate: ModelCandidate,
	guard: CacheGuardModel,
	branch: readonly SessionEntry[] | undefined,
	messages: readonly Message[],
	nowMs: number,
): ModelThinkingLevel {
	const override = candidate.thinkingLevel as ThinkingLevels | undefined;
	if (override) return override as ModelThinkingLevel;
	const byIntent = config.thinking?.byIntent?.[intent] as ThinkingLevels | undefined;
	if (!byIntent) return request.thinkingLevel;
	if ((byIntent as string) === request.thinkingLevel) return request.thinkingLevel;
	// F7: thinking change is a prompt change — while the cache is hot keep the
	// *previous* level (the level the cached prompt was actually built with).
	const hot = isCacheHot(guard, { branch, messages, nowMs, defaultTtlSeconds: config.cache.defaultTtlSeconds });
	return hot ? (request.previous?.thinkingLevel ?? request.thinkingLevel) : (byIntent as ModelThinkingLevel);
}

async function routeEscalated(
	request: ModelRouteRequest<FusionState>,
	config: FusionConfig,
	tier: FusionTier,
	lookup: AvailabilityLookup,
	turnKey: string,
	reason: string,
	cooldownOpts?: ResolveRoleOptions,
): Promise<ModelRoute<FusionState>> {
	const target = await resolveEscalationTarget(config, tier, lookup, request.state?.allowEscalation, cooldownOpts);
	if (!target) {
		const root = await resolveRootModel(config, tier, lookup, previousCandidate(request), cooldownOpts);
		const nextState: FusionState = {
			...preservedStateFields(request),
			pattern: request.state?.pattern ?? "cascade",
			phase: "escalate",
			root: { provider: root.candidate.provider, id: root.candidate.id },
			turnKey,
			lastDecision: `${reason}; escalation target missing → root`,
		};
		return routeResult(
			request,
			asChatModel(root.model),
			pickThinking(request, root.candidate, config),
			nextState,
		);
	}
	const nextState: FusionState = {
		...preservedStateFields(request),
		pattern: request.state?.pattern ?? "cascade",
		phase: "escalate",
		root: { provider: target.candidate.provider, id: target.candidate.id },
		turnKey,
		lastDecision: reason,
	};
	return routeResult(
		request,
		asChatModel(target.model),
		pickThinking(request, target.candidate, config),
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
		// F5: cooldown derived from branch fusion-retry records applies to every
		// role resolution in this call (direct/user/root/drafter/escalate),
		// not only the retry path. Consecutive-failure streaks only.
		const cooldownOpts: ResolveRoleOptions = {
			branch,
			cooldownMs: config.retry.cooldownMs,
			failureThreshold: config.retry.sameModelAttempts + 1,
			nowMs: Date.now(),
		};
		const resolvePreferred = async (role: FusionRoles) => {
			const first = await resolveRole(config, tier, role, lookup, cooldownOpts);
			if (first.ok || !branch) return first;
			// Sole candidate cooled: prefer healthy alternatives, else still serve.
			return resolveRole(config, tier, role, lookup);
		};

		if (request.reason === "direct") {
			const compactionRole = config.cascade.compactionRole;
			const resolved = await resolvePreferred(compactionRole);
			if (resolved.ok) {
				return {
					model: asChatModel(resolved.resolved.model),
					thinkingLevel: pickThinking(request, resolved.resolved.candidate),
				};
			}
			const root = await resolveRootModel(config, tier, lookup, previousCandidate(request), cooldownOpts);
			return {
				model: asChatModel(root.model),
				thinkingLevel: pickThinking(request, root.candidate),
			};
		}

		if (request.reason === "retry" && request.failed) {
			const failedModel = request.failed.model;
			const failedKey = `${failedModel.provider}/${failedModel.id}`;
			const errorText = `${request.failed.message?.stopReason ?? ""} ${request.failed.message?.errorMessage ?? ""}`;
			try {
				options.appendEntry?.(FUSION_RETRY_CUSTOM_TYPE, {
					provider: failedModel.provider,
					id: failedModel.id,
					failedAtMs: Date.now(),
					errorKind: errorText.trim().slice(0, 120) || "error",
				} satisfies FusionRetryData);
			} catch {
				// telemetry must not break routing
			}
			const sameModelAttempts = config.retry.sameModelAttempts;
			const prevAttempts =
				request.state?.retryKey === failedKey ? (request.state.retryAttempts ?? 0) : 0;
			const nonTransient = isNonTransientFailure(errorText) || isNonTransientFailure(request.failed.message);
			// Context overflow (SPEC §5.1): never retry the too-small model;
			// switch to the configured root candidate with the largest window.
			const overflow =
				isContextOverflowFailure(errorText) || isContextOverflowFailure(request.failed.message);
			if (overflow) {
				const failedWindow = (failedModel as { contextWindow?: unknown }).contextWindow;
				const minWindow = typeof failedWindow === "number" && failedWindow > 0 ? failedWindow : 0;
				const cooledNow = cooledCandidateKeys(
					branch,
					config.retry.cooldownMs,
					cooldownOpts.nowMs ?? Date.now(),
					sameModelAttempts + 1,
				);
				const availableKeys = new Set(
					lookup.getAvailableChat().map((m) => `${m.provider}/${m.id}`),
				);
				let best: { candidate: ModelCandidate; model: Model<Api>; window: number } | undefined;
				const seenRoot = new Set<string>();
				for (const rootRole of ["root_workhorse", "root_heavy"] as const) {
					for (const candidate of getRoleCandidates(config, tier, rootRole)) {
						const key = `${candidate.provider}/${candidate.id}`;
						if (key === failedKey || cooledNow.has(key) || seenRoot.has(key)) continue;
						seenRoot.add(key);
						if (!availableKeys.has(key)) continue;
						const model = lookup.findChat?.(candidate.provider, candidate.id);
						const window = (model as { contextWindow?: unknown } | undefined)?.contextWindow;
						if (!model || typeof window !== "number" || window <= minWindow) continue;
						if (!best || window > best.window) best = { candidate, model: model as Model<Api>, window };
					}
				}
				if (best) {
					const baseState: FusionState = request.state ?? { pattern: "single", phase: "root" };
					return routeResult(request, best.model, pickThinking(request, best.candidate, config), {
						...baseState,
						root: { provider: best.candidate.provider, id: best.candidate.id },
						retryAttempts: 0,
						retryKey: `${best.candidate.provider}/${best.candidate.id}`,
					});
				}
			}
			if (!nonTransient && !overflow && prevAttempts < sameModelAttempts) {
				const baseState: FusionState = request.state ?? {
					pattern: "single",
					phase: "root",
					root: { provider: failedModel.provider, id: failedModel.id },
				};
				return routeResult(
					request,
					failedModel,
					request.failed.thinkingLevel ?? request.thinkingLevel,
					{ ...baseState, retryAttempts: prevAttempts + 1, retryKey: failedKey },
				);
			}
			// Exhausted same-model attempts or non-transient: switch within the failed model's role.
			const role = roleOfCandidate(config, tier, failedModel);
			const cooldownMs = config.retry.cooldownMs;
			const cooled = cooledCandidateKeys(branch, cooldownMs, Date.now(), sameModelAttempts + 1);
			const skipKeys = new Set<string>([failedKey, ...cooled]);
			const next = await resolveRole(config, tier, role, lookup, {
				skipKeys,
				branch,
				cooldownMs,
				failureThreshold: sameModelAttempts + 1,
				nowMs: Date.now(),
			});
			if (next.ok) {
				const baseState: FusionState = request.state ?? {
					pattern: "single",
					phase: "root",
				};
				return routeResult(
					request,
					asChatModel(next.resolved.model),
					pickThinking(request, next.resolved.candidate, config),
					{
						...baseState,
						root: { provider: next.resolved.candidate.provider, id: next.resolved.candidate.id },
						retryAttempts: 0,
						retryKey: `${next.resolved.candidate.provider}/${next.resolved.candidate.id}`,
					},
				);
			}
			const root = await resolveRootModel(config, tier, lookup, previousCandidate(request), cooldownOpts);
			// Clear the retry streak so a later failure starts a fresh budget.
			const fallbackState: FusionState | undefined = request.state
				? {
						...request.state,
						root: { provider: root.candidate.provider, id: root.candidate.id },
						retryAttempts: 0,
						retryKey: `${root.candidate.provider}/${root.candidate.id}`,
					}
				: undefined;
			return routeResult(
				request,
				asChatModel(root.model),
				pickThinking(request, root.candidate, config),
				fallbackState,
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
			return routeEscalated(request, config, tier, lookup, turnKey, escalation.reason, cooldownOpts);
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
				const resolved = await resolveRootModel(config, tier, lookup, candidate, cooldownOpts);
				model = asChatModel(resolved.model);
				thinking = pickThinking(request, resolved.candidate);
				candidate = resolved.candidate;
			} else if (rootRef) {
				candidate = rootRef;
			} else {
				candidate = { provider: model.provider, id: model.id };
			}
			const nextState: FusionState = {
				...preservedStateFields(request),
				pattern: request.state?.pattern ?? "critique",
				phase: "revise",
				root: { provider: candidate.provider, id: candidate.id },
				turnKey,
				lastDecision: revise.reason,
			};
			return routeResult(request, model, thinking, nextState);
		}

		if (request.reason === "continuation" && request.previous) {
			// A continuation means the previous request succeeded: reset the
			// same-model retry budget so a later transient failure in this long
			// agent turn still gets its same-model retry (keeps the cache).
			const resetState: FusionState | undefined =
				request.state && (request.state.retryAttempts ?? 0) > 0
					? { ...request.state, retryAttempts: 0 }
					: undefined;
			return routeResult(
				request,
				request.previous.model,
				request.previous.thinkingLevel ?? request.thinkingLevel,
				resetState,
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
			previousIntent: request.state?.intent as FusionIntents | undefined,
			previousVerifiable: request.state?.verifiable,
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

		let decisionRecorded = false;
		const recordDecision = (
			finalPattern: FusionPatterns,
			rootRef: { provider: string; id: string },
			guardModel: CacheGuardModel,
			drafterRef?: { provider: string; id: string },
		) => {
			if (decisionRecorded) return;
			decisionRecorded = true;
			// F11: exactly one fusion-decision per turnKey — if the branch
			// already carries one for this turn (e.g. persisted by an earlier
			// route() call in the same turn), do not write a second.
			if (
				branch?.some(
					(entry) =>
						entry.type === "custom" &&
						entry.customType === FUSION_DECISION_CUSTOM_TYPE &&
						(entry.data as { turnKey?: unknown } | undefined)?.turnKey === turnKey,
				)
			) {
				return;
			}
			try {
				options.appendEntry?.(FUSION_DECISION_CUSTOM_TYPE, {
					turnKey,
					intent: classification.intent,
					verifiable: classification.verifiable,
					confidence: classification.confidence,
					pattern: finalPattern,
					root: rootRef,
					drafter: drafterRef,
					contextTokens,
					cacheHot: isCacheHot(guardModel, {
						branch,
						messages: request.messages,
						nowMs,
						defaultTtlSeconds,
					}),
					escalate: branch ? !!findEscalateEntry(branch, turnKey) : false,
					critique: finalPattern === "critique",
					classifierElapsedMs: classification.elapsedMs,
					source: classification.source,
				});
			} catch {
				// telemetry must not break routing
			}
		};

		if (pattern === "cascade") {
			const drafter = await resolvePreferred("drafter");
			const heavy = await resolveEscalationTarget(config, tier, lookup, decision.allowEscalation, cooldownOpts);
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
						intent: classification.intent,
						verifiable: classification.verifiable,
						allowEscalation: decision.allowEscalation,
						confidence: classification.confidence,
						pattern: "cascade",
						phase: "draft",
						root: {
							provider: drafter.resolved.candidate.provider,
							id: drafter.resolved.candidate.id,
						},
						turnKey,
						lastDecision,
					};
					recordDecision(
						"cascade",
						{
							provider: drafter.resolved.candidate.provider,
							id: drafter.resolved.candidate.id,
						},
						toGuardModel(drafter.resolved),
						{
							provider: drafter.resolved.candidate.provider,
							id: drafter.resolved.candidate.id,
						},
					);
					return routeResult(
						request,
						asChatModel(drafter.resolved.model),
						pickUserThinking(request, config, classification.intent, drafter.resolved.candidate, toGuardModel(drafter.resolved), branch, request.messages, nowMs),
						nextState,
					);
				}
			}
		}

		const preferred = await resolveRootModel(config, tier, lookup, previousCandidate(request), cooldownOpts);
		let chosenModel = asChatModel(preferred.model);
		let chosenCandidate = preferred.candidate;
		let chosenGuard = toGuardModel(preferred);
		const previousModel = request.previous?.model;

		// F6: forceSwitchIntents bypass the gain comparison for workhorse→heavy
		// switches — but never beyond the tier cap: maxEscalation=root_workhorse
		// tiers (e.g. standard) must not be force-switched to root_heavy.
		const forceSwitchIntents = config.cache.forceSwitchIntents;
		let forceSwitched = false;
		if (
			(previousModel || currentRoot) &&
			decision.allowEscalation &&
			config.tiers[tier].maxEscalation === "root_heavy" &&
			forceSwitchIntents.includes(classification.intent)
		) {
			const workhorseKeys = new Set(
				getRoleCandidates(config, tier, "root_workhorse").map((c) => `${c.provider}/${c.id}`),
			);
			const heavyKeys = new Set(
				getRoleCandidates(config, tier, "root_heavy").map((c) => `${c.provider}/${c.id}`),
			);
			const currentRef = previousModel
				? { provider: previousModel.provider, id: previousModel.id }
				: currentRoot
					? { provider: currentRoot.provider, id: currentRoot.id }
					: { provider: preferred.candidate.provider, id: preferred.candidate.id };
			const currentKey = `${currentRef.provider}/${currentRef.id}`;
			const cooledNow = cooledCandidateKeys(
				branch,
				config.retry.cooldownMs,
				cooldownOpts.nowMs ?? Date.now(),
				cooldownOpts.failureThreshold,
			);
			const currentIsHeavy = heavyKeys.has(currentKey) && !workhorseKeys.has(currentKey);
			if (currentIsHeavy && !cooledNow.has(currentKey)) {
				// F6 (second round): a force-switched root_heavy must not be
				// downgraded back to the preferred root_workhorse on the next
				// same-intent turn — keep the current heavy root and suppress
				// the shouldSwitchRoot comparison below. A heavy root that is
				// cooling down is not pinned (falls through to re-resolve).
				if (previousModel && `${previousModel.provider}/${previousModel.id}` === currentKey) {
					chosenModel = previousModel;
					chosenCandidate = { provider: previousModel.provider, id: previousModel.id };
					chosenGuard = {
						provider: previousModel.provider,
						id: previousModel.id,
						cost: previousModel.cost,
						promptCache: previousModel.promptCache,
					};
				} else {
					const heavyResolved = await resolveRole(config, tier, "root_heavy", lookup, cooldownOpts);
					if (heavyResolved.ok) {
						chosenModel = asChatModel(heavyResolved.resolved.model);
						chosenCandidate = heavyResolved.resolved.candidate;
						chosenGuard = toGuardModel(heavyResolved.resolved);
					}
				}
				forceSwitched = true;
				patternNote = `${patternNote ? `${patternNote}; ` : ""}forceSwitchIntents(${classification.intent}) → keep root_heavy`;
			} else {
				// Current root is workhorse, a cascade drafter (state.root may be
				// absent), or a cooling heavy: force-resolve root_heavy (cooldown-aware).
				const heavyResolved = await resolveRole(config, tier, "root_heavy", lookup, cooldownOpts);
				if (
					heavyResolved.ok &&
					!workhorseKeys.has(
						`${heavyResolved.resolved.candidate.provider}/${heavyResolved.resolved.candidate.id}`,
					)
				) {
					chosenModel = asChatModel(heavyResolved.resolved.model);
					chosenCandidate = heavyResolved.resolved.candidate;
					chosenGuard = toGuardModel(heavyResolved.resolved);
					forceSwitched = true;
					patternNote = `${patternNote ? `${patternNote}; ` : ""}forceSwitchIntents(${classification.intent}) → root_heavy`;
				}
			}
		}

		if (
			!forceSwitched &&
			previousModel &&
			(previousModel.provider !== preferred.candidate.provider || previousModel.id !== preferred.candidate.id)
		) {
			const projectedGainUsd = estimateProjectedGainUsd({
				fromCost: previousModel.cost,
				toCost: preferred.model.cost as ModelCostRates | undefined,
				contextTokens,
				intent: classification.intent,
			});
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
				projectedGainUsd,
			});
			patternNote = `${patternNote ? `${patternNote}; ` : ""}${switchDecision.reason}`;
			if (!switchDecision.switch) {
				chosenModel = previousModel;
				chosenCandidate = { provider: previousModel.provider, id: previousModel.id };
				chosenGuard = {
					provider: previousModel.provider,
					id: previousModel.id,
					cost: previousModel.cost,
					promptCache: previousModel.promptCache,
				};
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
			intent: classification.intent,
			verifiable: classification.verifiable,
			allowEscalation: decision.allowEscalation,
			confidence: classification.confidence,
			pattern,
			phase: "root",
			root: { provider: chosenCandidate.provider, id: chosenCandidate.id },
			turnKey,
			lastDecision,
		};
		recordDecision(pattern, { provider: chosenCandidate.provider, id: chosenCandidate.id }, chosenGuard);
		return routeResult(
			request,
			chosenModel,
			pickUserThinking(request, config, classification.intent, chosenCandidate, chosenGuard, branch, request.messages, nowMs),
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
