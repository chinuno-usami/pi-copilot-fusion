import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import type { Message, Usage } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { loadFusionConfig } from "../src/config/load.ts";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AvailabilityLookup } from "../src/router/availability.ts";
import {
	classifyIntent,
	detectConsecutiveFailures,
	heuristicIntent,
	previousTurnToolNames,
	FUSION_CLASSIFIER_USAGE_KIND,
} from "../src/router/classifier.ts";

const packageRoot = join(fileURLToPath(new URL("..", import.meta.url)));

function user(text: string): Message {
	return { role: "user", content: text, timestamp: Date.now() } as Message;
}

function toolResult(toolName: string, isError = false): Message {
	return {
		role: "toolResult",
		toolCallId: "t1",
		toolName,
		content: [{ type: "text", text: isError ? "fail" : "ok" }],
		isError,
		timestamp: Date.now(),
	} as Message;
}

function assistant(): Message {
	return {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: "openai-completions",
		provider: "test",
		model: "m",
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop",
		timestamp: Date.now(),
	} as Message;
}

describe("classifier heuristics (M2)", () => {
	it("maps keywords to intents and detects verifiable signals", () => {
		expect(heuristicIntent("what is fusion?").intent).toBe("chat");
		expect(heuristicIntent("please fix the login bug").intent).toBe("debug");
		expect(heuristicIntent("design the system architecture").intent).toBe("architecture");
		expect(heuristicIntent("refactor across files").intent).toBe("multi_file");
		expect(heuristicIntent("implement the feature").intent).toBe("edit");
		expect(heuristicIntent("run the tests", []).verifiable).toBe(true);
		expect(heuristicIntent("continue", ["edit"]).intent).toBe("edit");
	});

	it("previousTurnToolNames only includes the prior turn", () => {
		const messages = [
			user("first"),
			assistant(),
			toolResult("edit"),
			user("second"),
			assistant(),
			toolResult("bash"),
			user("third"),
		];
		expect(previousTurnToolNames(messages)).toEqual(["bash"]);
	});

	it("detects consecutive failures across two prior turns", () => {
		const ok = [
			user("a"),
			assistant(),
			toolResult("bash", false),
			user("b"),
			assistant(),
			toolResult("bash", true),
			user("c"),
		];
		expect(detectConsecutiveFailures(ok)).toBe(false);

		const fail = [
			user("a"),
			assistant(),
			toolResult("bash", true),
			user("b"),
			assistant(),
			toolResult("bash", true),
			user("c"),
		];
		expect(detectConsecutiveFailures(fail)).toBe(true);
	});
});

describe("classifyIntent (M2)", () => {
	const { config } = loadFusionConfig({ packageRoot, agentDir: mkdtempSync(join(tmpdir(), "fusion-test-agent-")), isProjectTrusted: false });

	const emptyLookup: AvailabilityLookup = {
		getAvailableChat: () => [],
		getAvailableClassifiers: () => [],
		findChat: () => undefined,
		findClassifier: () => undefined,
	};

	it("falls back to heuristics when no classifier is available", async () => {
		const result = await classifyIntent({
			config,
			tier: "standard",
			messages: [user("explain this code")],
			lookup: emptyLookup,
		});
		expect(result.source).toBe("heuristic");
		expect(result.intent).toBe("chat");
	});

	it("uses classifier answers and records appendUsage", async () => {
		const usage: Usage = { input: 3, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 4, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
		const appendUsage = vi.fn();
		const classifierModel = {
			type: "classifier" as const,
			id: "jev-1.13",
			name: "jev",
			api: "typesafe-system-one" as const,
			provider: "model-router",
			baseUrl: "http://example.test",
			input: ["text" as const],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			reasoning: false,
			contextWindow: 8_000,
			maxTokens: 256,
		};
		const lookup: AvailabilityLookup = {
			getAvailableChat: () => [],
			getAvailableClassifiers: () => [classifierModel as never],
			findClassifier: (provider, id) =>
				provider === "model-router" && id === "jev-1.13" ? (classifierModel as never) : undefined,
		};
		const result = await classifyIntent({
			config,
			tier: "standard",
			messages: [user("refactor the module across files")],
			lookup,
			appendUsage,
			modelRegistry: {
				classify: async () =>
					({
						api: "typesafe-system-one",
						provider: "model-router",
						model: "jev-1.13",
						answers: {
							intent: {
								type: "choice",
								choice: "multi_file",
								probabilities: { multi_file: 0.9 },
								confidence: 0.9,
							},
							verifiable: { type: "bool", probability: 0.2 },
						},
						usage,
						stopReason: "stop",
						timestamp: Date.now(),
					}) as never,
			},
		});
		expect(result.source).toBe("classifier");
		expect(result.intent).toBe("multi_file");
		expect(result.verifiable).toBe(false);
		expect(appendUsage).toHaveBeenCalledWith({
			kind: FUSION_CLASSIFIER_USAGE_KIND,
			provider: "model-router",
			model: "jev-1.13",
			usage,
		});
	});

	it("falls back when classifier stopReason is not stop", async () => {
		const classifierModel = {
			type: "classifier" as const,
			id: "jev-1.13",
			name: "jev",
			api: "typesafe-system-one" as const,
			provider: "model-router",
			baseUrl: "http://example.test",
			input: ["text" as const],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			reasoning: false,
			contextWindow: 8_000,
			maxTokens: 256,
		};
		const lookup: AvailabilityLookup = {
			getAvailableChat: () => [],
			getAvailableClassifiers: () => [classifierModel as never],
			findClassifier: () => classifierModel as never,
		};
		const result = await classifyIntent({
			config,
			tier: "high",
			messages: [user("fix the flaky test")],
			lookup,
			modelRegistry: {
				classify: async () =>
					({
						api: "typesafe-system-one",
						provider: "model-router",
						model: "jev-1.13",
						answers: {},
						stopReason: "error",
						errorMessage: "timeout",
						timestamp: Date.now(),
					}) as never,
			},
		});
		expect(result.source).toBe("heuristic");
		expect(result.intent).toBe("debug");
		expect(result.detail).toContain("heuristic");
	});
});

describe("detectConsecutiveFailures with repeated user text", () => {
	it("attributes escalate to the right turn by entry id, not by text", () => {
		const messages = [user("继续"), assistant(), user("继续"), assistant(), user("go")];
		const entry = (id: string, text: string): SessionEntry =>
			({
				type: "message",
				id,
				parentId: null,
				timestamp: new Date().toISOString(),
				message: user(text),
			}) as unknown as SessionEntry;
		const escalate = (id: string, turnKey: string): SessionEntry =>
			({
				type: "custom",
				id,
				parentId: null,
				timestamp: new Date().toISOString(),
				customType: "fusion-escalate",
				data: { turnKey, reason: "x" },
			}) as unknown as SessionEntry;
		// Only the SECOND "继续" turn escalated; the first did not.
		const branch = [
			entry("u1", "继续"),
			entry("u2", "继续"),
			escalate("e1", "u2"),
			entry("u3", "go"),
		];
		expect(detectConsecutiveFailures(messages, branch)).toBe(false);
		// Both prior turns escalated → true.
		expect(
			detectConsecutiveFailures(messages, [...branch, escalate("e2", "u1")]),
		).toBe(true);
	});
});
