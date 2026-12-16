/**
 * Honest /fusion stats (SPEC §4.7 M5): actual vs root_heavy baseline from branch.
 * No in-memory accumulator — always recompute from sessionManager.getBranch().
 */
import type { Usage } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
	estimateUsd,
	isUnpriced,
	type ModelCostRates,
} from "../router/cache-guard.ts";
import {
	FUSION_CRITIQUE_CUSTOM_TYPE,
	FUSION_DECISION_CUSTOM_TYPE,
	FUSION_ESCALATE_CUSTOM_TYPE,
	type FusionDecisionData,
} from "../router/markers.ts";

/** Providers whose catalog prices are subscription list prices (reference only). */
export const SUBSCRIPTION_PROVIDERS = new Set([
	"github-copilot",
	"copilot",
	"cursor",
]);

export type TokenBreakdown = {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
};

export type UsageBucketKey = {
	provider: string;
	model: string;
	kind: string;
};

export type UsageBucket = UsageBucketKey & {
	requests: number;
	tokens: TokenBreakdown;
	/** Sum of usage.cost.total for priced rows (USD). */
	actualUsd: number;
};

export type FusionStatsReport = {
	/** Sum of priced actual USD (assistant + fusion-* sidecar). */
	actualUsd: number;
	workhorseBaselineUsd: number | null;
	savingsVsWorkhorseUsd: number | null;
	savingsVsWorkhorseRatio: number | null;
	patternShares: { pattern: string; count: number; ratio: number }[];
	decisionCount: number;
	escalateCount: number;
	escalateRate: number | null;
	critiqueCount: number;
	critiqueRate: number | null;
	cacheHitRate: number | null;
	avgCostByPattern: Record<string, number>;
	/** Same priced tokens re-billed at root_heavy catalog rates (estimate). */
	baselineUsd: number | null;
	savingsUsd: number | null;
	/** (baseline - actual) / baseline; null when incomplete or baseline 0. */
	savingsRatio: number | null;
	priced: UsageBucket[];
	unpriced: UsageBucket[];
	incomplete: boolean;
	hasSubscriptionCatalog: boolean;
	notes: string[];
};

function emptyTokens(): TokenBreakdown {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

function addTokens(target: TokenBreakdown, usage: UsageLike): void {
	target.input += usage.input ?? 0;
	target.output += usage.output ?? 0;
	target.cacheRead += usage.cacheRead ?? 0;
	target.cacheWrite += usage.cacheWrite ?? 0;
}

function totalTokens(tokens: TokenBreakdown): number {
	return tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
}

export type UsageLike = {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	cost?: { total?: number };
};

function bucketKey(provider: string, model: string, kind: string): string {
	return `${kind}\0${provider}\0${model}`;
}

function ensureBucket(
	map: Map<string, UsageBucket>,
	provider: string,
	model: string,
	kind: string,
): UsageBucket {
	const key = bucketKey(provider, model, kind);
	let row = map.get(key);
	if (!row) {
		row = {
			provider,
			model,
			kind,
			requests: 0,
			tokens: emptyTokens(),
			actualUsd: 0,
		};
		map.set(key, row);
	}
	return row;
}

/** Extract assistant + fusion-* usage rows from a session branch. */
export function collectBranchUsage(branch: readonly SessionEntry[]): {
	provider: string;
	model: string;
	kind: string;
	usage: UsageLike;
}[] {
	const rows: {
		provider: string;
		model: string;
		kind: string;
		usage: UsageLike;
	}[] = [];

	for (const entry of branch) {
		if (entry.type === "message") {
			const message = entry.message as {
				role?: string;
				provider?: string;
				model?: string;
				usage?: Usage;
			};
			if (message.role !== "assistant" || !message.usage) continue;
			const provider = typeof message.provider === "string" ? message.provider : "?";
			const model = typeof message.model === "string" ? message.model : "?";
			rows.push({
				provider,
				model,
				kind: "assistant",
				usage: message.usage,
			});
			continue;
		}

		if (entry.type === "usage") {
			const kind = entry.kind;
			if (!kind.startsWith("fusion-")) continue;
			rows.push({
				provider: entry.provider,
				model: entry.model,
				kind,
				usage: entry.usage,
			});
		}
	}

	return rows;
}

export type ComputeFusionStatsInput = {
	branch: readonly SessionEntry[];
	/** Catalog rates for the resolved root_heavy model; missing ⇒ no baseline. */
	rootHeavyCost?: ModelCostRates;
	/** Catalog rates for root_workhorse; missing ⇒ no workhorse baseline (F11). */
	rootWorkhorseCost?: ModelCostRates;
	/** Lookup catalog rates for provider/id (availability / registry). */
	getModelCost?: (provider: string, model: string) => ModelCostRates | undefined;
	subscriptionProviders?: ReadonlySet<string>;
};

/**
 * Recompute honest savings from branch (SPEC §4.7).
 * Unpriced models (cost missing / all-zero) are listed separately and excluded
 * from the savings ratio.
 */
export function computeFusionStats(input: ComputeFusionStatsInput): FusionStatsReport {
	const subscriptionProviders = input.subscriptionProviders ?? SUBSCRIPTION_PROVIDERS;
	const pricedMap = new Map<string, UsageBucket>();
	const unpricedMap = new Map<string, UsageBucket>();
	const notes: string[] = [
		"基线为估算：将已定价请求的 token（含 cache 读写）按当前档位 root_heavy 目录价重算。",
	];

	let actualUsd = 0;
	let baselineUsd = 0;
	let workhorseBaselineUsd = 0;
	let totalInput = 0;
	let totalCacheRead = 0;
	let hasPriced = false;
	let hasUnpriced = false;
	let hasSubscriptionCatalog = false;
	let baselinePossible = Boolean(input.rootHeavyCost && !isUnpriced(input.rootHeavyCost));
	const workhorsePossible = Boolean(input.rootWorkhorseCost && !isUnpriced(input.rootWorkhorseCost));

	for (const row of collectBranchUsage(input.branch)) {
		totalInput += row.usage.input ?? 0;
		totalCacheRead += row.usage.cacheRead ?? 0;
		const catalog = input.getModelCost?.(row.provider, row.model);
		const unpriced = isUnpriced(catalog);
		const tokens = emptyTokens();
		addTokens(tokens, row.usage);

		if (subscriptionProviders.has(row.provider)) {
			hasSubscriptionCatalog = true;
		}

		if (unpriced) {
			hasUnpriced = true;
			const bucket = ensureBucket(unpricedMap, row.provider, row.model, row.kind);
			bucket.requests += 1;
			addTokens(bucket.tokens, row.usage);
			continue;
		}

		// Prefer recorded usage.cost.total; if absent/zero with tokens, re-bill at catalog rates.
		let requestCost =
			typeof row.usage.cost?.total === "number" ? row.usage.cost.total : 0;
		if (requestCost === 0 && totalTokens(tokens) > 0 && catalog) {
			requestCost = estimateUsd(
				{
					input: tokens.input,
					output: tokens.output,
					cacheRead: tokens.cacheRead,
					cacheWrite: tokens.cacheWrite,
				},
				catalog,
			);
		}

		hasPriced = true;
		const bucket = ensureBucket(pricedMap, row.provider, row.model, row.kind);
		bucket.requests += 1;
		addTokens(bucket.tokens, row.usage);
		bucket.actualUsd += requestCost;
		actualUsd += requestCost;

		if (baselinePossible && input.rootHeavyCost) {
			baselineUsd += estimateUsd(
				{
					input: tokens.input,
					output: tokens.output,
					cacheRead: tokens.cacheRead,
					cacheWrite: tokens.cacheWrite,
				},
				input.rootHeavyCost,
			);
		}
		if (workhorsePossible && input.rootWorkhorseCost) {
			workhorseBaselineUsd += estimateUsd(
				{ input: tokens.input, output: tokens.output, cacheRead: tokens.cacheRead, cacheWrite: tokens.cacheWrite },
				input.rootWorkhorseCost,
			);
		}
	}

	if (hasUnpriced) {
		notes.push("部分模型无定价，节省数据不完整（无定价请求不计入节省比例）。");
	}
	if (!baselinePossible) {
		notes.push("无法解析 root_heavy 定价，基线未计算。");
		baselinePossible = false;
	}
	if (hasSubscriptionCatalog) {
		notes.push("订阅制 provider（如 Copilot）的目录价仅为换算参考，非账单金额。");
	}

	const incomplete = hasUnpriced || !baselinePossible;
	const baseline = baselinePossible ? baselineUsd : null;
	const savingsUsd = baseline !== null ? baseline - actualUsd : null;
	let savingsRatio: number | null = null;
	if (baseline !== null && baseline > 0 && hasPriced) {
		savingsRatio = (baseline - actualUsd) / baseline;
	}

	// F11 aggregates from branch custom entries (no in-memory state).
	// Decisions are deduplicated by turnKey (first wins; entries without a
	// turnKey fall back to their entry id) so a duplicated fusion-decision
	// never inflates counts, shares, rates, or per-pattern cost denominators.
	const rawDecisionEntries = input.branch.filter(
		(entry) => entry.type === "custom" && entry.customType === FUSION_DECISION_CUSTOM_TYPE,
	);
	const seenDecisionKeys = new Set<string>();
	const decisionEntries = rawDecisionEntries.filter((entry) => {
		const data = (entry as Extract<SessionEntry, { type: "custom" }>).data as
			| FusionDecisionData
			| undefined;
		const key =
			typeof data?.turnKey === "string" && data.turnKey
				? `turn:${data.turnKey}`
				: `entry:${entry.id}`;
		if (seenDecisionKeys.has(key)) return false;
		seenDecisionKeys.add(key);
		return true;
	});
	const keptDecisionEntryIds = new Set(decisionEntries.map((entry) => entry.id));
	const decisionCount = decisionEntries.length;
	const patternCounts = new Map<string, number>();
	for (const entry of decisionEntries) {
		const data = (entry as Extract<SessionEntry, { type: "custom" }>).data as FusionDecisionData | undefined;
		const pattern = data?.pattern ?? "unknown";
		patternCounts.set(pattern, (patternCounts.get(pattern) ?? 0) + 1);
	}
	const patternShares = [...patternCounts.entries()].map(([pattern, count]) => ({
		pattern,
		count,
		ratio: decisionCount > 0 ? count / decisionCount : 0,
	}));
	const escalateEntries = input.branch.filter(
		(entry) => entry.type === "custom" && entry.customType === FUSION_ESCALATE_CUSTOM_TYPE,
	);
	const escalateCount = escalateEntries.length;
	// Rate is per-turn (distinct turnKey), clamped to <=1: a turn can carry
	// more than one fusion-escalate entry (judge reject + verify-fail path).
	const escalatedTurnKeys = new Set(
		escalateEntries.map((entry) =>
			(entry as Extract<SessionEntry, { type: "custom" }>).data &&
			typeof ((entry as Extract<SessionEntry, { type: "custom" }>).data as { turnKey?: unknown }).turnKey === "string"
				? String(((entry as Extract<SessionEntry, { type: "custom" }>).data as { turnKey: string }).turnKey)
				: entry.id,
		),
	);
	const critiqueCount = input.branch.filter(
		(entry) => entry.type === "custom_message" && entry.customType === FUSION_CRITIQUE_CUSTOM_TYPE,
	).length;
	const cacheDenom = totalInput + totalCacheRead;
	const cacheHitRate = cacheDenom > 0 ? totalCacheRead / cacheDenom : null;
	const segmentCost = new Map<string, number>();
	{
		let currentPattern: string | undefined;
		for (const entry of input.branch) {
			if (entry.type === "custom" && entry.customType === FUSION_DECISION_CUSTOM_TYPE) {
				// Duplicate (same turnKey) decisions do not re-segment costs (F11).
				if (!keptDecisionEntryIds.has(entry.id)) continue;
				currentPattern = (entry.data as FusionDecisionData | undefined)?.pattern ?? "unknown";
				continue;
			}
			if (!currentPattern) continue;
			let provider: string | undefined;
			let model: string | undefined;
			let usage: UsageLike | undefined;
			if (entry.type === "message") {
				const message = entry.message as { role?: string; provider?: string; model?: string; usage?: UsageLike };
				if (message.role !== "assistant" || !message.usage) continue;
				provider = message.provider; model = message.model; usage = message.usage;
			} else if (entry.type === "usage" && entry.kind.startsWith("fusion-")) {
				provider = entry.provider; model = entry.model; usage = entry.usage;
			} else continue;
			const catalog = provider && model ? input.getModelCost?.(provider, model) : undefined;
			if (isUnpriced(catalog) || !usage) continue;
			let cost = typeof usage.cost?.total === "number" ? usage.cost.total : 0;
			if (cost === 0 && catalog) {
				cost = estimateUsd({ input: usage.input ?? 0, output: usage.output ?? 0, cacheRead: usage.cacheRead ?? 0, cacheWrite: usage.cacheWrite ?? 0 }, catalog);
			}
			segmentCost.set(currentPattern, (segmentCost.get(currentPattern) ?? 0) + cost);
		}
	}
	const avgCostByPattern: Record<string, number> = {};
	for (const [pattern, count] of patternCounts) {
		avgCostByPattern[pattern] = count > 0 ? (segmentCost.get(pattern) ?? 0) / count : 0;
	}

	if (!hasPriced && !hasUnpriced) {
		notes.push("本会话尚无 assistant / fusion-* usage。");
	}

	const workhorseBaseline = workhorsePossible ? workhorseBaselineUsd : null;
	const savingsVsWorkhorseUsd = workhorseBaseline !== null ? workhorseBaseline - actualUsd : null;
	return {
		actualUsd,
		workhorseBaselineUsd: workhorseBaseline,
		savingsVsWorkhorseUsd,
		savingsVsWorkhorseRatio:
			workhorseBaseline !== null && workhorseBaseline > 0 && hasPriced
				? (workhorseBaseline - actualUsd) / workhorseBaseline
				: null,
		patternShares,
		decisionCount,
		escalateCount,
		escalateRate: decisionCount > 0 ? Math.min(1, escalatedTurnKeys.size / decisionCount) : null,
		critiqueCount,
		critiqueRate: decisionCount > 0 ? Math.min(1, critiqueCount / decisionCount) : null,
		cacheHitRate,
		avgCostByPattern,
		baselineUsd: baseline,
		savingsUsd,
		savingsRatio,
		priced: [...pricedMap.values()],
		unpriced: [...unpricedMap.values()],
		incomplete,
		hasSubscriptionCatalog,
		notes,
	};
}

function formatUsd(value: number): string {
	if (Math.abs(value) >= 1) return `$${value.toFixed(4)}`;
	if (Math.abs(value) >= 0.01) return `$${value.toFixed(6)}`;
	return `$${value.toFixed(8)}`;
}

function formatPct(ratio: number): string {
	return `${(ratio * 100).toFixed(1)}%`;
}

function formatTokens(tokens: TokenBreakdown): string {
	return `in=${tokens.input} out=${tokens.output} cacheR=${tokens.cacheRead} cacheW=${tokens.cacheWrite} Σ=${totalTokens(tokens)}`;
}

function formatBucketLines(title: string, buckets: UsageBucket[], withUsd: boolean): string[] {
	if (buckets.length === 0) return [`${title}: (none)`];
	const lines = [`${title}:`];
	for (const b of buckets) {
		const head = `  ${b.kind} ${b.provider}/${b.model} ×${b.requests}`;
		const usd = withUsd ? `  actual=${formatUsd(b.actualUsd)}` : "";
		lines.push(`${head}${usd}`);
		lines.push(`    tokens: ${formatTokens(b.tokens)}`);
	}
	return lines;
}

/** Human-readable /fusion stats report. */
export function formatFusionStats(report: FusionStatsReport): string {
	const lines: string[] = ["Fusion stats"];
	lines.push(`  actual: ${formatUsd(report.actualUsd)}`);
	if (report.baselineUsd !== null) {
		lines.push(`  baseline (root_heavy estimate): ${formatUsd(report.baselineUsd)}`);
	} else {
		lines.push("  baseline (root_heavy estimate): (unavailable)");
	}
	if (report.savingsUsd !== null && report.savingsRatio !== null) {
		lines.push(
			`  savings: ${formatUsd(report.savingsUsd)} (${formatPct(report.savingsRatio)})` +
				(report.incomplete ? " — incomplete" : ""),
		);
	} else if (report.savingsUsd !== null) {
		lines.push(`  savings: ${formatUsd(report.savingsUsd)} (ratio n/a)`);
	} else {
		lines.push("  savings: (n/a)");
	}

	lines.push(
		report.workhorseBaselineUsd !== null
			? `  baseline (root_workhorse estimate): ${formatUsd(report.workhorseBaselineUsd)}`
			: "  baseline (root_workhorse estimate): (unavailable)",
	);
	if (report.savingsVsWorkhorseUsd !== null && report.savingsVsWorkhorseRatio !== null) {
		lines.push(`  savings vs workhorse: ${formatUsd(report.savingsVsWorkhorseUsd)} (${formatPct(report.savingsVsWorkhorseRatio)})`);
	}
	if (report.patternShares.length > 0) {
		lines.push("  patterns:");
		for (const share of report.patternShares) {
			lines.push(`    ${share.pattern}: ${formatPct(share.ratio)} (${share.count})`);
		}
	}
	lines.push(
		`  escalate rate: ${report.escalateRate !== null ? formatPct(report.escalateRate) : "(n/a)"} (${report.escalateCount}/${report.decisionCount})`,
		`  critique rate: ${report.critiqueRate !== null ? formatPct(report.critiqueRate) : "(n/a)"} (${report.critiqueCount}/${report.decisionCount})`,
		`  cache hit rate: ${report.cacheHitRate !== null ? formatPct(report.cacheHitRate) : "(n/a)"}`,
	);
	const avgEntries = Object.entries(report.avgCostByPattern);
	if (avgEntries.length > 0) {
		lines.push("  avg cost by pattern:");
		for (const [pattern, avg] of avgEntries) lines.push(`    ${pattern}: ${formatUsd(avg)}`);
	}
	lines.push(...formatBucketLines("Priced", report.priced, true));
	lines.push(...formatBucketLines("Unpriced (excluded from savings %)", report.unpriced, false));
	lines.push("Notes:");
	for (const note of report.notes) {
		lines.push(`  · ${note}`);
	}
	return lines.join("\n");
}

/** One-line savings blurb for status footer / notify. */
export function formatSavingsSummary(report: FusionStatsReport): string {
	if (report.priced.length === 0 && report.unpriced.length === 0) {
		return "no usage yet";
	}
	if (report.savingsRatio !== null && report.savingsUsd !== null) {
		const flag = report.incomplete ? "~" : "";
		return `${flag}save ${formatPct(report.savingsRatio)} (${formatUsd(report.actualUsd)} vs ${formatUsd(report.baselineUsd!)} est.)`;
	}
	if (report.unpriced.length > 0 && report.priced.length === 0) {
		const req = report.unpriced.reduce((n, b) => n + b.requests, 0);
		const tok = report.unpriced.reduce((n, b) => n + totalTokens(b.tokens), 0);
		return `unpriced only: ${req} req / ${tok} tok (savings n/a)`;
	}
	return `actual ${formatUsd(report.actualUsd)} (baseline n/a)`;
}
