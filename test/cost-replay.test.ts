/**
 * Fixed usage + pricing replays for cache-guard (SPEC M3 / §4.6):
 * 1) cascade enabled, draft passes → no escalate (cheaper than always-heavy)
 * 2) cascade enabled, reject → escalate (costs more than pass, still below naive always-heavy cold)
 * 3) cascade disabled when ctx large + heavy cache hot + root ≠ drafter
 */
import { describe, expect, it } from "vitest";
import type { Message } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
	estimateColdPromptUsd,
	estimateContextTokens,
	estimateUsd,
	estimateWarmPromptUsd,
	isCacheHot,
	shouldEnableCascade,
	type CacheGuardModel,
} from "../src/router/cache-guard.ts";

const NOW = Date.parse("2026-06-01T12:00:00.000Z");
const TTL_SEC = 300;

const drafter: CacheGuardModel = {
	provider: "openai",
	id: "gpt-draft",
	cost: { input: 0.5, output: 1.5, cacheRead: 0.05, cacheWrite: 0.6 },
	promptCache: { short: TTL_SEC },
};

const workhorse: CacheGuardModel = {
	provider: "anthropic",
	id: "claude-sonnet",
	cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
	promptCache: { short: TTL_SEC },
};

const heavy: CacheGuardModel = {
	provider: "anthropic",
	id: "claude-opus",
	cost: { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
	promptCache: { short: TTL_SEC },
};

function assistantMsg(
	model: CacheGuardModel,
	usage: { input: number; output: number; cacheRead?: number; cacheWrite?: number },
	timestampMs: number,
): Message {
	return {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: "anthropic-messages",
		provider: model.provider,
		model: model.id,
		usage: {
			input: usage.input,
			output: usage.output,
			cacheRead: usage.cacheRead ?? 0,
			cacheWrite: usage.cacheWrite ?? 0,
			totalTokens: usage.input + usage.output + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0),
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: timestampMs,
	} as Message;
}

function branchAssistant(
	id: string,
	model: CacheGuardModel,
	usage: { input: number; output: number; cacheRead?: number; cacheWrite?: number },
	timestampMs: number,
): SessionEntry {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: new Date(timestampMs).toISOString(),
		message: assistantMsg(model, usage, timestampMs),
	} as SessionEntry;
}

describe("cost-replay (M3b cache-guard)", () => {
	it("sequence: cascade enabled + pass → no escalate (cheaper than always-heavy)", () => {
		const contextTokens = 8_000;
		const messages: Message[] = [
			{ role: "user", content: "fix the typo", timestamp: NOW - 60_000 } as Message,
			assistantMsg(workhorse, { input: 1000, output: 50, cacheRead: 7000, cacheWrite: 0 }, NOW - 30_000),
		];
		expect(estimateContextTokens(messages)).toBe(1000 + 7000);

		const enable = shouldEnableCascade({
			decisionAllowsCascade: true,
			contextTokens,
			maxContextTokens: 40_000,
			currentRoot: { provider: workhorse.provider, id: workhorse.id },
			drafter: { provider: drafter.provider, id: drafter.id },
			heavy,
			messages,
			nowMs: NOW,
			defaultTtlSeconds: TTL_SEC,
		});
		expect(enable.enable).toBe(true);

		// Pass path: cold draft on drafter + small judge sidecar omit; no heavy call.
		const draftCost = estimateColdPromptUsd(drafter, contextTokens, 400);
		const alwaysHeavy = estimateColdPromptUsd(heavy, contextTokens, 400);
		expect(draftCost).toBeLessThan(alwaysHeavy);
		expect(draftCost).toBe(
			estimateUsd({ input: contextTokens, output: 400 }, drafter.cost!),
		);
	});

	it("sequence: cascade enabled + reject → escalate (costs more than pass; still < naive always-heavy×2)", () => {
		const contextTokens = 10_000;
		const enable = shouldEnableCascade({
			decisionAllowsCascade: true,
			contextTokens,
			maxContextTokens: 40_000,
			currentRoot: { provider: workhorse.provider, id: workhorse.id },
			drafter: { provider: drafter.provider, id: drafter.id },
			heavy,
			nowMs: NOW,
			defaultTtlSeconds: TTL_SEC,
			// no prior heavy response → cold
		});
		expect(enable.enable).toBe(true);
		expect(enable.reason).toMatch(/heavy cache cold|ctx /);

		const passCost = estimateColdPromptUsd(drafter, contextTokens, 300);
		const escalateCost =
			estimateColdPromptUsd(drafter, contextTokens, 300) +
			estimateColdPromptUsd(heavy, contextTokens, 500);
		const alwaysHeavyTwice =
			estimateColdPromptUsd(heavy, contextTokens, 300) +
			estimateColdPromptUsd(heavy, contextTokens, 500);

		expect(escalateCost).toBeGreaterThan(passCost);
		expect(escalateCost).toBeLessThan(alwaysHeavyTwice);
		// Direction: escalation pays heavy cold prompt once after a cheap draft miss.
		expect(estimateColdPromptUsd(heavy, contextTokens, 500)).toBeGreaterThan(
			estimateColdPromptUsd(drafter, contextTokens, 300),
		);
	});

	it("sequence: do not enable cascade when ctx large, heavy hot, root ≠ drafter", () => {
		const contextTokens = 50_000;
		const heavyTs = NOW - 60_000; // within 300s TTL
		const branch: SessionEntry[] = [
			branchAssistant(
				"a1",
				heavy,
				{ input: 2000, output: 100, cacheRead: 48_000, cacheWrite: 0 },
				heavyTs,
			),
		];
		expect(
			isCacheHot(heavy, {
				branch,
				nowMs: NOW,
				defaultTtlSeconds: TTL_SEC,
			}),
		).toBe(true);

		const enable = shouldEnableCascade({
			decisionAllowsCascade: true,
			contextTokens,
			maxContextTokens: 40_000,
			currentRoot: { provider: workhorse.provider, id: workhorse.id },
			drafter: { provider: drafter.provider, id: drafter.id },
			heavy,
			branch,
			nowMs: NOW,
			defaultTtlSeconds: TTL_SEC,
		});
		expect(enable.enable).toBe(false);
		expect(enable.reason).toMatch(/cascade disabled/);

		// Cost direction: staying on warm workhorse beats cascading into a cold heavy rebill.
		const stayWarm = estimateWarmPromptUsd(workhorse, 48_000, 2_000, 400);
		const cascadeThenEscalate =
			estimateColdPromptUsd(drafter, contextTokens, 300) +
			estimateColdPromptUsd(heavy, contextTokens, 500);
		expect(stayWarm).toBeLessThan(cascadeThenEscalate);
	});

	it("enables cascade despite large ctx when heavy cache is cold", () => {
		const enable = shouldEnableCascade({
			decisionAllowsCascade: true,
			contextTokens: 80_000,
			maxContextTokens: 40_000,
			currentRoot: { provider: workhorse.provider, id: workhorse.id },
			drafter: { provider: drafter.provider, id: drafter.id },
			heavy,
			nowMs: NOW,
			defaultTtlSeconds: TTL_SEC,
		});
		expect(enable.enable).toBe(true);
		expect(enable.reason).toMatch(/heavy cache cold/);
	});

	it("enables cascade despite large ctx when current root is already drafter", () => {
		const branch: SessionEntry[] = [
			branchAssistant(
				"h1",
				heavy,
				{ input: 1000, output: 10, cacheRead: 40_000, cacheWrite: 0 },
				NOW - 10_000,
			),
		];
		const enable = shouldEnableCascade({
			decisionAllowsCascade: true,
			contextTokens: 80_000,
			maxContextTokens: 40_000,
			currentRoot: { provider: drafter.provider, id: drafter.id },
			drafter: { provider: drafter.provider, id: drafter.id },
			heavy,
			branch,
			nowMs: NOW,
			defaultTtlSeconds: TTL_SEC,
		});
		expect(enable.enable).toBe(true);
		expect(enable.reason).toMatch(/root=drafter/);
	});
});
