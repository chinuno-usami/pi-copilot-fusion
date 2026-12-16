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
	const report = computeFusionStats({
		branch,
		rootHeavyCost: cost?.rootHeavyCost,
		rootWorkhorseCost: cost?.rootWorkhorseCost,
		getModelCost: cost?.getModelCost,
	});
	const savings = formatSavingsSummary(report);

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
	const report = computeFusionStats({
		branch,
		rootHeavyCost: cost?.rootHeavyCost,
		rootWorkhorseCost: cost?.rootWorkhorseCost,
		getModelCost: cost?.getModelCost,
	});
	const savings = formatSavingsSummary(report);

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
