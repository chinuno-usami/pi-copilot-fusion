import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { ExtensionContext, ModelRouteRequest } from "@earendil-works/pi-coding-agent";
import { deepMerge, loadFusionConfig } from "../src/config/load.ts";
import type { FusionConfig } from "../src/config/schema.ts";
import type { AvailabilityLookup } from "../src/router/availability.ts";
import { createRoute } from "../src/router/route.ts";
import type { FusionState } from "../src/router/state.ts";

const packageRoot = join(fileURLToPath(new URL("..", import.meta.url)));

function chatModel(provider: string, id: string) {
	return {
		id,
		name: id,
		api: "openai-completions" as const,
		provider,
		baseUrl: "http://example.test",
		input: ["text" as const],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		reasoning: false,
		contextWindow: 200_000,
		maxTokens: 32_000,
	};
}

function classifierModel(provider: string, id: string) {
	return {
		type: "classifier" as const,
		id,
		name: id,
		api: "typesafe-system-one" as const,
		provider,
		baseUrl: "http://example.test",
		input: ["text" as const],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		reasoning: false,
		contextWindow: 8_000,
		maxTokens: 256,
	};
}

describe("route pattern selection (M2)", () => {
	const workhorse = chatModel("kiro", "claude-sonnet-4-5");
	const heavy = chatModel("kiro", "claude-opus-4-5");
	const drafter = chatModel("kiro", "claude-haiku-4-5");
	const judge = chatModel("kiro", "gpt-5.6-luna");
	const clf = classifierModel("model-router", "jev-1.13");

	function lookup(): AvailabilityLookup {
		const chats = [workhorse, heavy, drafter, judge];
		return {
			getAvailableChat: () => chats as never,
			getAvailableClassifiers: () => [clf as never],
			findChat: (provider, id) => chats.find((m) => m.provider === provider && m.id === id) as never,
			findClassifier: (provider, id) =>
				provider === clf.provider && id === clf.id ? (clf as never) : undefined,
		};
	}

	function configForTest(): FusionConfig {
		const { config } = loadFusionConfig({ packageRoot, agentDir: mkdtempSync(join(tmpdir(), "fusion-test-agent-")), isProjectTrusted: false });
		return deepMerge(config, {
			tiers: {
				standard: {
					patterns: ["single", "cascade"],
					maxEscalation: "root_workhorse",
					roles: {
						classifier: [{ provider: "model-router", id: "jev-1.13" }],
						drafter: [{ provider: "kiro", id: "claude-haiku-4-5", thinkingLevel: "low" }],
						root_workhorse: [{ provider: "kiro", id: "claude-sonnet-4-5" }],
						root_heavy: [{ provider: "kiro", id: "claude-opus-4-5" }],
						judge: [{ provider: "kiro", id: "gpt-5.6-luna" }],
					},
				},
				high: {
					patterns: ["single", "cascade", "critique"],
					maxEscalation: "root_heavy",
					roles: {
						classifier: [{ provider: "model-router", id: "jev-1.13" }],
						drafter: [{ provider: "kiro", id: "claude-haiku-4-5", thinkingLevel: "low" }],
						root_workhorse: [{ provider: "kiro", id: "claude-sonnet-4-5" }],
						root_heavy: [{ provider: "kiro", id: "claude-opus-4-5" }],
						judge: [{ provider: "kiro", id: "gpt-5.6-luna" }],
						critics: [{ provider: "kiro", id: "gpt-5.6-luna" }],
					},
				},
			},
		});
	}

	function baseRequest(
		overrides: Partial<ModelRouteRequest<FusionState>> & {
			reason: ModelRouteRequest<FusionState>["reason"];
			content?: string;
		},
	): ModelRouteRequest<FusionState> {
		const { content, ...rest } = overrides;
		return {
			model: chatModel("fusion", "standard") as never,
			thinkingLevel: "medium",
			messages: [{ role: "user", content: content ?? "hello", timestamp: Date.now() } as never],
			...rest,
		};
	}

	function fakeCtx(): ExtensionContext {
		return {
			sessionManager: { getBranch: () => [] },
			modelRegistry: {
				classify: async () => {
					throw new Error("classify should be stubbed per test");
				},
			},
		} as unknown as ExtensionContext;
	}

	it("chat stays single/root on workhorse", async () => {
		const config = configForTest();
		const route = createRoute("standard", {
			getConfig: () => config,
			getLookup: () => lookup(),
			getBranch: () => [],
		});
		const ctx = fakeCtx();
		(ctx.modelRegistry as { classify: unknown }).classify = async () => ({
			api: "typesafe-system-one",
			provider: "model-router",
			model: "jev-1.13",
			answers: {
				intent: {
					type: "choice",
					choice: "chat",
					probabilities: { chat: 0.95 },
					confidence: 0.95,
				},
				verifiable: { type: "bool", probability: 0.1 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		});
		const result = await route(baseRequest({ reason: "user", content: "what is this?" }), ctx);
		expect(result.model.id).toBe("claude-sonnet-4-5");
		expect(result.state).toMatchObject({ pattern: "single", phase: "root" });
	});

	it("edit → cascade/draft on drafter when cascade capable", async () => {
		const config = configForTest();
		const route = createRoute("standard", {
			getConfig: () => config,
			getLookup: () => lookup(),
			getBranch: () => [],
		});
		const ctx = fakeCtx();
		(ctx.modelRegistry as { classify: unknown }).classify = async () => ({
			api: "typesafe-system-one",
			provider: "model-router",
			model: "jev-1.13",
			answers: {
				intent: {
					type: "choice",
					choice: "edit",
					probabilities: { edit: 0.8 },
					confidence: 0.8,
				},
				verifiable: { type: "bool", probability: 0.9 },
			},
			usage: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 3, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "stop",
			timestamp: Date.now(),
		});
		const usages: unknown[] = [];
		const result = await route(baseRequest({ reason: "user", content: "update the file" }), {
			...ctx,
		});
		// Without appendUsage on createRoute, usage is skipped — still routes.
		expect(result.model.id).toBe("claude-haiku-4-5");
		expect(result.state).toMatchObject({
			pattern: "cascade",
			phase: "draft",
			root: { provider: "kiro", id: "claude-haiku-4-5" },
		});
		void usages;
	});

	it("architecture on high → critique pattern on root (executor is M4)", async () => {
		const config = configForTest();
		const route = createRoute("high", {
			getConfig: () => config,
			getLookup: () => lookup(),
			getBranch: () => [],
		});
		const ctx = fakeCtx();
		(ctx.modelRegistry as { classify: unknown }).classify = async () => ({
			api: "typesafe-system-one",
			provider: "model-router",
			model: "jev-1.13",
			answers: {
				intent: {
					type: "choice",
					choice: "architecture",
					probabilities: { architecture: 0.7 },
					confidence: 0.7,
				},
				verifiable: { type: "bool", probability: 0.1 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		});
		const result = await route(
			baseRequest({ reason: "user", content: "design the architecture" }),
			ctx,
		);
		expect(result.model.id).toBe("claude-sonnet-4-5");
		expect(result.state).toMatchObject({ pattern: "critique", phase: "root" });
	});
});
