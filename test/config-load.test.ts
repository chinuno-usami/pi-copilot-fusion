import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	deepMerge,
	getRoleCandidates,
	listConfiguredCandidates,
	loadFusionConfig,
} from "../src/config/load.ts";
import type { FusionConfig, ModelCandidate } from "../src/config/schema.ts";
import {
	inferFamily,
	resolveRole,
	resolveRootModel,
	resolveTierCapabilities,
	type AvailabilityLookup,
} from "../src/router/availability.ts";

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
		contextWindow: 32_000,
	};
}

describe("config load + merge", () => {
	it("loads built-in default-policies with §5.3 defaults and example models", () => {
		const { config, layers } = loadFusionConfig({ packageRoot, agentDir: mkdtempSync(join(tmpdir(), "fusion-test-agent-")), isProjectTrusted: false });
		expect(layers).toEqual(["builtin"]);
		expect(config.version).toBe(1);
		expect(config.classifier.timeoutMs).toBe(4000);
		expect(config.cascade.maxContextTokens).toBe(40_000);
		expect(config.judge.passProbability).toBe(0.6);
		expect(config.judge.tools).toEqual(["edit", "write"]);
		expect(config.judge.maxFieldBytes).toBe(8192);
		expect(config.judge.maxTotalBytes).toBe(24_576);
		expect(config.judge.timeoutMs).toBe(8000);
		expect(config.critique.maxCritics).toBe(2);
		expect(config.critique.timeoutMs).toBe(20_000);
		expect(config.cache.defaultTtlSeconds).toBe(300);
		expect(config.tiers.standard.patterns).toEqual(["single", "cascade"]);
		expect(config.tiers.high.patterns).toContain("critique");
		expect(config.tiers.max.autoCritique?.enabled).toBe(true);
		expect(getRoleCandidates(config, "standard", "classifier")[0]).toMatchObject({
			provider: "model-router",
			id: "jev-1.13",
		});
		expect(getRoleCandidates(config, "standard", "drafter")[0].id).toBe("claude-haiku-4-5");
		expect(getRoleCandidates(config, "max", "root_heavy")[0].id).toBe("claude-fable-5");
		expect(config.decisionTable.length).toBeGreaterThan(0);
		expect(listConfiguredCandidates(config).length).toBeGreaterThan(5);
	});

	it("deep-merges objects and replaces role lists wholesale", () => {
		const base = {
			a: 1,
			roles: {
				drafter: [{ provider: "a", id: "1" }],
				judge: [{ provider: "a", id: "j" }],
			},
			judge: { timeoutMs: 8000, tools: ["edit"] },
		};
		const overlay = {
			roles: {
				drafter: [{ provider: "b", id: "2" }],
			},
			judge: { timeoutMs: 1000 },
		};
		const merged = deepMerge(base, overlay);
		expect(merged.roles.drafter).toEqual([{ provider: "b", id: "2" }]);
		expect(merged.roles.judge).toEqual([{ provider: "a", id: "j" }]);
		expect(merged.judge).toEqual({ timeoutMs: 1000, tools: ["edit"] });
	});

	it("applies trusted project overlay over user and ignores invalid layers", () => {
		const agentDir = mkdtempSync(join(tmpdir(), "fusion-agent-"));
		const projectRoot = mkdtempSync(join(tmpdir(), "fusion-proj-"));
		const projectPi = join(projectRoot, ".pi");
		mkdirSync(projectPi);

		writeFileSync(
			join(agentDir, "fusion.json"),
			JSON.stringify({
				version: 1,
				cascade: { maxContextTokens: 12_345 },
				tiers: {
					standard: {
						patterns: ["single", "cascade"],
						maxEscalation: "root_workhorse",
						roles: {
							drafter: [{ provider: "user-provider", id: "user-drafter", thinkingLevel: "low" }],
						},
					},
				},
			}),
		);

		writeFileSync(
			join(projectPi, "fusion.json"),
			JSON.stringify({
				version: 1,
				critique: { maxCritics: 3 },
				tiers: {
					standard: {
						patterns: ["single", "cascade"],
						maxEscalation: "root_workhorse",
						roles: {
							drafter: [{ provider: "project-provider", id: "project-drafter" }],
						},
					},
				},
			}),
		);

		const loaded = loadFusionConfig({
			packageRoot,
			agentDir,
			cwd: projectRoot,
			isProjectTrusted: true,
		});
		expect(loaded.layers).toEqual(["builtin", "user", "project"]);
		expect(loaded.config.cascade.maxContextTokens).toBe(12_345);
		expect(loaded.config.critique.maxCritics).toBe(3);
		expect(getRoleCandidates(loaded.config, "standard", "drafter")).toEqual([
			{ provider: "project-provider", id: "project-drafter" },
		]);

		writeFileSync(join(agentDir, "fusion.json"), "{ not-json");
		const notices: string[] = [];
		const recovered = loadFusionConfig({
			packageRoot,
			agentDir,
			cwd: projectRoot,
			isProjectTrusted: false,
			notify: (message) => notices.push(message),
		});
		expect(recovered.layers).toEqual(["builtin"]);
		expect(notices.some((message) => message.includes("failed to read user fusion.json"))).toBe(true);
	});
});

describe("availability + role degradation", () => {
	function lookup(available: {
		chat?: ReturnType<typeof chatModel>[];
		classifiers?: ReturnType<typeof classifierModel>[];
	}): AvailabilityLookup {
		const chat = available.chat ?? [];
		const classifiers = available.classifiers ?? [];
		return {
			getAvailableChat: () => chat,
			getAvailableClassifiers: () => classifiers,
			findChat: (provider, id) => chat.find((model) => model.provider === provider && model.id === id),
			findClassifier: (provider, id) =>
				classifiers.find((model) => model.provider === provider && model.id === id),
		};
	}

	it("filters wrong-type candidates and picks first available", async () => {
		const { config } = loadFusionConfig({ packageRoot, agentDir: mkdtempSync(join(tmpdir(), "fusion-test-agent-")), isProjectTrusted: false });
		const patched: FusionConfig = deepMerge(config, {
			tiers: {
				standard: {
					patterns: ["single", "cascade"],
					maxEscalation: "root_workhorse",
					roles: {
						drafter: [
							{ provider: "model-router", id: "jev-1.13" },
							{ provider: "kiro", id: "claude-haiku-4-5", thinkingLevel: "low" },
						],
					},
				},
			},
			defaults: {
				roles: {
					classifier: [
						{ provider: "kiro", id: "claude-haiku-4-5" },
						{ provider: "model-router", id: "jev-1.13" },
					],
				},
			},
		});

		const models = lookup({
			chat: [chatModel("kiro", "claude-haiku-4-5")],
			classifiers: [classifierModel("model-router", "jev-1.13")],
		});

		const drafter = await resolveRole(patched, "standard", "drafter", {
			...models,
			findClassifier: (provider, id) =>
				provider === "model-router" && id === "jev-1.13"
					? classifierModel("model-router", "jev-1.13")
					: undefined,
			findChat: (provider, id) => {
				if (provider === "kiro" && id === "claude-haiku-4-5") return chatModel("kiro", "claude-haiku-4-5");
				return undefined;
			},
		});
		expect(drafter.ok).toBe(true);
		if (drafter.ok) {
			expect(drafter.resolved.candidate.id).toBe("claude-haiku-4-5");
			expect(drafter.skipped.some((item) => item.candidate.id === "jev-1.13")).toBe(true);
		}

		const classifier = await resolveRole(patched, "standard", "classifier", {
			getAvailableChat: () => [chatModel("kiro", "claude-haiku-4-5")],
			getAvailableClassifiers: () => [classifierModel("model-router", "jev-1.13")],
			findChat: (provider, id) =>
				provider === "kiro" && id === "claude-haiku-4-5" ? chatModel("kiro", "claude-haiku-4-5") : undefined,
			findClassifier: (provider, id) =>
				provider === "model-router" && id === "jev-1.13"
					? classifierModel("model-router", "jev-1.13")
					: undefined,
		});
		expect(classifier.ok).toBe(true);
		if (classifier.ok) expect(classifier.resolved.candidate.id).toBe("jev-1.13");
	});

	it("disables cascade/critique per degradation rules and falls root_workhorse → root_heavy", async () => {
		const { config } = loadFusionConfig({ packageRoot, agentDir: mkdtempSync(join(tmpdir(), "fusion-test-agent-")), isProjectTrusted: false });
		const noDrafter: FusionConfig = deepMerge(config, {
			tiers: {
				standard: {
					patterns: ["single", "cascade", "critique"],
					maxEscalation: "root_workhorse",
					roles: {
						drafter: [],
						critics: [],
						root_workhorse: [],
						root_heavy: [{ provider: "kiro", id: "claude-opus-5-5" }],
						judge: [],
					},
				},
			},
			defaults: {
				roles: {
					classifier: [],
					judge: [],
				},
			},
		});

		const caps = await resolveTierCapabilities(
			noDrafter,
			"standard",
			lookup({
				chat: [chatModel("kiro", "claude-opus-5-5")],
				classifiers: [],
			}),
		);
		expect(caps.cascadeEnabled).toBe(false);
		expect(caps.critiqueEnabled).toBe(false);
		expect(caps.classifierHeuristic).toBe(true);

		const root = await resolveRootModel(
			noDrafter,
			"standard",
			lookup({ chat: [chatModel("kiro", "claude-opus-5-5")] }),
		);
		expect(root.candidate.id).toBe("claude-opus-5-5");
	});

	it("infers critic families from id prefixes", () => {
		const candidate: ModelCandidate = { provider: "github-copilot", id: "kimi-k3", family: "moonshot" };
		expect(inferFamily(candidate)).toBe("moonshot");
		expect(inferFamily({ provider: "x", id: "claude-opus-5-5" })).toBe("anthropic");
		expect(inferFamily({ provider: "x", id: "gpt-5.6-sol" })).toBe("openai");
		expect(inferFamily({ provider: "custom", id: "weird-model" })).toBe("custom");
	});
});

describe("deepMerge prototype safety", () => {
	it("ignores __proto__/constructor/prototype keys from JSON overlays", () => {
		const overlay = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"x":1},"a":2}');
		const merged = deepMerge({ a: 1 } as Record<string, unknown>, overlay);
		expect(merged.a).toBe(2);
		expect(Object.getPrototypeOf(merged)).toBe(Object.prototype);
		expect((merged as { polluted?: unknown }).polluted).toBeUndefined();
		expect(Object.prototype.hasOwnProperty.call(merged, "constructor")).toBe(false);
		expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
	});
});
