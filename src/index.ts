/**
 * pi-copilot-fusion — registers fusion/standard|high|max virtual models.
 * Physical routing is exclusively via registerVirtualModel.route()+state (SPEC §2).
 * pi.setModel is only used from /fusion <tier> in ui/commands.ts (SPEC §2.10).
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadFusionConfig, type LoadedFusionConfig } from "./config/load.ts";
import type { FusionConfig, FusionTier } from "./config/schema.ts";
import { FusionTier as TierIds } from "./config/schema.ts";
import { lookupFromRegistry } from "./router/availability.ts";
import {
	FUSION_PROVIDER,
	FUSION_THINKING_LEVELS,
	computeVirtualLimits,
	createRoute,
	fusionModelName,
} from "./router/route.ts";
import type { FusionState } from "./router/state.ts";
import {
	registerFusionCommands,
	resolveStatsCostContext,
} from "./ui/commands.ts";
import { refreshFusionStatus } from "./ui/status.ts";
import { createCascadeHandlers } from "./workflows/cascade.ts";
import {
	createCritiqueHandlers,
	omitCritiqueFromCompaction,
	registerConsultCriticsTool,
	runManualCritique,
} from "./workflows/critique.ts";

type RuntimeConfig = {
	config: FusionConfig;
	loaded: LoadedFusionConfig;
};

function activeFusionTier(ctx: ExtensionContext): FusionTier | undefined {
	const model = ctx.model;
	if (!model || model.provider !== FUSION_PROVIDER) return undefined;
	if ((TierIds as readonly string[]).includes(model.id)) {
		return model.id as FusionTier;
	}
	return undefined;
}

export default function (pi: ExtensionAPI): void {
	const runtime: RuntimeConfig = {
		loaded: loadFusionConfig({ isProjectTrusted: false }),
		get config() {
			return this.loaded.config;
		},
	};

	async function registerTiers(ctx?: ExtensionContext): Promise<void> {
		const config = runtime.config;
		const lookup = ctx ? lookupFromRegistry(ctx.modelRegistry) : undefined;

		for (const tier of TierIds) {
			const limits = lookup ? await computeVirtualLimits(config, tier, lookup) : {};
			pi.registerVirtualModel<FusionState>({
				provider: FUSION_PROVIDER,
				id: tier,
				name: fusionModelName(tier),
				thinkingLevels: [...FUSION_THINKING_LEVELS],
				...(limits.contextWindow !== undefined ? { contextWindow: limits.contextWindow } : {}),
				...(limits.maxTokens !== undefined ? { maxTokens: limits.maxTokens } : {}),
				route: createRoute(tier, {
					getConfig: () => runtime.config,
					appendUsage: (record) => pi.appendUsage(record),
					appendEntry: (customType, data) => pi.appendEntry(customType, data),
				}),
			});
		}
	}

	async function reload(ctx: ExtensionContext): Promise<LoadedFusionConfig> {
		runtime.loaded = loadFusionConfig({
			cwd: ctx.cwd,
			isProjectTrusted: ctx.isProjectTrusted(),
			notify: (message, level) => ctx.ui.notify(message, level ?? "warning"),
		});
		await registerTiers(ctx);
		return runtime.loaded;
	}

	// Queue registrations at load; session_start refreshes limits from live availability.
	void registerTiers().catch(() => {});

	const critiqueHost = {
		getConfig: () => runtime.config,
		getTier: activeFusionTier,
		appendUsage: (record: Parameters<typeof pi.appendUsage>[0]) => pi.appendUsage(record),
	};

	registerFusionCommands(pi, {
		getLoaded: () => runtime.loaded,
		reload,
		runCritique: (ctx) => runManualCritique(pi, ctx, critiqueHost),
	});

	const cascade = createCascadeHandlers({
		getConfig: () => runtime.config,
		getTier: activeFusionTier,
		appendUsage: (record) => pi.appendUsage(record),
	});
	pi.on("tool_call", cascade.onToolCall);
	pi.on("turn_end", async (event, ctx) => {
		const result = await cascade.onTurnEnd(event, ctx);
		// Status footer: only turn_end + commands (SPEC §4.7), never route().
		try {
			const lookup = lookupFromRegistry(ctx.modelRegistry);
			const cost = await resolveStatsCostContext(
				runtime.loaded,
				lookup,
				activeFusionTier(ctx),
			);
			refreshFusionStatus(ctx, cost);
		} catch {
			refreshFusionStatus(ctx);
		}
		return result;
	});

	const critique = createCritiqueHandlers(critiqueHost);
	pi.on("agent_before_settle", critique.onBeforeSettle);
	// SPEC §4.5.8: keep Critique feedback out of compaction summaries. Applies
	// regardless of the current model (critique entries may predate a switch);
	// returns nothing so pi's default summariser (or other extensions) still run.
	pi.on("session_before_compact", (event) => {
		try {
			omitCritiqueFromCompaction(event);
		} catch {
			// never block compaction
		}
	});
	registerConsultCriticsTool(pi, critiqueHost);

	pi.on("model_select", async (_event, ctx) => {
		try {
			const lookup = lookupFromRegistry(ctx.modelRegistry);
			const cost = await resolveStatsCostContext(
				runtime.loaded,
				lookup,
				activeFusionTier(ctx),
			);
			refreshFusionStatus(ctx, cost);
		} catch {
			refreshFusionStatus(ctx);
		}
	});

	pi.on("session_start", async (_event, ctx) => {
		await reload(ctx);
	});
}

/** Exported for tests that need the provider/id constants. */
export { FUSION_PROVIDER, TierIds as FUSION_TIER_IDS };
export type { FusionTier };
