/**
 * /fusion command — the only place allowed to call pi.setModel (SPEC §2.10 / §4.7).
 * Tier switches select fusion/<tier> virtual models; they do not write router state.
 */
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
	formatConfigLayer,
	loadFusionConfig,
	resolveRoleConfigLayer,
	type LoadedFusionConfig,
} from "../config/load.ts";
import { FusionRoles, FusionTier, type FusionTier as FusionTierId } from "../config/schema.ts";
import {
	cooledCandidateKeys,
	lookupFromRegistry,
	resolveRole,
	type AvailabilityLookup,
} from "../router/availability.ts";
import type { ModelCostRates } from "../router/cache-guard.ts";
import { isUnpriced } from "../router/cache-guard.ts";
import { FUSION_PROVIDER } from "../router/state.ts";
import {
	computeFusionStats,
	formatFusionStats,
	type ComputeFusionStatsInput,
} from "./stats.ts";
import { formatStatusReport, refreshFusionStatus, type StatusCostContext } from "./status.ts";

export const FUSION_COMMAND_ARGS = [
	"status",
	"stats",
	"roles",
	"critique",
	"reload",
	"standard",
	"high",
	"max",
] as const;

export type FusionCommandArg = (typeof FUSION_COMMAND_ARGS)[number];

export type FusionCommandsHost = {
	getLoaded: () => LoadedFusionConfig;
	/** Reload layered config and re-register virtual models (limits + route closures). */
	reload: (ctx: ExtensionContext) => Promise<LoadedFusionConfig>;
	/** Manual Critique trigger (M4); wired from workflows/critique.ts. */
	runCritique?: (ctx: ExtensionCommandContext) => Promise<void>;
};

function isTierArg(value: string): value is FusionTierId {
	return (FusionTier as readonly string[]).includes(value);
}

function candidateKey(provider: string, id: string): string {
	return `${provider}/${id}`;
}

/** Pure parser for /fusion args (first token). */
export function parseFusionArg(args: string): string {
	return args.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
}

export function fusionArgumentCompletions(prefix: string): { value: string; label: string }[] | null {
	const needle = prefix.trim().toLowerCase();
	const matches = FUSION_COMMAND_ARGS.filter((arg) => arg.startsWith(needle));
	if (matches.length === 0) return null;
	return matches.map((arg) => ({ value: arg, label: arg }));
}

export async function formatRolesReport(
	loaded: LoadedFusionConfig,
	lookup: AvailabilityLookup,
	tiers: readonly FusionTierId[] = FusionTier,
	options?: { branch?: readonly import("@earendil-works/pi-coding-agent").SessionEntry[]; nowMs?: number },
): Promise<string> {
	const cooled = cooledCandidateKeys(
		options?.branch,
		loaded.config.retry.cooldownMs,
		options?.nowMs ?? Date.now(),
		loaded.config.retry.sameModelAttempts + 1,
	);
	const lines: string[] = ["Fusion roles (resolved candidates that may receive code):"];
	for (const tier of tiers) {
		lines.push(`\n[${tier}]`);
		for (const role of FusionRoles) {
			const layer = resolveRoleConfigLayer(loaded, tier, role);
			const resolution = await resolveRole(loaded.config, tier, role, lookup, {
				branch: options?.branch,
				cooldownMs: loaded.config.retry.cooldownMs,
				failureThreshold: loaded.config.retry.sameModelAttempts + 1,
				nowMs: options?.nowMs ?? Date.now(),
			});
			if (resolution.ok) {
				const { candidate } = resolution.resolved;
				const modelReasoning = (resolution.resolved.model as { reasoning?: boolean }).reasoning;
				let thinkingNote = "";
				if (candidate.thinkingLevel) {
					thinkingNote =
						role === "classifier"
							? ` thinking=${candidate.thinkingLevel}(忽略: classifier 不支持 reasoning)`
							: modelReasoning === false
								? ` thinking=${candidate.thinkingLevel}(忽略: 模型 reasoning=false)`
								: ` thinking=${candidate.thinkingLevel}`;
				}
				const cooldownNote = cooled.has(candidateKey(candidate.provider, candidate.id))
					? ` 冷却中(cooldown ${loaded.config.retry.cooldownMs}ms)`
					: "";
				lines.push(
					`  ${role}: ${candidateKey(candidate.provider, candidate.id)}  来源=${formatConfigLayer(layer)}  可用=是${thinkingNote}${cooldownNote}`,
				);
				if (cooldownNote) lines.push(`    · ${candidateKey(candidate.provider, candidate.id)}: 冷却中（连续失败，cooldownMs 内跳过）`);
				for (const skip of resolution.skipped) {
					if (!/in cooldown/.test(skip.message)) continue;
					lines.push(
						`    · ${candidateKey(skip.candidate.provider, skip.candidate.id)}: 冷却中（连续失败，cooldownMs=${loaded.config.retry.cooldownMs} 内已跳过）`,
					);
				}
			} else {
				lines.push(`  ${role}: (无可用候选)  来源=${formatConfigLayer(layer)}  可用=否 — ${resolution.reason}`);
				for (const skip of resolution.skipped.slice(0, 3)) {
					lines.push(`    · ${candidateKey(skip.candidate.provider, skip.candidate.id)}: ${skip.message}`);
				}
			}
		}
	}
	lines.push(`\n配置层: ${loaded.layers.join(" → ")}`);
	if (loaded.paths.user) lines.push(`用户: ${loaded.paths.user}`);
	if (loaded.paths.project) lines.push(`项目: ${loaded.paths.project}`);
	return lines.join("\n");
}

function ratesFromUnknown(cost: unknown): ModelCostRates | undefined {
	if (!cost || typeof cost !== "object") return undefined;
	const c = cost as Record<string, unknown>;
	if (
		typeof c.input !== "number" ||
		typeof c.output !== "number" ||
		typeof c.cacheRead !== "number" ||
		typeof c.cacheWrite !== "number"
	) {
		return undefined;
	}
	return {
		input: c.input,
		output: c.output,
		cacheRead: c.cacheRead,
		cacheWrite: c.cacheWrite,
	};
}

/** Resolve catalog cost lookup + root_heavy rates for stats/status (SPEC §4.7). */
export async function resolveStatsCostContext(
	loaded: LoadedFusionConfig,
	lookup: AvailabilityLookup,
	tier: FusionTierId | undefined,
): Promise<StatusCostContext> {
	const getModelCost = (provider: string, model: string): ModelCostRates | undefined => {
		const chat = lookup.findChat?.(provider, model);
		if (chat) return ratesFromUnknown(chat.cost);
		const clf = lookup.findClassifier?.(provider, model);
		if (clf) return ratesFromUnknown(clf.cost);
		for (const m of lookup.getAvailableChat()) {
			if (m.provider === provider && m.id === model) return ratesFromUnknown(m.cost);
		}
		return undefined;
	};

	let rootHeavyCost: ModelCostRates | undefined;
	let rootWorkhorseCost: ModelCostRates | undefined;
	if (tier) {
		const heavy = await resolveRole(loaded.config, tier, "root_heavy", lookup);
		if (heavy.ok) {
			rootHeavyCost = ratesFromUnknown(heavy.resolved.model.cost);
			if (isUnpriced(rootHeavyCost)) rootHeavyCost = undefined;
		}
		const workhorse = await resolveRole(loaded.config, tier, "root_workhorse", lookup);
		if (workhorse.ok) {
			rootWorkhorseCost = ratesFromUnknown(workhorse.resolved.model.cost);
			if (isUnpriced(rootWorkhorseCost)) rootWorkhorseCost = undefined;
		}
	}

	return { rootHeavyCost, rootWorkhorseCost, getModelCost };
}

function activeTier(ctx: ExtensionCommandContext): FusionTierId | undefined {
	const model = ctx.model;
	if (!model || model.provider !== FUSION_PROVIDER) return undefined;
	if ((FusionTier as readonly string[]).includes(model.id)) {
		return model.id as FusionTierId;
	}
	return undefined;
}

async function switchTier(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	tier: FusionTierId,
): Promise<void> {
	const model = ctx.modelRegistry.find(FUSION_PROVIDER, tier);
	if (!model) {
		ctx.ui.notify(`fusion/${tier} is not registered`, "error");
		return;
	}
	const ok = await pi.setModel(model);
	if (!ok) {
		ctx.ui.notify(`Failed to select fusion/${tier} (provider auth?)`, "error");
		return;
	}
	ctx.ui.notify(`Selected fusion/${tier}`, "info");
	refreshFusionStatus(ctx);
}

/**
 * Register the `/fusion` slash command. Call once from the extension entry.
 */
export function registerFusionCommands(pi: ExtensionAPI, host: FusionCommandsHost): void {
	pi.registerCommand("fusion", {
		description: "Fusion model routing: status | stats | standard | high | max | roles | critique | reload",
		getArgumentCompletions: (argumentPrefix) => fusionArgumentCompletions(argumentPrefix),
		handler: async (args, ctx) => {
			const arg = parseFusionArg(args);

			if (!arg || arg === "status") {
				const lookup = lookupFromRegistry(ctx.modelRegistry);
				const cost = await resolveStatsCostContext(host.getLoaded(), lookup, activeTier(ctx));
				ctx.ui.notify(formatStatusReport(ctx, cost), "info");
				refreshFusionStatus(ctx, cost);
				return;
			}

			if (isTierArg(arg)) {
				await switchTier(pi, ctx, arg);
				return;
			}

			if (arg === "roles") {
				const lookup = lookupFromRegistry(ctx.modelRegistry);
				const branch =
					typeof ctx.sessionManager?.getBranch === "function" ? ctx.sessionManager.getBranch() : [];
				const report = await formatRolesReport(host.getLoaded(), lookup, FusionTier, { branch });
				ctx.ui.notify(report, "info");
				return;
			}

			if (arg === "reload") {
				const loaded = await host.reload(ctx);
				const warningText =
					loaded.warnings.length > 0
						? `\nWarnings:\n${loaded.warnings.map((w) => `  - ${w.message}`).join("\n")}`
						: "";
				ctx.ui.notify(
					`Fusion config reloaded (${loaded.layers.join(" → ")})${warningText}`,
					loaded.warnings.length > 0 ? "warning" : "info",
				);
				const lookup = lookupFromRegistry(ctx.modelRegistry);
				const cost = await resolveStatsCostContext(loaded, lookup, activeTier(ctx));
				refreshFusionStatus(ctx, cost);
				return;
			}

			if (arg === "stats") {
				const lookup = lookupFromRegistry(ctx.modelRegistry);
				const cost = await resolveStatsCostContext(host.getLoaded(), lookup, activeTier(ctx));
				const input: ComputeFusionStatsInput = {
					branch:
						typeof ctx.sessionManager?.getBranch === "function"
							? ctx.sessionManager.getBranch()
							: [],
					rootHeavyCost: cost.rootHeavyCost,
					rootWorkhorseCost: cost.rootWorkhorseCost,
					getModelCost: cost.getModelCost,
				};
				ctx.ui.notify(formatFusionStats(computeFusionStats(input)), "info");
				refreshFusionStatus(ctx, cost);
				return;
			}

			if (arg === "critique") {
				if (!host.runCritique) {
					ctx.ui.notify("Fusion critique: handler not registered.", "error");
					return;
				}
				await host.runCritique(ctx);
				return;
			}

			ctx.ui.notify(
				`Unknown /fusion argument "${arg}". Try: ${FUSION_COMMAND_ARGS.join(" | ")}`,
				"warning",
			);
		},
	});
}

/** Test helper: reload options mirror session_start / /fusion reload. */
export function reloadFusionConfig(ctx: ExtensionContext, packageRoot?: string): LoadedFusionConfig {
	return loadFusionConfig({
		cwd: ctx.cwd,
		isProjectTrusted: ctx.isProjectTrusted(),
		packageRoot,
		notify: (message, level) => ctx.ui.notify(message, level ?? "warning"),
	});
}

