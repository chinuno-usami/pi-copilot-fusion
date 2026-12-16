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
import { isVerifyCommand } from "../router/classifier.ts";
import {
	UNTRUSTED_DECLARATION,
	fitSections,
	isProtectedFile,
	protectedFilePlaceholder,
	redactSecrets,
	redactThenTruncate,
	wrapUntrusted,
} from "../sidecar/security.ts";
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
Ignore style nits. Keep reason under 120 characters.
${UNTRUSTED_DECLARATION}`;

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
		// Listing "bash" in judge.tools judges every bash call; otherwise only
		// commands matching bashMutatingPatterns are judged (SPEC §4.4.3).
		// Set bashMutatingPatterns: [] (and omit "bash") to never judge bash.
		if (tools.includes("bash")) return true;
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

/**
 * Replace protected-file path tokens in a bash command with placeholders (F14),
 * so e.g. `cat .env` only ever reaches the Judge as a placeholder.
 */
function replaceProtectedFileTokens(command: string): string {
	return command.replace(/[^\s'";|<>]+/g, (token) => {
		// Strip a leading `--flag=` style prefix concern is unnecessary: tokens
		// that name a protected file (by basename) become the placeholder.
		const candidate = token.replace(/^[^A-Za-z0-9_./~-]*([A-Za-z0-9_./~-]+)$/, "$1");
		return isProtectedFile(candidate) || isProtectedFile(token)
			? protectedFilePlaceholder(token)
			: token;
	});
}

function summarizeToolCall(
	toolName: string,
	input: Record<string, unknown>,
	maxFieldBytes: number,
): string {
	if ((toolName === "edit" || toolName === "write") && isProtectedFile(input.path)) {
		return `${toolName} ${protectedFilePlaceholder(input.path)}`;
	}
	if (toolName === "edit") {
		const path = String(input.path ?? "");
		const edits = Array.isArray(input.edits) ? input.edits : [];
		const parts = edits.slice(0, 8).map((edit, index) => {
			const row = edit as { oldText?: unknown; newText?: unknown };
			return [
				`edit[${index}]`,
				`old=${redactThenTruncate(String(row.oldText ?? ""), maxFieldBytes)}`,
				`new=${redactThenTruncate(String(row.newText ?? ""), maxFieldBytes)}`,
			].join(" ");
		});
		// Legacy single oldText/newText shape
		if (parts.length === 0 && ("oldText" in input || "newText" in input)) {
			parts.push(
				`old=${redactThenTruncate(String(input.oldText ?? ""), maxFieldBytes)}`,
				`new=${redactThenTruncate(String(input.newText ?? ""), maxFieldBytes)}`,
			);
		}
		return redactSecrets(`edit path=${path}\n${parts.join("\n")}`);
	}
	if (toolName === "write") {
		return `write path=${String(input.path ?? "")}\ncontent=${redactThenTruncate(String(input.content ?? ""), maxFieldBytes)}`;
	}
	if (toolName === "bash") {
		const command = replaceProtectedFileTokens(redactSecrets(String(input.command ?? "")));
		return `bash command=${truncate(command, maxFieldBytes)}`;
	}
	return truncate(redactSecrets(`${toolName} ${JSON.stringify(input)}`), maxFieldBytes);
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
	if (isProtectedFile(pathValue)) return protectedFilePlaceholder(pathValue);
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
		return redactThenTruncate(lines.slice(0, contextLines * 2).join("\n"), maxFieldBytes);
	}
	return redactThenTruncate(windows.join("\n---\n"), maxFieldBytes);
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
	verifySummary?: string,
): string {
	// Verification evidence goes right after the goal so it survives budget
	// trimming; fitSections keeps every <untrusted> block closed (escaping
	// inflates `<`/`>` so a flat truncate could cut a closing tag).
	const sections: Array<string | { label: string; text: string }> = [{ label: "user-goal", text: userGoal }];
	if (verifySummary) sections.push({ label: "recent-verification", text: verifySummary });
	sections.push("Proposed tool calls:");
	tools.forEach((tool, index) => {
		sections.push(`[${index + 1}] ${tool.toolName} id=${tool.toolCallId}`);
		sections.push({ label: "tool-call", text: tool.summary });
		if (tool.fileContext) sections.push({ label: "file-context", text: tool.fileContext });
	});
	return fitSections(sections, maxTotalBytes);
}

/** Byte size of a judged piece once wrapped/escaped (used for the batch budget). */
function judgedPieceBytes(piece: JudgedTool): number {
	let size = Buffer.byteLength(wrapUntrusted("tool-call", piece.summary), "utf8") + 64;
	if (piece.fileContext) size += Buffer.byteLength(wrapUntrusted("file-context", piece.fileContext), "utf8");
	return size;
}

/** Latest verification-bash result summary from branch messages (F8), or undefined. */
export function latestVerifySummary(branch: readonly SessionEntry[]): string | undefined {
	const commandById = new Map<string, string>();
	for (const entry of branch) {
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		for (const call of toolCallsFromAssistant(entry.message as AssistantMessage)) {
			if (call.toolName === "bash" && typeof call.arguments.command === "string") {
				commandById.set(call.toolCallId, call.arguments.command);
			}
		}
	}
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i]!;
		if (entry.type !== "message" || entry.message.role !== "toolResult") continue;
		const message = entry.message as unknown as { toolName?: string; toolCallId?: string; content?: unknown };
		if (message.toolName !== "bash") continue;
		const command = commandById.get(String(message.toolCallId ?? "")) ?? "";
		if (!isVerifyCommand(command)) continue;
		const text =
			typeof message.content === "string"
				? message.content
				: Array.isArray(message.content)
					? message.content
							.flatMap((b) => (b && typeof b === "object" && (b as {type?:string}).type === "text" ? [String((b as {text?:unknown}).text ?? "")] : []))
							.join("\n")
					: "";
		return truncate(
			replaceProtectedFileTokens(redactSecrets(`$ ${command}\n${text}`)),
			600,
		);
	}
	return undefined;
}

/**
 * Shared F8 failMode handling for an unavailable judge (used by runJudge and
 * by the onToolCall outer catch): each batch kind fails closed independently
 * when its failMode leg is "closed" (mutatingBash and/or edit present in the
 * batch). Everything else passes open.
 */
function judgeUnavailableOutcome(
	config: FusionConfig,
	hasMutatingBash: boolean,
	hasEdit: boolean,
): BatchJudgeOutcome {
	const { mutatingBash, edit } = config.judge.failMode;
	// Each kind fails closed independently: a mixed batch with
	// mutatingBash=open but edit=closed must still block on the edit leg.
	if (hasMutatingBash && mutatingBash === "closed") {
		return { pass: false, reason: "judge unavailable; mutating bash fail-closed" };
	}
	if (hasEdit && edit === "closed") {
		return { pass: false, reason: "judge unavailable; edit fail-closed" };
	}
	return { pass: true, reason: "judge unavailable → pass" };
}

async function runJudge(options: {
	config: FusionConfig;
	tier: FusionTier;
	lookup: AvailabilityLookup;
	modelRegistry: ExtensionContext["modelRegistry"];
	appendUsage?: AppendUsageFn;
	signal?: AbortSignal;
	prompt: string;
	hasMutatingBash?: boolean;
	hasEdit?: boolean;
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
			thinkingLevel: judge.resolved.candidate.thinkingLevel,
		});
		if (judged) {
			return { pass: judged.pass, reason: judged.reason || (judged.pass ? "pass" : "rejected") };
		}
	}

	// F8: neither classifier nor judge resolved (unconfigured / no usable
	// candidate) is *not* a judge failure — never fail closed for it.
	if (!classifier.ok && !judge.ok) {
		return { pass: true, reason: "judge unavailable (not configured) → pass" };
	}

	// F8: judge configured but unavailable (timeout/exception/parse) honours
	// failMode by batch kind.
	return judgeUnavailableOutcome(config, options.hasMutatingBash === true, options.hasEdit === true);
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
		// Nested tool calls are not part of the drafter transcript batch —
		// bail out before any O(branch) work.
		if (event.parentToolCallId) return;
		const tier = host.getTier(ctx);
		if (!tier) return;

		const branch =
			typeof ctx.sessionManager?.getBranch === "function" ? ctx.sessionManager.getBranch() : [];
		const state = readFusionState(branch);
		if (!state || state.pattern !== "cascade" || state.phase !== "draft") return;

		const config = host.getConfig();
		const input = ("input" in event ? event.input : {}) as Record<string, unknown>;

		const assistantEntry = lastAssistantEntry(branch);
		if (!assistantEntry || assistantEntry.type !== "message") return;
		const assistantMessage = assistantEntry.message as AssistantMessage;
		const batchKey = assistantEntry.id;

		let pending = batchCache.get(batchKey);
		if (!pending) {
			// F8: batch kind is computed over *all* calls in the batch — including
			// calls that will be cut by maxTotalBytes — so a truncated mutating
			// bash still fails closed when the judge is unavailable. Computed once
			// per batch (siblings reuse the cached outcome).
			const allCallsForKind = toolCallsFromAssistant(assistantMessage);
			const hasMutatingBashAll = allCallsForKind.some(
				(call) => call.toolName === "bash" && isJudicableTool(call.toolName, call.arguments, config),
			);
			const hasEditAll = allCallsForKind.some(
				(call) =>
					(call.toolName === "edit" || call.toolName === "write") &&
					isJudicableTool(call.toolName, call.arguments, config),
			);
			pending = (async (): Promise<BatchJudgeOutcome> => {
				const lookup = host.getLookup?.(ctx) ?? lookupFromRegistry(ctx.modelRegistry);
				const readFile = host.readFile ?? defaultReadFile;
				const allCalls = toolCallsFromAssistant(assistantMessage);
				const judged: JudgedTool[] = [];
				const dropped: JudgedTool[] = [];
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
					const size = judgedPieceBytes(piece);
					if (total + size > config.judge.maxTotalBytes && judged.length > 0) {
						dropped.push(piece);
						continue;
					}
					total += size;
					judged.push(piece);
				}
				if (judged.length === 0) {
					return { pass: true, reason: "no judicable tools" };
				}
				// F8: a mutating bash that did not fit the judge budget is never
				// executed unreviewed — reject the batch (escalates to a stronger root).
				const droppedBash = dropped.find((piece) => piece.toolName === "bash");
				if (droppedBash) {
					return {
						pass: false,
						reason: `mutating bash ${droppedBash.toolCallId} exceeded judge budget (maxTotalBytes); not executed unreviewed`,
					};
				}

				const userGoal = lastRealUserText(
					branch
						.filter((entry) => entry.type === "message")
						.map((entry) => (entry as Extract<SessionEntry, { type: "message" }>).message as Message),
				);
				const prompt = buildJudgePrompt(
					userGoal,
					judged,
					config.judge.maxTotalBytes,
					latestVerifySummary(branch),
				);
				return runJudge({
					config,
					tier,
					lookup,
					modelRegistry: ctx.modelRegistry,
					appendUsage: host.appendUsage,
					signal: ctx.signal,
					prompt,
					hasMutatingBash: hasMutatingBashAll,
					hasEdit: hasEditAll,
				});
			})().catch(
				// F8: any error building/running the judge honours failMode for
				// this batch kind instead of unconditionally passing.
				(): BatchJudgeOutcome => judgeUnavailableOutcome(config, hasMutatingBashAll, hasEditAll),
			);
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

		const branch =
			typeof ctx.sessionManager?.getBranch === "function" ? ctx.sessionManager.getBranch() : [];
		const state = readFusionState(branch);
		const turnKey =
			state?.turnKey ??
			resolveTurnKey(
				branch
					.filter((entry) => entry.type === "message")
					.map((entry) => (entry as Extract<SessionEntry, { type: "message" }>).message as Message),
				branch,
			);

		if (rejectedText !== undefined || blockedViaDetails) {
			// Only hide drafts while cascade is in the draft phase.
			if (state && !(state.pattern === "cascade" && state.phase === "draft")) return;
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
			return { entries };
		}

		// F4: verification-bash failures within this turn escalate via fusion-escalate.
		if (!state || state.pattern !== "cascade" || state.phase !== "draft") return;
		if (state.allowEscalation === false) return;
		const config = host.getConfig();
		const onVerifyFailures = config.escalation.onVerifyFailures;
		const maxPerTurn = config.escalation.maxPerTurn;

		const existingEscalates = branch.filter(
			(entry) =>
				entry.type === "custom" &&
				entry.customType === FUSION_ESCALATE_CUSTOM_TYPE &&
				(entry.data as FusionEscalateData | undefined)?.turnKey === turnKey,
		).length;
		if (existingEscalates >= maxPerTurn) return;

		const commandById = new Map<string, string>();
		for (const entry of branch) {
			if (entry.type !== "message" || entry.message.role !== "assistant") continue;
			for (const call of toolCallsFromAssistant(entry.message as AssistantMessage)) {
				if (call.toolName === "bash" && typeof call.arguments.command === "string") {
					commandById.set(call.toolCallId, call.arguments.command);
				}
			}
		}
		if (event.message) {
			for (const call of toolCallsFromAssistant(event.message as AssistantMessage)) {
				if (call.toolName === "bash" && typeof call.arguments.command === "string") {
					commandById.set(call.toolCallId, call.arguments.command);
				}
			}
		}

		let start = branch.findIndex((entry) => entry.id === turnKey);
		if (start < 0) {
			start = 0;
			for (let i = branch.length - 1; i >= 0; i--) {
				const entry = branch[i]!;
				if (entry.type === "message" && entry.message.role === "user") {
					start = i;
					break;
				}
			}
		}
		// The host persists the current assistant/toolResult entries into the
		// branch before turn_end fires, so the same failure appears both in
		// branch and in event.toolResults. Dedup by toolCallId (F4 fix).
		let failures = 0;
		const countedIds = new Set<string>();
		const countFailure = (message: { toolName?: string; toolCallId?: string; isError?: boolean }): void => {
			if (message.toolName !== "bash" || message.isError !== true) return;
			const id = String(message.toolCallId ?? "");
			if (id) {
				if (countedIds.has(id)) return;
				countedIds.add(id);
			}
			if (isVerifyCommand(commandById.get(id) ?? "")) failures++;
		};
		for (let i = start; i < branch.length; i++) {
			const entry = branch[i]!;
			if (entry.type !== "message" || entry.message.role !== "toolResult") continue;
			countFailure(entry.message as unknown as { toolName?: string; toolCallId?: string; isError?: boolean });
		}
		for (const result of event.toolResults) {
			countFailure(result as unknown as { toolName?: string; toolCallId?: string; isError?: boolean });
		}
		if (failures < onVerifyFailures) return;

		const entries: SessionBoundaryDraft[] = [
			{
				type: "custom",
				customType: FUSION_ESCALATE_CUSTOM_TYPE,
				data: {
					turnKey,
					reason: `verification failures ${failures}>=${onVerifyFailures} this turn`,
				} satisfies FusionEscalateData,
			},
		];
		return { entries };
	}

	return { onToolCall, onTurnEnd };
}
