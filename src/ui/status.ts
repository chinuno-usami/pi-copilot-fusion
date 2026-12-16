/**
 * Fusion status footer helpers (SPEC §4.7): refresh only on turn_end / commands.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ModelCostRates } from "../router/cache-guard.ts";
import { FUSION_PROVIDER, readFusionState } from "../router/state.ts";
import {
	computeFusionStats,
	formatSavingsSummary,
	type FusionStatsReport,
} from "./stats.ts";

export type StatusCostContext = {
	rootHeavyCost?: ModelCostRates;
	rootWorkhorseCost?: ModelCostRates;
	getModelCost?: (provider: string, model: string) => ModelCostRates | undefined;
};

function candidateKey(provider: string, id: string): string {
	return `${provider}/${id}`;
}

/** Build a FusionStatsReport from the live branch when possible. */
export function statsFromContext(
	ctx: Pick<ExtensionContext, "sessionManager">,
	cost?: StatusCostContext,
): FusionStatsReport {
	const branch =
		typeof ctx.sessionManager?.getBranch === "function" ? ctx.sessionManager.getBranch() : [];
	return computeFusionStats({
		branch,
		rootHeavyCost: cost?.rootHeavyCost,
		rootWorkhorseCost: cost?.rootWorkhorseCost,
		getModelCost: cost?.getModelCost,
	});
}

/**
 * Full stats are O(branch) with several passes; turn_end fires once per tool
 * round, so recompute the savings summary at most every STATS_REFRESH_MS per
 * session (or when the session / tier pricing context changes).
 */
const STATS_REFRESH_MS = 5_000;
const savingsCache = new Map<string, { atMs: number; cost?: StatusCostContext; text: string }>();

function cachedSavings(
	ctx: ExtensionContext,
	branch: Parameters<typeof computeFusionStats>[0]["branch"],
	cost: StatusCostContext | undefined,
	nowMs = Date.now(),
): string {
	const sessionId =
		(ctx.sessionManager as { getSessionId?: () => string } | undefined)?.getSessionId?.() ?? "";
	const key = `${sessionId}\u0000${ctx.model?.id ?? ""}`;
	const hit = savingsCache.get(key);
	if (hit && hit.cost === cost && nowMs - hit.atMs < STATS_REFRESH_MS) return hit.text;
	const text = formatSavingsSummary(
		computeFusionStats({
			branch,
			rootHeavyCost: cost?.rootHeavyCost,
			rootWorkhorseCost: cost?.rootWorkhorseCost,
			getModelCost: cost?.getModelCost,
		}),
	);
	if (savingsCache.size > 16) savingsCache.clear();
	savingsCache.set(key, { atMs: nowMs, cost, text });
	return text;
}

/**
 * Refresh or clear the `fusion` status footer.
 * Call after turn_end and /fusion commands — never from route().
 */
export function refreshFusionStatus(
	ctx: ExtensionContext,
	cost?: StatusCostContext,
): void {
	if (!ctx.hasUI) return;
	const model = ctx.model;
	if (!model || model.provider !== FUSION_PROVIDER) {
		ctx.ui.setStatus("fusion", undefined);
		return;
	}

	const branch =
		typeof ctx.sessionManager?.getBranch === "function" ? ctx.sessionManager.getBranch() : [];
	const state = readFusionState(branch);
	const savings = cachedSavings(ctx, branch, cost);

	if (state) {
		const root = state.root ? candidateKey(state.root.provider, state.root.id) : "?";
		ctx.ui.setStatus(
			"fusion",
			`fusion/${model.id} · ${state.pattern} · ${root} · ${savings}`,
		);
		return;
	}

	ctx.ui.setStatus("fusion", `fusion/${model.id} · ${savings}`);
}

/** Multi-line status notify body (pattern / root / savings). */
export function formatStatusReport(
	ctx: Pick<ExtensionContext, "model" | "sessionManager">,
	cost?: StatusCostContext,
): string {
	const model = ctx.model;
	const modelLabel = model ? `${model.provider}/${model.id}` : "(none)";
	const branch =
		typeof ctx.sessionManager?.getBranch === "function" ? ctx.sessionManager.getBranch() : [];
	const state = readFusionState(branch);
	// Explicit command: always fresh (no throttle cache).
	const savings = formatSavingsSummary(
		computeFusionStats({
			branch,
			rootHeavyCost: cost?.rootHeavyCost,
			rootWorkhorseCost: cost?.rootWorkhorseCost,
			getModelCost: cost?.getModelCost,
		}),
	);

	if (!state) {
		return [
			"Fusion status",
			`  model: ${modelLabel}`,
			`  pattern/root: (no fusion state yet — sticky single after first user turn)`,
			`  savings: ${savings}`,
		].join("\n");
	}

	const root = state.root ? candidateKey(state.root.provider, state.root.id) : "(unset)";
	return [
		"Fusion status",
		`  model: ${modelLabel}`,
		`  pattern: ${state.pattern}`,
		`  phase: ${state.phase}`,
		`  root: ${root}`,
		state.turnKey ? `  turnKey: ${state.turnKey}` : undefined,
		state.lastDecision ? `  lastDecision: ${state.lastDecision}` : undefined,
		`  savings: ${savings}`,
	]
		.filter(Boolean)
		.join("\n");
}
