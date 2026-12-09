/**
 * M5 honest /fusion stats: actual vs root_heavy baseline, unpriced carve-out, sidecar kinds.
 */
import { describe, expect, it } from "vitest";
import type { Message, Usage } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { estimateUsd, type ModelCostRates } from "../src/router/cache-guard.ts";
import {
	collectBranchUsage,
	computeFusionStats,
	formatFusionStats,
	formatSavingsSummary,
} from "../src/ui/stats.ts";

const heavy: ModelCostRates = {
	input: 15,
	output: 75,
	cacheRead: 1.5,
	cacheWrite: 18.75,
};

const cheap: ModelCostRates = {
	input: 0.5,
	output: 1.5,
	cacheRead: 0.05,
	cacheWrite: 0.6,
};

function usage(
	tokens: { input: number; output: number; cacheRead?: number; cacheWrite?: number },
	rates: ModelCostRates | undefined,
): Usage {
	const input = tokens.input;
	const output = tokens.output;
	const cacheRead = tokens.cacheRead ?? 0;
	const cacheWrite = tokens.cacheWrite ?? 0;
	const costTotal = rates
		? estimateUsd({ input, output, cacheRead, cacheWrite }, rates)
		: 0;
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens: input + output + cacheRead + cacheWrite,
		cost: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			total: costTotal,
		},
	};
}

function assistantEntry(
	id: string,
	provider: string,
	model: string,
	u: Usage,
): SessionEntry {
	const message = {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: "openai-responses",
		provider,
		model,
		usage: u,
		stopReason: "stop",
		timestamp: Date.now(),
	} as Message;
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: new Date().toISOString(),
		message,
	} as SessionEntry;
}

function fusionUsageEntry(
	id: string,
	kind: string,
	provider: string,
	model: string,
	u: Usage,
): SessionEntry {
	return {
		type: "usage",
		id,
		parentId: null,
		timestamp: new Date().toISOString(),
		kind,
		provider,
		model,
		usage: u,
	} as SessionEntry;
}

describe("fusion stats (M5)", () => {
	it("collects assistant + fusion-* usage and ignores other usage kinds", () => {
		const branch: SessionEntry[] = [
			assistantEntry("a1", "openai", "draft", usage({ input: 100, output: 20 }, cheap)),
			fusionUsageEntry(
				"u1",
				"fusion-judge",
				"openai",
				"judge",
				usage({ input: 50, output: 10 }, cheap),
			),
			fusionUsageEntry(
				"u2",
				"cache_warm",
				"openai",
				"x",
				usage({ input: 999, output: 0 }, cheap),
			),
		];
		const rows = collectBranchUsage(branch);
		expect(rows.map((r) => r.kind).sort()).toEqual(["assistant", "fusion-judge"]);
	});

	it("computes actual vs root_heavy baseline including sidecar", () => {
		const draftUsage = usage({ input: 1000, output: 100, cacheRead: 500, cacheWrite: 0 }, cheap);
		const judgeUsage = usage({ input: 200, output: 30 }, cheap);
		const branch: SessionEntry[] = [
			assistantEntry("a1", "openai", "draft", draftUsage),
			fusionUsageEntry("u1", "fusion-judge", "openai", "judge", judgeUsage),
		];

		const catalog: Record<string, ModelCostRates> = {
			"openai/draft": cheap,
			"openai/judge": cheap,
		};
		const report = computeFusionStats({
			branch,
			rootHeavyCost: heavy,
			getModelCost: (p, m) => catalog[`${p}/${m}`],
		});

		expect(report.incomplete).toBe(false);
		expect(report.actualUsd).toBeCloseTo(draftUsage.cost.total + judgeUsage.cost.total, 10);
		const expectedBaseline =
			estimateUsd(
				{ input: 1000, output: 100, cacheRead: 500, cacheWrite: 0 },
				heavy,
			) + estimateUsd({ input: 200, output: 30 }, heavy);
		expect(report.baselineUsd).toBeCloseTo(expectedBaseline, 10);
		expect(report.savingsUsd).toBeCloseTo(expectedBaseline - report.actualUsd, 10);
		expect(report.savingsRatio).not.toBeNull();
		expect(report.savingsRatio!).toBeGreaterThan(0);
		expect(formatFusionStats(report)).toContain("基线为估算");
		expect(formatSavingsSummary(report)).toMatch(/save/);
	});

	it("lists unpriced models separately and marks savings incomplete", () => {
		const priced = usage({ input: 100, output: 10 }, cheap);
		const unpriced = usage({ input: 500, output: 50 }, undefined);
		const branch: SessionEntry[] = [
			assistantEntry("a1", "openai", "draft", priced),
			assistantEntry("a2", "aiclient2api-claude-kiro", "claude-opus", unpriced),
			fusionUsageEntry(
				"u1",
				"fusion-classifier",
				"aiclient2api-claude-kiro",
				"clf",
				unpriced,
			),
		];

		const report = computeFusionStats({
			branch,
			rootHeavyCost: heavy,
			getModelCost: (p, m) => {
				if (p === "openai" && m === "draft") return cheap;
				return undefined; // kiro → unpriced
			},
		});

		expect(report.incomplete).toBe(true);
		expect(report.priced).toHaveLength(1);
		expect(report.unpriced.length).toBeGreaterThanOrEqual(1);
		expect(report.actualUsd).toBeCloseTo(priced.cost.total, 10);
		// baseline only from priced tokens
		expect(report.baselineUsd).toBeCloseTo(
			estimateUsd({ input: 100, output: 10, cacheRead: 0, cacheWrite: 0 }, heavy),
			10,
		);
		expect(formatFusionStats(report)).toContain("部分模型无定价");
		expect(formatFusionStats(report)).toContain("Unpriced");
	});

	it("notes subscription catalog prices as reference", () => {
		const u = usage({ input: 10, output: 5 }, cheap);
		const report = computeFusionStats({
			branch: [assistantEntry("a1", "github-copilot", "claude-sonnet", u)],
			rootHeavyCost: heavy,
			getModelCost: () => cheap,
		});
		expect(report.hasSubscriptionCatalog).toBe(true);
		expect(formatFusionStats(report)).toContain("订阅制");
	});

	it("handles empty branch", () => {
		const report = computeFusionStats({ branch: [], rootHeavyCost: heavy });
		expect(report.actualUsd).toBe(0);
		expect(formatSavingsSummary(report)).toBe("no usage yet");
	});
});
