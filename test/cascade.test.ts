import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
	VIRTUAL_MODEL_STATE_ENTRY,
	type ExtensionContext,
	type SessionEntry,
	type ToolCallEvent,
	type TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { deepMerge, loadFusionConfig } from "../src/config/load.ts";
import type { FusionConfig } from "../src/config/schema.ts";
import type { AvailabilityLookup } from "../src/router/availability.ts";
import {
	FUSION_ESCALATE_CUSTOM_TYPE,
	FUSION_REJECTED_PREFIX,
	findEscalateEntry,
	isFusionMarkerText,
	rejectedReason,
	resolveTurnKey,
	turnHasRejectedMarker,
} from "../src/router/markers.ts";
import { createRoute } from "../src/router/route.ts";
import { FUSION_PROVIDER, type FusionState } from "../src/router/state.ts";
import { createCascadeHandlers } from "../src/workflows/cascade.ts";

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

function baseLookup(): AvailabilityLookup {
	const workhorse = chatModel("kiro", "claude-sonnet-4-5");
	const heavy = chatModel("kiro", "claude-opus-4-5");
	const drafter = chatModel("kiro", "claude-haiku-4-5");
	const judge = chatModel("kiro", "gpt-5.6-luna");
	const clf = classifierModel("model-router", "jev-1.13");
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
			high: {
				patterns: ["single", "cascade", "critique"],
				maxEscalation: "root_heavy",
				roles: {
					classifier: [{ provider: "model-router", id: "jev-1.13" }],
					drafter: [{ provider: "kiro", id: "claude-haiku-4-5", thinkingLevel: "low" }],
					root_workhorse: [{ provider: "kiro", id: "claude-sonnet-4-5" }],
					root_heavy: [{ provider: "kiro", id: "claude-opus-4-5" }],
					judge: [{ provider: "kiro", id: "gpt-5.6-luna" }],
				},
			},
		},
	});
}

function userMessage(text: string, timestamp = 1) {
	return { role: "user" as const, content: text, timestamp };
}

function messageEntry(id: string, parentId: string | null, message: unknown): SessionEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: "2026-01-01T00:00:00.000Z",
		message,
	} as SessionEntry;
}

function customEntry(
	id: string,
	parentId: string | null,
	customType: string,
	data: unknown,
): SessionEntry {
	return {
		type: "custom",
		id,
		parentId,
		timestamp: "2026-01-01T00:00:00.000Z",
		customType,
		data,
	} as SessionEntry;
}

function assistantWithEdit(toolCallId = "call-1") {
	return {
		role: "assistant" as const,
		content: [
			{
				type: "toolCall" as const,
				id: toolCallId,
				name: "edit",
				arguments: {
					path: "src/a.ts",
					edits: [{ oldText: "foo", newText: "bar" }],
				},
			},
		],
		api: "openai-completions" as const,
		provider: "kiro",
		model: "claude-haiku-4-5",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse" as const,
		timestamp: 2,
	};
}

function fusionStateEntry(id: string, parentId: string | null, state: FusionState): SessionEntry {
	return customEntry(id, parentId, VIRTUAL_MODEL_STATE_ENTRY, {
		provider: FUSION_PROVIDER,
		modelId: "high",
		state,
	});
}

describe("markers", () => {
	it("identifies fusion marker texts and turnKey from branch", () => {
		expect(isFusionMarkerText("[fusion:rejected] nope")).toBe(true);
		expect(isFusionMarkerText("<fusion-critique> x")).toBe(true);
		expect(isFusionMarkerText("real user")).toBe(false);
		expect(rejectedReason("bad edit").startsWith(FUSION_REJECTED_PREFIX)).toBe(true);

		const messages = [userMessage("do the thing")];
		const branch = [messageEntry("user-1", null, userMessage("do the thing"))];
		expect(resolveTurnKey(messages, branch)).toBe("user-1");
		expect(turnHasRejectedMarker([userMessage(`${FUSION_REJECTED_PREFIX} x`)])).toBe(true);
	});
});

describe("cascade escalate routing (M3a)", () => {
	it("escalates to root_heavy when fusion-escalate is on the branch", async () => {
		const config = configForTest();
		const lookup = baseLookup();
		const route = createRoute("high", {
			getConfig: () => config,
			getLookup: () => lookup,
			getBranch: () => [
				messageEntry("user-1", null, userMessage("fix the bug")),
				customEntry("esc-1", "user-1", FUSION_ESCALATE_CUSTOM_TYPE, {
					turnKey: "user-1",
					reason: `${FUSION_REJECTED_PREFIX} bad`,
				}),
			],
		});

		const result = await route(
			{
				reason: "continuation",
				messages: [userMessage("fix the bug")],
				thinkingLevel: "medium",
				signal: new AbortController().signal,
				previous: {
					model: chatModel("kiro", "claude-haiku-4-5") as never,
					thinkingLevel: "low",
				},
				state: {
					pattern: "cascade",
					phase: "draft",
					turnKey: "user-1",
					root: { provider: "kiro", id: "claude-haiku-4-5" },
				},
			} as never,
			{ modelRegistry: {} } as ExtensionContext,
		);

		expect(result.model.id).toBe("claude-opus-4-5");
		expect(result.state?.phase).toBe("escalate");
		expect(result.state?.turnKey).toBe("user-1");
	});

	it("keeps sticky root_heavy once phase is escalate for the same turnKey", async () => {
		const config = configForTest();
		const lookup = baseLookup();
		const route = createRoute("high", {
			getConfig: () => config,
			getLookup: () => lookup,
		});
		const heavy = chatModel("kiro", "claude-opus-4-5");
		const result = await route(
			{
				reason: "continuation",
				messages: [userMessage("fix the bug")],
				thinkingLevel: "medium",
				signal: new AbortController().signal,
				previous: { model: heavy as never, thinkingLevel: "high" },
				state: {
					pattern: "cascade",
					phase: "escalate",
					turnKey: resolveTurnKey([userMessage("fix the bug")], undefined),
					root: { provider: "kiro", id: "claude-opus-4-5" },
				},
			} as never,
			{ modelRegistry: {} } as ExtensionContext,
		);
		expect(result.model.id).toBe("claude-opus-4-5");
		expect(result.state).toBeUndefined();
	});

	it("falls back to escalate when messages still contain [fusion:rejected]", async () => {
		const config = configForTest();
		const lookup = baseLookup();
		const route = createRoute("high", {
			getConfig: () => config,
			getLookup: () => lookup,
		});
		const result = await route(
			{
				reason: "continuation",
				messages: [userMessage("fix the bug"), userMessage(`${FUSION_REJECTED_PREFIX} no`)],
				thinkingLevel: "medium",
				signal: new AbortController().signal,
				previous: {
					model: chatModel("kiro", "claude-haiku-4-5") as never,
					thinkingLevel: "low",
				},
				state: {
					pattern: "cascade",
					phase: "draft",
					turnKey: "x",
					root: { provider: "kiro", id: "claude-haiku-4-5" },
				},
			} as never,
			{ modelRegistry: {} } as ExtensionContext,
		);
		expect(result.model.id).toBe("claude-opus-4-5");
		expect(result.state?.phase).toBe("escalate");
	});
});

describe("cascade handlers", () => {
	it("blocks tool_call when classifier judge rejects the batch", async () => {
		const config = configForTest();
		const usages: string[] = [];
		const handlers = createCascadeHandlers({
			getConfig: () => config,
			getTier: () => "high",
			getLookup: () => baseLookup(),
			appendUsage: (record) => usages.push(record.kind),
			readFile: () => "line1\nfoo\nline3\n",
		});

		const branch: SessionEntry[] = [
			messageEntry("user-1", null, userMessage("replace foo")),
			fusionStateEntry("state-1", "user-1", {
				pattern: "cascade",
				phase: "draft",
				turnKey: "user-1",
				root: { provider: "kiro", id: "claude-haiku-4-5" },
			}),
			messageEntry("asst-1", "state-1", assistantWithEdit("call-1")),
		];

		const ctx = {
			cwd: packageRoot,
			signal: new AbortController().signal,
			model: { provider: FUSION_PROVIDER, id: "high" },
			sessionManager: { getBranch: () => branch },
			modelRegistry: {
				classify: vi.fn(async () => ({
					provider: "model-router",
					model: "jev-1.13",
					stopReason: "stop",
					answers: { pass: { type: "bool", probability: 0.1 } },
					usage: { input: 3, output: 1, cacheRead: 0, cacheWrite: 0 },
				})),
				streamSimple: vi.fn(),
			},
		} as unknown as ExtensionContext;

		const result = await handlers.onToolCall(
			{
				type: "tool_call",
				toolName: "edit",
				toolCallId: "call-1",
				input: {
					path: "src/a.ts",
					edits: [{ oldText: "foo", newText: "bar" }],
				},
			} as ToolCallEvent,
			ctx,
		);
		expect(result).toEqual({
			block: true,
			reason: expect.stringContaining(FUSION_REJECTED_PREFIX),
		});
		expect(usages).toContain("fusion-judge");
	});

	it("passes through when judge errors", async () => {
		const config = configForTest();
		const handlers = createCascadeHandlers({
			getConfig: () => config,
			getTier: () => "high",
			getLookup: () => baseLookup(),
			readFile: () => undefined,
		});

		const branch: SessionEntry[] = [
			messageEntry("user-1", null, userMessage("edit")),
			fusionStateEntry("state-1", "user-1", {
				pattern: "cascade",
				phase: "draft",
				turnKey: "user-1",
			}),
			messageEntry("asst-1", "state-1", assistantWithEdit("call-2")),
		];

		const ctx = {
			cwd: packageRoot,
			signal: new AbortController().signal,
			model: { provider: FUSION_PROVIDER, id: "high" },
			sessionManager: { getBranch: () => branch },
			modelRegistry: {
				classify: vi.fn(async () => {
					throw new Error("boom");
				}),
				streamSimple: vi.fn(() => ({
					result: async () => {
						throw new Error("boom");
					},
				})),
			},
		} as unknown as ExtensionContext;

		const result = await handlers.onToolCall(
			{
				type: "tool_call",
				toolName: "edit",
				toolCallId: "call-2",
				input: { path: "a.ts", edits: [{ oldText: "a", newText: "b" }] },
			} as ToolCallEvent,
			ctx,
		);
		expect(result).toBeUndefined();
	});

	it("turn_end hides rejected draft and writes fusion-escalate", async () => {
		const config = configForTest();
		const handlers = createCascadeHandlers({
			getConfig: () => config,
			getTier: () => "high",
			getLookup: () => baseLookup(),
		});

		const branch: SessionEntry[] = [
			messageEntry("user-1", null, userMessage("edit")),
			fusionStateEntry("state-1", "user-1", {
				pattern: "cascade",
				phase: "draft",
				turnKey: "user-1",
			}),
		];

		const event = {
			type: "turn_end",
			turnIndex: 0,
			messageEntryId: "asst-1",
			toolResultEntryIds: ["tr-1", "tr-2"],
			toolResults: [
				{
					role: "toolResult",
					toolCallId: "call-1",
					toolName: "edit",
					content: [{ type: "text", text: `${FUSION_REJECTED_PREFIX} bad draft` }],
					isError: true,
					timestamp: 3,
				},
			],
			message: assistantWithEdit(),
			entries: [],
			continue: false,
			context: {},
			outcome: "completed",
		} as unknown as TurnEndEvent;

		const result = await handlers.onTurnEnd(event, {
			cwd: packageRoot,
			model: { provider: FUSION_PROVIDER, id: "high" },
			sessionManager: { getBranch: () => branch },
			modelRegistry: {},
		} as ExtensionContext);

		expect(result?.entries).toEqual(
			expect.arrayContaining([
				{ type: "context_edit", targetId: "asst-1", replacement: null },
				{ type: "context_edit", targetId: "tr-1", replacement: null },
				{ type: "context_edit", targetId: "tr-2", replacement: null },
				expect.objectContaining({
					type: "custom",
					customType: FUSION_ESCALATE_CUSTOM_TYPE,
					data: expect.objectContaining({ turnKey: "user-1" }),
				}),
			]),
		);
		expect(
			findEscalateEntry(
				[
					...branch,
					customEntry("e", "x", FUSION_ESCALATE_CUSTOM_TYPE, {
						turnKey: "user-1",
						reason: "x",
					}),
				],
				"user-1",
			),
		).toBeTruthy();
	});

	it("turn_end ignores tool results that merely mention the marker (read/grep)", async () => {
		const config = configForTest();
		const handlers = createCascadeHandlers({
			getConfig: () => config,
			getTier: () => "high",
			getLookup: () => baseLookup(),
		});
		const branch: SessionEntry[] = [
			messageEntry("user-1", null, userMessage("review")),
			fusionStateEntry("state-1", "user-1", {
				pattern: "cascade",
				phase: "draft",
				turnKey: "user-1",
			}),
		];
		const event = {
			type: "turn_end",
			turnIndex: 0,
			messageEntryId: "asst-1",
			toolResultEntryIds: ["tr-1"],
			toolResults: [
				{
					role: "toolResult",
					toolCallId: "call-1",
					toolName: "read",
					content: [
						{
							type: "text",
							text: `export const FUSION_REJECTED_PREFIX = "${FUSION_REJECTED_PREFIX}";`,
						},
					],
					isError: false,
					timestamp: 3,
				},
			],
			message: assistantWithEdit(),
			entries: [],
			continue: false,
			context: {},
			outcome: "completed",
		} as unknown as TurnEndEvent;

		const result = await handlers.onTurnEnd(event, {
			cwd: packageRoot,
			model: { provider: FUSION_PROVIDER, id: "high" },
			sessionManager: { getBranch: () => branch },
			modelRegistry: {},
		} as ExtensionContext);
		expect(result).toBeUndefined();
	});

	it("turnHasRejectedMarker ignores mid-text mentions in tool results", () => {
		expect(
			turnHasRejectedMarker([
				userMessage("look"),
				{
					role: "toolResult",
					toolCallId: "c",
					toolName: "read",
					content: [{ type: "text", text: `const X = "${FUSION_REJECTED_PREFIX}"` }],
					isError: false,
					timestamp: 1,
				} as never,
			]),
		).toBe(false);
	});
});
