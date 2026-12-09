/**
 * Data-driven pattern selection: {tier, intent, verifiable?} → pattern (SPEC §4.3).
 * Decision rows never reference model ids; physical models come from role resolution.
 */
import type {
	DecisionRow,
	FusionConfig,
	FusionIntents,
	FusionPatterns,
	FusionTier,
} from "../config/schema.ts";

export type DecisionInput = {
	tier: FusionTier;
	intent: FusionIntents;
	verifiable?: boolean;
};

export type DecisionOutcome = {
	pattern: FusionPatterns;
	allowEscalation: boolean;
	/** Which table row matched, if any. */
	row?: DecisionRow;
	/** Why the final pattern differs from the raw row (cap / missing row). */
	note?: string;
};

function tierAllows(config: FusionConfig, tier: FusionTier, pattern: FusionPatterns): boolean {
	return config.tiers[tier].patterns.includes(pattern);
}

/**
 * Prefer an exact verifiable match when the caller supplies one and a row declares it;
 * otherwise fall back to rows that omit `verifiable` (wildcard).
 */
export function findDecisionRow(
	table: readonly DecisionRow[],
	input: DecisionInput,
): DecisionRow | undefined {
	const tierRows = table.filter((row) => row.tier === input.tier && row.intent === input.intent);
	if (tierRows.length === 0) return undefined;

	if (typeof input.verifiable === "boolean") {
		const exact = tierRows.find((row) => row.verifiable === input.verifiable);
		if (exact) return exact;
	}

	const wildcard = tierRows.find((row) => row.verifiable === undefined);
	if (wildcard) return wildcard;
	// A caller-supplied verifiable flag must not match a row that requires the opposite value.
	if (typeof input.verifiable === "boolean") return undefined;
	return tierRows[0];
}

/**
 * Cap a pattern to what the tier allows, preferring cascade over single when
 * critique is disallowed but cascade is allowed (hard intents on standard).
 */
export function capPatternToTier(
	config: FusionConfig,
	tier: FusionTier,
	pattern: FusionPatterns,
): { pattern: FusionPatterns; note?: string } {
	if (tierAllows(config, tier, pattern)) return { pattern };

	if (pattern === "critique" && tierAllows(config, tier, "cascade")) {
		return { pattern: "cascade", note: "critique not allowed on tier → cascade" };
	}
	if (pattern !== "single" && tierAllows(config, tier, "single")) {
		return { pattern: "single", note: `${pattern} not allowed on tier → single` };
	}
	// Tier must have at least one pattern per schema; pick the first.
	const fallback = config.tiers[tier].patterns[0] ?? "single";
	return {
		pattern: fallback,
		note: `${pattern} not allowed on tier → ${fallback}`,
	};
}

/** Map classifier/heuristic output to a routing pattern via the configured decision table. */
export function resolvePattern(
	config: FusionConfig,
	input: DecisionInput,
): DecisionOutcome {
	const row = findDecisionRow(config.decisionTable, input);
	if (!row) {
		const capped = capPatternToTier(config, input.tier, "single");
		return {
			pattern: capped.pattern,
			allowEscalation: false,
			note: capped.note ?? "no decision row → single",
		};
	}

	const capped = capPatternToTier(config, input.tier, row.pattern);
	return {
		pattern: capped.pattern,
		allowEscalation: row.allowEscalation && capped.pattern !== "single",
		row,
		note: capped.note,
	};
}
