import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { ExtensionContext, ModelRouteRequest, SessionEntry } from "@earendil-works/pi-coding-agent";
import { loadFusionConfig } from "../src/config/load.ts";
import type { FusionConfig } from "../src/config/schema.ts";
import { deepMerge } from "../src/config/load.ts";
import type { AvailabilityLookup } from "../src/router/availability.ts";
import { computeVirtualLimits, createRoute, resolveTurnKey } from "../src/router/route.ts";
import type { FusionState } from "../src/router/state.ts";

const packageRoot = join(fileURLToPath(new URL("..", import.meta.url)));

function chatModel(provider: string, id: string, limits?: { contextWindow?: number; maxTokens?: number }) {
	return {
		id,
		name: id,
		api: "openai-completions" as const,
		provider,
		baseUrl: "http://example.test",
		input: ["text" as const],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		reasoning: false,
		contextWindow: limits?.contextWindow ?? 200_000,
		maxTokens: limits?.maxTokens ?? 32_000,
	};
}

function lookup(models: ReturnType<typeof chatModel>[]): AvailabilityLookup {
	return {
		getAvailableChat: () => models,
		getAvailableClassifiers: () => [],
		findChat: (provider, id) => models.find((model) => model.provider === provider && model.id === id),
		findClassifier: () => undefined,
	};
}

function fakeCtx(): ExtensionContext {
	return {
		sessionManager: { getBranch: () => [] },
	} as unknown as ExtensionContext;
}

function baseRequest(
	overrides: Partial<ModelRouteRequest<FusionState>> & Pick<ModelRouteRequest<FusionState>, "reason">,
): ModelRouteRequest<FusionState> {
	const model = chatModel("fusion", "standard");
	return {
		model: model as never,
		thinkingLevel: "medium",
		messages: [{ role: "user", content: "hello", timestamp: Date.now() } as never],
		...overrides,
	};
}

describe("route sticky single (M1b)", () => {
	const workhorse = chatModel("kiro", "claude-sonnet-4-5", { contextWindow: 200_000, maxTokens: 64_000 });
	const heavy = chatModel("kiro", "claude-opus-4-5", { contextWindow: 200_000, maxTokens: 64_000 });
	const drafter = chatModel("kiro", "claude-haiku-4-5", { contextWindow: 100_000, maxTokens: 16_000 });
	const models = [workhorse, heavy, drafter];

	function configForTest(): FusionConfig {
		const { config } = loadFusionConfig({ packageRoot, agentDir: mkdtempSync(join(tmpdir(), "fusion-test-agent-")), isProjectTrusted: false });
		return deepMerge(config, {
			tiers: {
				standard: {
					patterns: ["single", "cascade"],
					maxEscalation: "root_workhorse",
					roles: {
						drafter: [{ provider: "kiro", id: "claude-haiku-4-5", thinkingLevel: "low" }],
						root_workhorse: [{ provider: "kiro", id: "claude-sonnet-4-5" }],
						root_heavy: [{ provider: "kiro", id: "claude-opus-4-5" }],
					},
				},
			},
		});
	}

	it("user → root_workhorse with single/root state; unchanged re-route returns undefined state", async () => {
		const config = configForTest();
		const route = createRoute("standard", {
			getConfig: () => config,
			getLookup: () => lookup(models),
			getBranch: () => [],
		});
		const first = await route(baseRequest({ reason: "user" }), fakeCtx());
		expect(first.model.provider).toBe("kiro");
		expect(first.model.id).toBe("claude-sonnet-4-5");
		expect(first.state).toMatchObject({
			pattern: "single",
			phase: "root",
			root: { provider: "kiro", id: "claude-sonnet-4-5" },
		});
		expect(first.state?.lastDecision).toMatch(/chat/);
		expect(first.state?.lastDecision).toMatch(/single/);
		expect(first.state?.turnKey).toBeTruthy();

		const second = await route(
			baseRequest({ reason: "user", state: first.state }),
			fakeCtx(),
		);
		expect(second.model.id).toBe("claude-sonnet-4-5");
		expect(second.state).toBeUndefined();
	});

	it("continuation prefers previous; retry prefers failed; neither writes state", async () => {
		const config = configForTest();
		const route = createRoute("standard", {
			getConfig: () => config,
			getLookup: () => lookup(models),
		});
		const sticky = await route(
			baseRequest({
				reason: "continuation",
				previous: { model: heavy as never, thinkingLevel: "high" },
				state: {
					pattern: "single",
					phase: "root",
					root: { provider: "kiro", id: "claude-sonnet-4-5" },
					turnKey: "t1",
				},
			}),
			fakeCtx(),
		);
		expect(sticky.model.id).toBe("claude-opus-4-5");
		expect(sticky.thinkingLevel).toBe("high");
		expect(sticky.state).toBeUndefined();

		const retry = await route(
			baseRequest({
				reason: "retry",
				failed: {
					model: drafter as never,
					thinkingLevel: "low",
					message: { role: "assistant", stopReason: "error" } as never,
				},
			}),
			fakeCtx(),
		);
		expect(retry.model.id).toBe("claude-haiku-4-5");
		expect(retry.thinkingLevel).toBe("low");
		// F5: first retry stays on same model but records the attempt in route()-written state.
		expect(retry.state).toMatchObject({ retryAttempts: 1, retryKey: "kiro/claude-haiku-4-5" });
	});

	it("direct routes to cascade.compactionRole and ignores state", async () => {
		const config = configForTest();
		const route = createRoute("standard", {
			getConfig: () => config,
			getLookup: () => lookup(models),
		});
		const result = await route(
			baseRequest({
				reason: "direct",
				state: { pattern: "cascade", phase: "draft" },
			}),
			fakeCtx(),
		);
		expect(result.model.id).toBe("claude-sonnet-4-5");
		expect(result.thinkingLevel).toBe("medium");
		expect(result.state).toBeUndefined();
	});

	it("computeVirtualLimits takes min of first available root candidates", async () => {
		const config = configForTest();
		const limits = await computeVirtualLimits(config, "standard", lookup(models));
		expect(limits.contextWindow).toBe(200_000);
		expect(limits.maxTokens).toBe(64_000);
	});

	it("resolveTurnKey prefers branch entry id over text hash", () => {
		const messages = [{ role: "user", content: "do the thing", timestamp: 1 }] as never;
		const branch: SessionEntry[] = [
			{
				type: "message",
				id: "entry-user-1",
				parentId: null,
				timestamp: "2026-01-01T00:00:00.000Z",
				message: { role: "user", content: "do the thing", timestamp: 1 } as never,
			},
		];
		expect(resolveTurnKey(messages, branch)).toBe("entry-user-1");
		expect(resolveTurnKey(messages, undefined).startsWith("t")).toBe(true);
	});
});
