import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
	VIRTUAL_MODEL_STATE_ENTRY,
	type AgentBeforeSettleEvent,
	type ExtensionContext,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { deepMerge, loadFusionConfig } from "../src/config/load.ts";
import type { FusionConfig } from "../src/config/schema.ts";
import type { AvailabilityLookup } from "../src/router/availability.ts";
import {
	FUSION_CRITIQUE_CUSTOM_TYPE,
	FUSION_CRITIQUE_PREFIX,
	resolveTurnKey,
	turnAlreadyHasCritique,
	turnHasCritiqueMarker,
} from "../src/router/markers.ts";
import { createRoute } from "../src/router/route.ts";
import { FUSION_PROVIDER, type FusionState } from "../src/router/state.ts";
import { createSingleHandlers, degradeToSingleNote } from "../src/workflows/single.ts";
import {
	aggregateCritiqueFeedback,
	buildPseudoDiff,
	collectSuccessfulFileChanges,
	createCritiqueHandlers,
	formatCritiqueBody,
	selectCritics,
	type FileChange,
} from "../src/workflows/critique.ts";

const packageRoot = join(fileURLToPath(new URL("..", import.meta.url)));

function chatModel(provider: string, id: string, family?: string) {
	return {
		id,
		name: id,
		api: "openai-completions" as const,
		provider,
		baseUrl: "http://example.test",
		input: ["text" as const],
		cost: { input: 1, output: 1, cacheRead: 0.1, cacheWrite: 1 },
		reasoning: false,
		contextWindow: 200_000,
		maxTokens: 32_000,
		...(family ? { family } : {}),
	};
}

function baseLookup(extra: ReturnType<typeof chatModel>[] = []): AvailabilityLookup {
	const workhorse = chatModel("kiro", "claude-sonnet-4-5");
	const heavy = chatModel("kiro", "claude-opus-4-5");
	const gemini = chatModel("github-copilot", "gemini-4-neon");
	const gpt = chatModel("github-copilot", "gpt-6.1-sol");
	const chats = [workhorse, heavy, gemini, gpt, ...extra];
	return {
		getAvailableChat: () => chats as never,
		getAvailableClassifiers: () => [],
		findChat: (provider, id) => chats.find((m) => m.provider === provider && m.id === id) as never,
	};
}

function configForTest(): FusionConfig {
	const { config } = loadFusionConfig({ packageRoot, agentDir: mkdtempSync(join(tmpdir(), "fusion-test-agent-")), isProjectTrusted: false });
	return deepMerge(config, {
		tiers: {
			high: {
				roles: {
					critics: [
						{ provider: "github-copilot", id: "gemini-4-neon" },
						{ provider: "github-copilot", id: "gpt-6.1-sol" },
						{ provider: "kiro", id: "claude-sonnet-4-5" },
					],
					root_workhorse: [{ provider: "kiro", id: "claude-sonnet-4-5" }],
					root_heavy: [{ provider: "kiro", id: "claude-opus-4-5" }],
					classifier: [],
					drafter: [{ provider: "kiro", id: "claude-sonnet-4-5" }],
					judge: [],
				},
			},
		},
	});
}

function userMessage(text: string) {
	return { role: "user" as const, content: text, timestamp: Date.now() };
}

function messageEntry(id: string, parentId: string | null, message: SessionEntry extends { message: infer M } ? M : never): SessionEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: new Date().toISOString(),
		message,
	} as SessionEntry;
}

function customMessageEntry(
	id: string,
	parentId: string | null,
	customType: string,
	content: string,
): SessionEntry {
	return {
		type: "custom_message",
		id,
		parentId,
		timestamp: new Date().toISOString(),
		customType,
		content,
		display: false,
	} as SessionEntry;
}

function stateEntry(id: string, parentId: string | null, state: FusionState): SessionEntry {
	return {
		type: "custom",
		id,
		parentId,
		timestamp: new Date().toISOString(),
		customType: VIRTUAL_MODEL_STATE_ENTRY,
		data: { provider: FUSION_PROVIDER, id: "high", state },
	} as SessionEntry;
}

describe("single workflow module", () => {
	it("exports intentional no-hook single handlers", () => {
		const handlers = createSingleHandlers();
		expect(handlers.pattern).toBe("single");
		expect(handlers.hooks).toEqual([]);
		expect(degradeToSingleNote("critique", "x")).toContain("→ single");
	});
});

describe("pseudo-diff + critic selection", () => {
	it("builds edit/write pseudo-diff without git", () => {
		const changes: FileChange[] = [
			{
				toolName: "edit",
				toolCallId: "1",
				path: "a.ts",
				input: { path: "a.ts", edits: [{ oldText: "foo", newText: "bar" }] },
			},
			{
				toolName: "write",
				toolCallId: "2",
				path: "b.ts",
				input: { path: "b.ts", content: "export const x = 1;\n" },
			},
		];
		const diff = buildPseudoDiff(changes, 32_768);
		expect(diff).toContain("--- a.ts");
		expect(diff).toContain("-foo");
		expect(diff).toContain("+bar");
		expect(diff).toContain("--- b.ts");
		expect(diff).toContain("(new file)");
		expect(diff).toContain("export const x = 1;");
	});

	it("prefers critics from a different family than root", () => {
		const lookup = baseLookup();
		const available = new Map(
			lookup.getAvailableChat().map((m) => [`${m.provider}/${m.id}`, m] as const),
		);
		const selected = selectCritics({
			candidates: [
				{ provider: "kiro", id: "claude-sonnet-4-5" },
				{ provider: "github-copilot", id: "gemini-4-neon" },
				{ provider: "github-copilot", id: "gpt-6.1-sol" },
			],
			available: available as never,
			root: { provider: "kiro", id: "claude-sonnet-4-5" },
			maxCritics: 2,
		});
		expect(selected.map((s) => s.candidate.id)).toEqual(["gemini-4-neon", "gpt-6.1-sol"]);
		expect(selected.every((s) => s.family !== "anthropic" && s.family !== "kiro")).toBe(true);
	});

	it("falls back to same-family different model when no diverse critic exists", () => {
		const onlyClaude = [
			chatModel("kiro", "claude-sonnet-4-5"),
			chatModel("kiro", "claude-opus-4-5"),
		];
		const lookup = baseLookup(onlyClaude);
		const available = new Map(
			onlyClaude.map((m) => [`${m.provider}/${m.id}`, m] as const),
		);
		const selected = selectCritics({
			candidates: [
				{ provider: "kiro", id: "claude-sonnet-4-5" },
				{ provider: "kiro", id: "claude-opus-4-5" },
			],
			available: available as never,
			root: { provider: "kiro", id: "claude-sonnet-4-5" },
			maxCritics: 2,
		});
		expect(selected).toHaveLength(1);
		expect(selected[0]?.candidate.id).toBe("claude-opus-4-5");
	});

	it("aggregates and dedupes critic feedback; NO_ISSUES yields empty", () => {
		expect(aggregateCritiqueFeedback(["NO_ISSUES", "NO_ISSUES"], 2000)).toBe("");
		const feedback = aggregateCritiqueFeedback(
			["- race on shared cache\n- missing null check", "- Race on shared cache\n- TOCTOU on file write"],
			2000,
		);
		expect(feedback.toLowerCase()).toContain("race on shared cache");
		expect(feedback).toContain("missing null check");
		expect(feedback).toContain("TOCTOU");
		expect(formatCritiqueBody(feedback).startsWith(FUSION_CRITIQUE_PREFIX)).toBe(true);
	});
});

describe("turn critique guards + file change collection", () => {
	it("detects one-shot auto inject guard from branch custom_message", () => {
		const branch: SessionEntry[] = [
			messageEntry("user-1", null, userMessage("refactor auth") as never),
			customMessageEntry("c1", "user-1", FUSION_CRITIQUE_CUSTOM_TYPE, `${FUSION_CRITIQUE_PREFIX}\n- bug`),
		];
		expect(turnAlreadyHasCritique(branch, "user-1")).toBe(true);
		expect(turnAlreadyHasCritique([messageEntry("user-1", null, userMessage("x") as never)], "user-1")).toBe(
			false,
		);
		expect(
			turnAlreadyHasCritique([], "user-1", [
				{ type: "custom_message", customType: FUSION_CRITIQUE_CUSTOM_TYPE },
			]),
		).toBe(true);
	});

	it("collects only successful edit/write for the turn", () => {
		const assistant = {
			role: "assistant" as const,
			content: [
				{
					type: "toolCall" as const,
					id: "t-ok",
					name: "edit",
					arguments: { path: "a.ts", edits: [{ oldText: "a", newText: "b" }] },
				},
				{
					type: "toolCall" as const,
					id: "t-fail",
					name: "write",
					arguments: { path: "b.ts", content: "nope" },
				},
				{
					type: "toolCall" as const,
					id: "t-bash",
					name: "bash",
					arguments: { command: "echo hi" },
				},
			],
			api: "openai-completions" as const,
			provider: "kiro",
			model: "claude-sonnet-4-5",
			usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "toolUse" as const,
			timestamp: Date.now(),
		};
		const branch: SessionEntry[] = [
			messageEntry("user-1", null, userMessage("fix") as never),
			messageEntry("a1", "user-1", assistant as never),
			messageEntry("r1", "a1", {
				role: "toolResult",
				toolCallId: "t-ok",
				toolName: "edit",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: Date.now(),
			} as never),
			messageEntry("r2", "r1", {
				role: "toolResult",
				toolCallId: "t-fail",
				toolName: "write",
				content: [{ type: "text", text: "fail" }],
				isError: true,
				timestamp: Date.now(),
			} as never),
			messageEntry("r3", "r2", {
				role: "toolResult",
				toolCallId: "t-bash",
				toolName: "bash",
				content: [{ type: "text", text: "hi" }],
				isError: false,
				timestamp: Date.now(),
			} as never),
		];
		const changes = collectSuccessfulFileChanges(branch, "user-1");
		expect(changes).toHaveLength(1);
		expect(changes[0]?.toolCallId).toBe("t-ok");
		expect(buildPseudoDiff(changes, 1000)).toContain("--- a.ts");
	});

	it("unknown turnKey scans from the last real user message, not the whole branch", () => {
		const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
		const assistant = {
			role: "assistant" as const,
			content: [
				{
					type: "toolCall" as const,
					id: "old-edit",
					name: "edit",
					arguments: { path: "old.ts", edits: [{ oldText: "a", newText: "b" }] },
				},
			],
			api: "openai-completions" as const,
			provider: "kiro",
			model: "claude-sonnet-4-5",
			usage,
			stopReason: "toolUse" as const,
			timestamp: Date.now(),
		};
		const branch: SessionEntry[] = [
			messageEntry("user-1", null, userMessage("first") as never),
			messageEntry("a1", "user-1", assistant as never),
			messageEntry("r1", "a1", {
				role: "toolResult",
				toolCallId: "old-edit",
				toolName: "edit",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: Date.now(),
			} as never),
			messageEntry("user-2", "r1", userMessage("second, no edits") as never),
		];
		expect(collectSuccessfulFileChanges(branch, "t-missing-hash")).toHaveLength(0);
		expect(collectSuccessfulFileChanges(branch, "user-1")).toHaveLength(1);
	});
});

describe("route revise + critique degrade", () => {
	it("sets phase=revise and keeps root when critique marker is present", async () => {
		const config = configForTest();
		const lookup = baseLookup();
		const route = createRoute("high", {
			getConfig: () => config,
			getLookup: () => lookup,
		});
		const root = chatModel("kiro", "claude-sonnet-4-5");
		const result = await route(
			{
				reason: "continuation",
				messages: [
					userMessage("refactor"),
					userMessage(`${FUSION_CRITIQUE_PREFIX}\n- race`),
				],
				thinkingLevel: "medium",
				signal: new AbortController().signal,
				previous: { model: root as never, thinkingLevel: "medium" },
				state: {
					pattern: "critique",
					phase: "root",
					turnKey: "user-1",
					root: { provider: "kiro", id: "claude-sonnet-4-5" },
				},
			} as never,
			{ modelRegistry: {} } as ExtensionContext,
		);
		expect(result.model.id).toBe("claude-sonnet-4-5");
		expect(result.state?.phase).toBe("revise");
		expect(result.state?.root).toEqual({ provider: "kiro", id: "claude-sonnet-4-5" });
		expect(turnHasCritiqueMarker([userMessage(`${FUSION_CRITIQUE_PREFIX}\nx`)])).toBe(true);
	});

	it("keeps sticky revise without rewriting state", async () => {
		const config = configForTest();
		const lookup = baseLookup();
		const route = createRoute("high", {
			getConfig: () => config,
			getLookup: () => lookup,
		});
		const root = chatModel("kiro", "claude-sonnet-4-5");
		const messages = [userMessage("refactor"), userMessage(`${FUSION_CRITIQUE_PREFIX}\n- x`)];
		const turnKey = resolveTurnKey(messages, undefined);
		const result = await route(
			{
				reason: "continuation",
				messages,
				thinkingLevel: "medium",
				signal: new AbortController().signal,
				previous: { model: root as never, thinkingLevel: "medium" },
				state: {
					pattern: "critique",
					phase: "revise",
					turnKey,
					root: { provider: "kiro", id: "claude-sonnet-4-5" },
				},
			} as never,
			{ modelRegistry: {} } as ExtensionContext,
		);
		expect(result.model.id).toBe("claude-sonnet-4-5");
		expect(result.state).toBeUndefined();
	});
});

describe("agent_before_settle auto critique", () => {
	it("injects custom_message once with continue:true when critics report issues", async () => {
		const config = configForTest();
		const usages: string[] = [];
		const lookup = baseLookup();
		const handlers = createCritiqueHandlers({
			getConfig: () => config,
			getTier: () => "high",
			getLookup: () => lookup,
			appendUsage: (record) => usages.push(record.kind),
		});

		const assistant = {
			role: "assistant" as const,
			content: [
				{ type: "text" as const, text: "done" },
				{
					type: "toolCall" as const,
					id: "t1",
					name: "edit",
					arguments: { path: "a.ts", edits: [{ oldText: "a", newText: "b" }] },
				},
			],
			api: "openai-completions" as const,
			provider: "kiro",
			model: "claude-sonnet-4-5",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse" as const,
			timestamp: Date.now(),
		};

		const branch: SessionEntry[] = [
			messageEntry("user-1", null, userMessage("architecture fix") as never),
			stateEntry("st-1", "user-1", {
				pattern: "critique",
				phase: "root",
				turnKey: "user-1",
				root: { provider: "kiro", id: "claude-sonnet-4-5" },
			}),
			messageEntry("a1", "st-1", assistant as never),
			messageEntry("r1", "a1", {
				role: "toolResult",
				toolCallId: "t1",
				toolName: "edit",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: Date.now(),
			} as never),
		];

		const streamSimple = vi.fn((model: { id: string }) => ({
			result: async () => ({
				role: "assistant",
				content: [{ type: "text", text: `- [high] issue from ${model.id} src/a.ts:1` }],
				api: "openai-completions",
				provider: "github-copilot",
				model: model.id,
				usage: {
					input: 10,
					output: 5,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 15,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: Date.now(),
			}),
		}));

		const ctx = {
			model: { provider: FUSION_PROVIDER, id: "high" },
			hasUI: false,
			signal: new AbortController().signal,
			sessionManager: { getBranch: () => branch },
			modelRegistry: { streamSimple, getAvailable: () => lookup.getAvailableChat(), find: lookup.findChat },
			ui: { notify: vi.fn() },
		} as unknown as ExtensionContext;

		const event = {
			type: "agent_before_settle",
			outcome: "completed",
			entries: [],
			continue: false,
			context: {
				contextEntries: [],
				contextMessages: [],
				llmMessages: [],
				pendingMessages: [],
				canContinue: true,
			},
		} as AgentBeforeSettleEvent;

		const result = await handlers.onBeforeSettle(event, ctx);
		expect(result?.continue).toBe(true);
		expect(result?.entries?.some((e) => e.type === "custom_message")).toBe(true);
		const msg = result?.entries?.find((e) => e.type === "custom_message");
		expect(msg && "customType" in msg ? msg.customType : undefined).toBe(FUSION_CRITIQUE_CUSTOM_TYPE);
		expect(msg && "content" in msg ? String(msg.content) : "").toContain(FUSION_CRITIQUE_PREFIX);
		expect(usages.every((k) => k === "fusion-critic")).toBe(true);
		expect(usages.length).toBeGreaterThan(0);

		// Second settle with proposed/existing critique must no-op.
		const again = await handlers.onBeforeSettle(
			{
				...event,
				entries: result?.entries ?? [],
			} as AgentBeforeSettleEvent,
			ctx,
		);
		expect(again).toBeUndefined();
	});

	it("skips inject when critics report NO_ISSUES", async () => {
		const config = configForTest();
		const lookup = baseLookup();
		const handlers = createCritiqueHandlers({
			getConfig: () => config,
			getTier: () => "high",
			getLookup: () => lookup,
		});
		const assistant = {
			role: "assistant" as const,
			content: [
				{
					type: "toolCall" as const,
					id: "t1",
					name: "write",
					arguments: { path: "a.ts", content: "ok" },
				},
			],
			api: "openai-completions" as const,
			provider: "kiro",
			model: "claude-sonnet-4-5",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse" as const,
			timestamp: Date.now(),
		};
		const branch: SessionEntry[] = [
			messageEntry("user-1", null, userMessage("x") as never),
			stateEntry("st-1", "user-1", {
				pattern: "critique",
				phase: "root",
				turnKey: "user-1",
				root: { provider: "kiro", id: "claude-sonnet-4-5" },
			}),
			messageEntry("a1", "st-1", assistant as never),
			messageEntry("r1", "a1", {
				role: "toolResult",
				toolCallId: "t1",
				toolName: "write",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: Date.now(),
			} as never),
		];
		const ctx = {
			model: { provider: FUSION_PROVIDER, id: "high" },
			hasUI: false,
			signal: undefined,
			sessionManager: { getBranch: () => branch },
			modelRegistry: {
				streamSimple: () => ({
					result: async () => ({
						role: "assistant",
						content: [{ type: "text", text: "NO_ISSUES" }],
						api: "openai-completions",
						provider: "github-copilot",
						model: "gemini-4-neon",
						usage: {
							input: 1,
							output: 1,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 2,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "stop",
						timestamp: Date.now(),
					}),
				}),
				getAvailable: () => lookup.getAvailableChat(),
				find: lookup.findChat,
			},
			ui: { notify: vi.fn() },
		} as unknown as ExtensionContext;

		const result = await handlers.onBeforeSettle(
			{
				type: "agent_before_settle",
				outcome: "completed",
				entries: [],
				continue: false,
				context: {
					contextEntries: [],
					contextMessages: [],
					llmMessages: [],
					pendingMessages: [],
					canContinue: true,
				},
			} as AgentBeforeSettleEvent,
			ctx,
		);
		expect(result).toBeUndefined();
	});
});

describe("SPEC §4.5.8 compaction omits Critique bodies", () => {
	it("filters fusion-critique custom messages from the summarised input only", async () => {
		const { convertToLlm, serializeConversation } = await import("@earendil-works/pi-coding-agent");
		const { omitCritiqueFromCompaction } = await import("../src/workflows/critique.ts");
		const critique = {
			role: "custom",
			customType: "fusion-critique",
			content: "<fusion-critique>\n- [high] stale critiquemarker src/a.ts:1\n</fusion-critique>",
			display: false,
			timestamp: 1,
		};
		const other = { role: "custom", customType: "other-ext", content: "keepme", display: false, timestamp: 2 };
		const user = { role: "user", content: "do the thing", timestamp: 0 };
		const legacy = { role: "user", content: "<fusion-critique>legacymarker</fusion-critique>", timestamp: 3 };
		const toSummarize = [user, critique, other];
		const prefix = [legacy, user];
		const preparation = {
			firstKeptEntryId: "k1",
			messagesToSummarize: toSummarize,
			turnPrefixMessages: prefix,
			isSplitTurn: true,
			tokensBefore: 100,
			fileOps: {},
			settings: {},
		};
		expect(serializeConversation(convertToLlm(toSummarize as never))).toContain("critiquemarker");

		const removed = omitCritiqueFromCompaction({ preparation });
		expect(removed).toBe(2);
		// Same array objects (pi may hold aliases), filtered in place.
		expect(preparation.messagesToSummarize).toBe(toSummarize);
		expect(toSummarize).toEqual([user, other]);
		expect(prefix).toEqual([user]);
		const text = serializeConversation(convertToLlm(preparation.messagesToSummarize as never));
		expect(text).not.toContain("critiquemarker");
		expect(text).toContain("keepme");
		expect(text).toContain("do the thing");
		// Idempotent / tolerant of missing fields.
		expect(omitCritiqueFromCompaction({ preparation })).toBe(0);
		expect(omitCritiqueFromCompaction({})).toBe(0);
	});

	it("extension registers a non-blocking session_before_compact handler", async () => {
		const handlers = new Map<string, (...args: unknown[]) => unknown>();
		const pi = new Proxy(
			{},
			{
				get: (_t, key) =>
					key === "on"
						? (name: string, fn: (...args: unknown[]) => unknown) => handlers.set(name, fn)
						: () => undefined,
			},
		);
		const mod = await import("../src/index.ts");
		try {
			(mod.default as (p: unknown) => void)(pi);
		} catch {
			// registration side effects beyond `on` are not under test
		}
		const handler = handlers.get("session_before_compact");
		expect(handler).toBeTypeOf("function");
		const messages = [{ role: "custom", customType: "fusion-critique", content: "x", display: false, timestamp: 1 }];
		const result = await handler!({ type: "session_before_compact", preparation: { messagesToSummarize: messages, turnPrefixMessages: [] } }, {});
		expect(result).toBeUndefined();
		expect(messages).toHaveLength(0);
	});
});
