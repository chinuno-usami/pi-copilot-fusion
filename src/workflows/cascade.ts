/**
 * Cascade workflow: draft → Judge → escalate (SPEC §4.4).
 * Drafter is the main-session physical model; Judge is sidecar-only.
 */
import { readFileSync } from "node:fs";
import { isAbsolute, resolve as resolvePath } from "node:path";
import type {
	Api,
	AssistantMessage,
	ClassifierApi,
	ClassifierModel,
	Message,
	Model,
} from "@earendil-works/pi-ai";
import type {
	ExtensionContext,
	SessionBoundaryDraft,
	SessionEntry,
	ToolCallEvent,
	ToolCallEventResult,
	TurnEndEvent,
	TurnEndEventResult,
} from "@earendil-works/pi-coding-agent";
import type { FusionConfig, FusionTier } from "../config/schema.ts";
import {
	lookupFromRegistry,
	resolveRole,
	type AvailabilityLookup,
} from "../router/availability.ts";
import {
	FUSION_ESCALATE_CUSTOM_TYPE,
	FUSION_REJECTED_PREFIX,
	isRejectedReason,
	lastRealUserText,
	rejectedReason,
	resolveTurnKey,
	type FusionEscalateData,
} from "../router/markers.ts";
import { readFusionState } from "../router/state.ts";
import {
	sidecarClassifyBool,
	sidecarCompleteJsonJudge,
	type AppendUsageFn,
} from "../sidecar/client.ts";

export type CascadeHost = {
	getConfig: () => FusionConfig;
	/** Active fusion tier for the current virtual model, or undefined if not fusion/*. */
	getTier: (ctx: ExtensionContext) => FusionTier | undefined;
	appendUsage?: AppendUsageFn;
	getLookup?: (ctx: ExtensionContext) => AvailabilityLookup;
	/** Override file reader for tests. */
	readFile?: (absolutePath: string) => string | undefined;
};

type JudgedTool = {
	toolCallId: string;
	toolName: string;
	summary: string;
	fileContext?: string;
};

type BatchJudgeOutcome = {
	pass: boolean;
	reason: string;
};

const JUDGE_SYSTEM = `You are a Cascade Judge. Decide whether a cheap drafter's tool-call batch should execute.
Reply with ONLY compact JSON: {"pass":boolean,"reason":string}.
Pass when the edits/commands match the user goal and look safe. Fail on wrong files, destructive mistakes, or clear misalignment.
Ignore style nits. Keep reason under 120 characters.`;

/** Bounded LRU for batch judge dedupe (SPEC §4.4.3). Loss only causes re-judge. */
class BoundedLru<V> {
	private readonly map = new Map<string, V>();
	private readonly max: number;
	constructor(max: number) {
		this.max = max;
	}

	get(key: string): V | undefined {
		const value = this.map.get(key);
		if (value === undefined) return undefined;
		this.map.delete(key);
		this.map.set(key, value);
		return value;
	}

	set(key: string, value: V): void {
		if (this.map.has(key)) this.map.delete(key);
		this.map.set(key, value);
		while (this.map.size > this.max) {
			const oldest = this.map.keys().next().value;
			if (oldest === undefined) break;
			this.map.delete(oldest);
		}
	}
}

function isJudicableTool(
	toolName: string,
	input: Record<string, unknown>,
	config: FusionConfig,
): boolean {
	const tools = config.judge.tools;
	if (toolName === "edit" || toolName === "write") {
		return tools.includes(toolName);
	}
	if (toolName === "bash") {
		if (!tools.includes("bash")) {
			// Still judge bash when it matches mutating patterns (SPEC §4.4.3).
		}
		const command = typeof input.command === "string" ? input.command : "";
		return config.judge.bashMutatingPatterns.some((pattern) => {
			try {
				return new RegExp(pattern).test(command);
			} catch {
				return command.includes(pattern);
			}
		});
	}
	return false;
}

function truncate(text: string, maxBytes: number): string {
	if (text.length <= maxBytes) return text;
	return `${text.slice(0, Math.max(0, maxBytes - 1))}…`;
}

function summarizeToolCall(
	toolName: string,
	input: Record<string, unknown>,
	maxFieldBytes: number,
): string {
	if (toolName === "edit") {
		const path = String(input.path ?? "");
		const edits = Array.isArray(input.edits) ? input.edits : [];
		const parts = edits.slice(0, 8).map((edit, index) => {
			const row = edit as { oldText?: unknown; newText?: unknown };
			return [
				`edit[${index}]`,
				`old=${truncate(String(row.oldText ?? ""), maxFieldBytes)}`,
				`new=${truncate(String(row.newText ?? ""), maxFieldBytes)}`,
			].join(" ");
		});
		// Legacy single oldText/newText shape
		if (parts.length === 0 && ("oldText" in input || "newText" in input)) {
			parts.push(
				`old=${truncate(String(input.oldText ?? ""), maxFieldBytes)}`,
				`new=${truncate(String(input.newText ?? ""), maxFieldBytes)}`,
			);
		}
		return `edit path=${path}\n${parts.join("\n")}`;
	}
	if (toolName === "write") {
		return `write path=${String(input.path ?? "")}\ncontent=${truncate(String(input.content ?? ""), maxFieldBytes)}`;
	}
	if (toolName === "bash") {
		return `bash command=${truncate(String(input.command ?? ""), maxFieldBytes)}`;
	}
	return `${toolName} ${truncate(JSON.stringify(input), maxFieldBytes)}`;
}

function extractEditOldTexts(input: Record<string, unknown>): string[] {
	const texts: string[] = [];
	if (Array.isArray(input.edits)) {
		for (const edit of input.edits) {
			const row = edit as { oldText?: unknown };
			if (typeof row.oldText === "string" && row.oldText) texts.push(row.oldText);
		}
	}
	if (typeof input.oldText === "string" && input.oldText) texts.push(input.oldText);
	return texts;
}

function fileContextAround(
	cwd: string,
	pathValue: unknown,
	needles: readonly string[],
	contextLines: number,
	maxFieldBytes: number,
	readFile: (absolutePath: string) => string | undefined,
): string | undefined {
	if (typeof pathValue !== "string" || !pathValue) return undefined;
	const absolute = isAbsolute(pathValue) ? pathValue : resolvePath(cwd, pathValue);
	const content = readFile(absolute);
	if (content === undefined) return undefined;
	const lines = content.split("\n");
	const windows: string[] = [];
	for (const needle of needles) {
		if (!needle) continue;
		const index = content.indexOf(needle);
		if (index < 0) continue;
		const before = content.slice(0, index);
		const lineNo = before.split("\n").length - 1;
		const start = Math.max(0, lineNo - contextLines);
		const end = Math.min(lines.length, lineNo + needle.split("\n").length + contextLines);
		windows.push(lines.slice(start, end).join("\n"));
	}
	if (windows.length === 0) {
		// No match: include a head slice so Judge still sees something.
		return truncate(lines.slice(0, contextLines * 2).join("\n"), maxFieldBytes);
	}
	return truncate(windows.join("\n---\n"), maxFieldBytes);
}

function defaultReadFile(absolutePath: string): string | undefined {
	try {
		return readFileSync(absolutePath, "utf8");
	} catch {
		return undefined;
	}
}

function lastAssistantEntry(branch: readonly SessionEntry[]): SessionEntry | undefined {
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type !== "message") continue;
		if (entry.message.role === "assistant") return entry;
	}
	return undefined;
}

function toolCallsFromAssistant(message: AssistantMessage): Array<{
	toolCallId: string;
	toolName: string;
	arguments: Record<string, unknown>;
}> {
	const out: Array<{ toolCallId: string; toolName: string; arguments: Record<string, unknown> }> =
		[];
	for (const block of message.content) {
		if (block.type !== "toolCall") continue;
		out.push({
			toolCallId: block.id,
			toolName: block.name,
			arguments: (block.arguments ?? {}) as Record<string, unknown>,
		});
	}
	return out;
}

function buildJudgePrompt(
	userGoal: string,
	tools: readonly JudgedTool[],
	maxTotalBytes: number,
): string {
	const sections = [
		`User goal:\n${userGoal}`,
		"Proposed tool calls:",
		...tools.map((tool, index) => {
			const ctx = tool.fileContext ? `\nFile context:\n${tool.fileContext}` : "";
			return `[${index + 1}] ${tool.toolName} id=${tool.toolCallId}\n${tool.summary}${ctx}`;
		}),
	];
	return truncate(sections.join("\n\n"), maxTotalBytes);
}

async function runJudge(options: {
	config: FusionConfig;
	tier: FusionTier;
	lookup: AvailabilityLookup;
	modelRegistry: ExtensionContext["modelRegistry"];
	appendUsage?: AppendUsageFn;
	signal?: AbortSignal;
	prompt: string;
}): Promise<BatchJudgeOutcome> {
	const { config, tier, lookup } = options;
	const passProbability = config.judge.passProbability;
	const timeoutMs = config.judge.timeoutMs;

	// Prefer classifier bool when available (SPEC §4.4.3); chat judge otherwise.
	const classifier = await resolveRole(config, tier, "classifier", lookup);
	if (classifier.ok) {
		const judged = await sidecarClassifyBool({
			modelRegistry: options.modelRegistry,
			appendUsage: options.appendUsage,
			signal: options.signal,
			model: classifier.resolved.model as ClassifierModel<ClassifierApi>,
			prompt: options.prompt,
			timeoutMs,
			passProbability,
		});
		if (judged) {
			return {
				pass: judged.pass,
				reason: judged.pass
					? `classifier p=${judged.probability.toFixed(2)}`
					: `classifier rejected p=${judged.probability.toFixed(2)}`,
			};
		}
	}

	const judge = await resolveRole(config, tier, "judge", lookup);
	if (judge.ok) {
		const judged = await sidecarCompleteJsonJudge({
			modelRegistry: options.modelRegistry,
			appendUsage: options.appendUsage,
			signal: options.signal,
			model: judge.resolved.model as Model<Api>,
			system: JUDGE_SYSTEM,
			user: options.prompt,
			timeoutMs,
		});
		if (judged) {
			return { pass: judged.pass, reason: judged.reason || (judged.pass ? "pass" : "rejected") };
		}
	}

	// Timeout / exception / parse failure → pass-through (SPEC §4.4.3).
	return { pass: true, reason: "judge unavailable → pass" };
}

/**
 * Create Cascade tool_call + turn_end handlers.
 * Batch-judges judicable tools from the latest assistant message; on reject,
 * turn_end hides the draft and writes fusion-escalate.
 */
export function createCascadeHandlers(host: CascadeHost) {
	const batchCache = new BoundedLru<Promise<BatchJudgeOutcome>>(32);

	async function onToolCall(
		event: ToolCallEvent,
		ctx: ExtensionContext,
	): Promise<ToolCallEventResult | void> {
		const tier = host.getTier(ctx);
		if (!tier) return;

		const branch =
			typeof ctx.sessionManager?.getBranch === "function" ? ctx.sessionManager.getBranch() : [];
		const state = readFusionState(branch);
		if (!state || state.pattern !== "cascade" || state.phase !== "draft") return;

		const config = host.getConfig();
		const input = ("input" in event ? event.input : {}) as Record<string, unknown>;
		// Nested tool calls are not part of the drafter transcript batch.
		if (event.parentToolCallId) return;

		const assistantEntry = lastAssistantEntry(branch);
		if (!assistantEntry || assistantEntry.type !== "message") return;
		const assistantMessage = assistantEntry.message as AssistantMessage;
		const batchKey = assistantEntry.id;

		let pending = batchCache.get(batchKey);
		if (!pending) {
			pending = (async (): Promise<BatchJudgeOutcome> => {
				const lookup = host.getLookup?.(ctx) ?? lookupFromRegistry(ctx.modelRegistry);
				const readFile = host.readFile ?? defaultReadFile;
				const allCalls = toolCallsFromAssistant(assistantMessage);
				const judged: JudgedTool[] = [];
				let total = 0;
				for (const call of allCalls) {
					if (!isJudicableTool(call.toolName, call.arguments, config)) continue;
					const summary = summarizeToolCall(
						call.toolName,
						call.arguments,
						config.judge.maxFieldBytes,
					);
					let fileContext: string | undefined;
					if (call.toolName === "edit" || call.toolName === "write") {
						const needles =
							call.toolName === "edit" ? extractEditOldTexts(call.arguments) : [];
						fileContext = fileContextAround(
							ctx.cwd,
							call.arguments.path,
							needles,
							config.judge.contextLines,
							config.judge.maxFieldBytes,
							readFile,
						);
					}
					const piece: JudgedTool = {
						toolCallId: call.toolCallId,
						toolName: call.toolName,
						summary,
						fileContext,
					};
					const size = summary.length + (fileContext?.length ?? 0);
					if (total + size > config.judge.maxTotalBytes && judged.length > 0) break;
					total += size;
					judged.push(piece);
				}
				if (judged.length === 0) {
					return { pass: true, reason: "no judicable tools" };
				}

				const userGoal = lastRealUserText(
					branch
						.filter((entry) => entry.type === "message")
						.map((entry) => (entry as Extract<SessionEntry, { type: "message" }>).message as Message),
				);
				const prompt = buildJudgePrompt(userGoal, judged, config.judge.maxTotalBytes);
				return runJudge({
					config,
					tier,
					lookup,
					modelRegistry: ctx.modelRegistry,
					appendUsage: host.appendUsage,
					signal: ctx.signal,
					prompt,
				});
			})().catch((): BatchJudgeOutcome => ({ pass: true, reason: "judge error → pass" }));
			batchCache.set(batchKey, pending);
		}

		// Non-judicable tools still participate in batch reject (整批拦截).
		const outcome = await pending;
		if (outcome.pass) return;
		return { block: true, reason: rejectedReason(outcome.reason) };
	}

	async function onTurnEnd(
		event: TurnEndEvent,
		ctx: ExtensionContext,
	): Promise<TurnEndEventResult | void> {
		const tier = host.getTier(ctx);
		if (!tier) return;

		const resultText = (result: (typeof event.toolResults)[number]): string =>
			typeof result.content === "string"
				? result.content
				: Array.isArray(result.content)
					? result.content
							.flatMap((block) => (block.type === "text" ? [block.text] : []))
							.join("\n")
					: "";
		// Prefix-only: a result that merely contains the marker (read/grep) is not a rejection.
		const rejectedText = event.toolResults
			.map((result) => resultText(result))
			.find((text) => isRejectedReason(text));
		const blockedViaDetails = event.toolResults.some((result) => {
			const details = "details" in result ? result.details : undefined;
			if (details && typeof details === "object" && "reason" in details) {
				return isRejectedReason(String((details as { reason?: unknown }).reason));
			}
			return false;
		});
		if (rejectedText === undefined && !blockedViaDetails) return;

		const branch =
			typeof ctx.sessionManager?.getBranch === "function" ? ctx.sessionManager.getBranch() : [];
		const state = readFusionState(branch);
		// Only hide drafts while cascade is in the draft phase.
		if (state && !(state.pattern === "cascade" && state.phase === "draft")) return;
		const turnKey =
			state?.turnKey ??
			resolveTurnKey(
				branch
					.filter((entry) => entry.type === "message")
					.map((entry) => (entry as Extract<SessionEntry, { type: "message" }>).message as Message),
				branch,
			);

		const reason = rejectedText ?? `${FUSION_REJECTED_PREFIX} draft rejected`;

		const entries: SessionBoundaryDraft[] = [
			{
				type: "context_edit",
				targetId: event.messageEntryId,
				replacement: null,
			},
			...event.toolResultEntryIds.map(
				(targetId): SessionBoundaryDraft => ({
					type: "context_edit",
					targetId,
					replacement: null,
				}),
			),
			{
				type: "custom",
				customType: FUSION_ESCALATE_CUSTOM_TYPE,
				data: { turnKey, reason } satisfies FusionEscalateData,
			},
		];

		// Do not set continue:true — blocked toolResults already force another request (SPEC §4.4.6).
		return { entries };
	}

	return { onToolCall, onTurnEnd };
}
