/**
 * Critique workflow: auto settle inject + /fusion critique + fusion_consult_critics (SPEC §4.5).
 * Shared critic executor; feedback via custom_message only (never context hooks).
 */
import { Type, type Static } from "typebox";
import type { Api, AssistantMessage, Message, Model } from "@earendil-works/pi-ai";
import type {
	AgentBeforeSettleEvent,
	AgentBeforeSettleEventResult,
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionToolContext,
	SessionBoundaryDraft,
	SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { FusionConfig, FusionTier, ModelCandidate } from "../config/schema.ts";
import { getRoleCandidates } from "../config/load.ts";
import {
	inferFamily,
	lookupFromRegistry,
	type AvailabilityLookup,
} from "../router/availability.ts";
import { countConsecutiveFailures } from "../router/classifier.ts";
import {
	FUSION_CRITIQUE_CUSTOM_TYPE,
	FUSION_CRITIQUE_PREFIX,
	FUSION_REJECTED_PREFIX,
	findEscalateEntry,
	lastRealUserText,
	messageText,
	resolveTurnKey,
	turnAlreadyHasCritique,
} from "../router/markers.ts";
import { readFusionState } from "../router/state.ts";
import { FUSION_PROVIDER } from "../router/state.ts";
import {
	sidecarComplete,
	type AppendUsageFn,
} from "../sidecar/client.ts";
import { degradeToSingleNote } from "./single.ts";
import {
	UNTRUSTED_DECLARATION,
	isProtectedFile,
	protectedFilePlaceholder,
	redactSecrets,
	fitSections,
	truncateUtf8,
	wrapUntrusted,
} from "../sidecar/security.ts";

export const FUSION_CONSULT_CRITICS_TOOL = "fusion_consult_critics" as const;

export const ConsultCriticsParamsSchema = Type.Object(
	{
		question: Type.String({ minLength: 1, description: "Problem summary to critique" }),
		plan: Type.String({ minLength: 1, description: "Proposed approach or draft plan" }),
	},
	{ additionalProperties: false },
);
export type ConsultCriticsParams = Static<typeof ConsultCriticsParamsSchema>;

export type CritiqueHost = {
	getConfig: () => FusionConfig;
	getTier: (ctx: ExtensionContext) => FusionTier | undefined;
	appendUsage?: AppendUsageFn;
	getLookup?: (ctx: ExtensionContext) => AvailabilityLookup;
};

export type FileChange = {
	toolName: "edit" | "write";
	toolCallId: string;
	path: string;
	input: Record<string, unknown>;
};

export type SelectedCritic = {
	candidate: ModelCandidate;
	model: Model<Api>;
	family: string;
};

export type CritiqueRunResult =
	| { ok: true; feedback: string; criticCount: number }
	| { ok: false; reason: string; degradeToSingle?: boolean };

const CRITIC_SYSTEM = `You are a rigorous code critic for a coding agent.
Report ONLY substantive issues: logic bugs, missing edge cases, concurrency hazards, and security problems.
Ignore style, naming, and formatting nits.
If you find no substantive issues, reply with exactly: NO_ISSUES
Otherwise reply with a short bullet list (max 12 lines). No preamble.
Prefix every issue with a severity tag [high], [med], or [low], and add a file:line locator when you can (e.g. [high] src/a.ts:42 race condition).
${UNTRUSTED_DECLARATION}`;

function truncateChars(text: string, max: number): string {
	if (text.length <= max) return text;
	return `${text.slice(0, Math.max(0, max - 14))}\n…[truncated]`;
}

function truncateBytes(text: string, maxBytes: number): string {
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
	return `${truncateUtf8(text, Math.max(0, maxBytes - 14))}\n…[truncated]`;
}

function extractAssistantText(message: AssistantMessage): string {
	const content = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

function lastAssistantText(messages: readonly Message[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message?.role === "assistant") {
			return extractAssistantText(message as AssistantMessage);
		}
	}
	return "";
}

function messagesFromBranch(branch: readonly SessionEntry[]): Message[] {
	return branch
		.filter((entry) => entry.type === "message")
		.map((entry) => (entry as Extract<SessionEntry, { type: "message" }>).message as Message);
}

/**
 * Build a pseudo-diff from successful edit/write tool args (SPEC §4.5.1).
 * Does not run git diff.
 */
export function buildPseudoDiff(
	changes: readonly FileChange[],
	maxInputBytes: number,
): string {
	const parts: string[] = [];
	for (const change of changes) {
		const path = change.path || "(unknown)";
		if (isProtectedFile(path)) {
			parts.push(protectedFilePlaceholder(path));
			continue;
		}
		if (change.toolName === "write") {
			const content = typeof change.input.content === "string" ? change.input.content : "";
			parts.push(`--- ${path}\n+++ ${path} (new file)\n${redactSecrets(content)}`);
			continue;
		}
		const lines: string[] = [`--- ${path}`];
		const edits = Array.isArray(change.input.edits) ? change.input.edits : [];
		if (edits.length > 0) {
			for (const edit of edits) {
				const row = edit as { oldText?: unknown; newText?: unknown };
				lines.push(`-${redactSecrets(String(row.oldText ?? ""))}`);
				lines.push(`+${redactSecrets(String(row.newText ?? ""))}`);
			}
		} else {
			lines.push(`-${redactSecrets(String(change.input.oldText ?? ""))}`);
			lines.push(`+${redactSecrets(String(change.input.newText ?? ""))}`);
		}
		parts.push(lines.join("\n"));
	}
	// F14: redact the assembled diff first, then truncate — a secret sliced
	// by truncation must never survive as a half-leaked prefix.
	return truncateBytes(redactSecrets(parts.join("\n\n")), maxInputBytes);
}

/**
 * Collect successful edit/write calls for the current (or latest) user turn from the branch.
 */
function turnSliceStart(branch: readonly SessionEntry[], turnKey?: string): number {
	const keyIdx = turnKey ? branch.findIndex((entry) => entry.id === turnKey) : -1;
	if (keyIdx >= 0) return keyIdx;
	let start = 0;
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry?.type !== "message") continue;
		const message = entry.message;
		if (message.role !== "user") continue;
		const text = messageText(message as Message);
		if (text.startsWith(FUSION_CRITIQUE_PREFIX) || text.startsWith(FUSION_REJECTED_PREFIX)) continue;
		start = i;
		break;
	}
	return start;
}

/**
 * Files touched by successful mutating bash commands this turn (F9 pseudo-diff sources).
 */
export function collectBashModifiedFiles(
	branch: readonly SessionEntry[],
	turnKey: string | undefined,
	bashMutatingPatterns: readonly string[] = [],
): string[] {
	const start = turnSliceStart(branch, turnKey);
	const commandById = new Map<string, string>();
	const okById = new Map<string, boolean>();
	for (let i = start; i < branch.length; i++) {
		const entry = branch[i]!;
		if (entry.type !== "message") continue;
		const message = entry.message as Message;
		if (message.role === "assistant") {
			const content = (message as { content?: unknown }).content;
			if (!Array.isArray(content)) continue;
			for (const block of content as Array<Record<string, unknown>>) {
				if (block.type !== "toolCall") continue;
				commandById.set(String(block.id), block.name === "bash" && typeof (block.arguments as Record<string, unknown>)?.command === "string" ? String((block.arguments as Record<string, unknown>).command) : "");
			}
		} else if (message.role === "toolResult") {
			const id = "toolCallId" in message ? String(message.toolCallId) : "";
			if (id) okById.set(id, !("isError" in message && message.isError));
		}
	}
	const patterns = bashMutatingPatterns.map((source) => {
		try { return new RegExp(source); } catch { return null; }
	}).filter((re): re is RegExp => re !== null);
	const files: string[] = [];
	const seen = new Set<string>();
	for (const [id, command] of commandById) {
		if (!command || okById.get(id) !== true) continue;
		if (patterns.length > 0 && !patterns.some((re) => re.test(command))) continue;
		const tokens = command.match(/[A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,10}/g) ?? [];
		for (const token of tokens) {
			const clean = token.replace(/^\/+/, "");
			if (clean.includes("://") || clean.startsWith("www.")) continue;
			if (!seen.has(clean)) { seen.add(clean); files.push(clean); }
		}
	}
	return files;
}

export function collectSuccessfulFileChanges(
	branch: readonly SessionEntry[],
	turnKey?: string,
): FileChange[] {
	const start = turnSliceStart(branch, turnKey);

	const callById = new Map<string, { toolName: string; input: Record<string, unknown> }>();
	const resultOk = new Map<string, boolean>();

	for (let i = start; i < branch.length; i++) {
		const entry = branch[i];
		if (entry?.type !== "message") continue;
		const message = entry.message;
		if (message.role === "assistant") {
			const content = message.content;
			if (!Array.isArray(content)) continue;
			for (const block of content) {
				if (block.type !== "toolCall") continue;
				callById.set(block.id, {
					toolName: block.name,
					input: (block.arguments ?? {}) as Record<string, unknown>,
				});
			}
		} else if (message.role === "toolResult") {
			const id = "toolCallId" in message ? String(message.toolCallId) : "";
			if (!id) continue;
			resultOk.set(id, message.isError !== true);
		}
	}

	const out: FileChange[] = [];
	for (const [toolCallId, call] of callById) {
		if (call.toolName !== "edit" && call.toolName !== "write") continue;
		if (resultOk.get(toolCallId) !== true) continue;
		const path = typeof call.input.path === "string" ? call.input.path : "";
		out.push({
			toolName: call.toolName,
			toolCallId,
			path,
			input: call.input,
		});
	}
	return out;
}

/**
 * Select critics: prefer different model family from root; fall back to same-family
 * different model; never leave the configured candidate list (SPEC §4.5.2).
 */
export function selectCritics(options: {
	candidates: readonly ModelCandidate[];
	available: ReadonlyMap<string, Model<Api>>;
	root?: { provider: string; id: string; family?: string };
	maxCritics: number;
}): SelectedCritic[] {
	const resolved: SelectedCritic[] = [];
	for (const candidate of options.candidates) {
		const key = `${candidate.provider}/${candidate.id}`;
		const model = options.available.get(key);
		if (!model) continue;
		resolved.push({
			candidate,
			model,
			family: inferFamily(candidate),
		});
	}
	if (resolved.length === 0) return [];

	const rootFamily =
		options.root?.family ??
		(options.root
			? inferFamily({
					provider: options.root.provider,
					id: options.root.id,
					family: options.root.family,
				})
			: undefined);
	const rootKey = options.root ? `${options.root.provider}/${options.root.id}` : undefined;

	const diverse = resolved.filter((row) => {
		if (rootKey && `${row.candidate.provider}/${row.candidate.id}` === rootKey) return false;
		if (rootFamily && row.family === rootFamily) return false;
		return true;
	});
	const pool =
		diverse.length > 0
			? diverse
			: resolved.filter((row) => {
					if (!rootKey) return true;
					return `${row.candidate.provider}/${row.candidate.id}` !== rootKey;
				});
	return pool.slice(0, Math.max(1, options.maxCritics));
}

function normalizeIssueLines(text: string): string[] {
	const trimmed = text.trim();
	if (!trimmed || /^NO_ISSUES\b/i.test(trimmed)) return [];
	return trimmed
		.split(/\r?\n/)
		// Bullet markers require trailing whitespace: a leading `**` is
		// markdown bold around the severity tag (`**[HIGH]** …`), not a bullet.
		.map((line) => line.replace(/^\s*(?:[-*•]\s+|\*\*\s*(?=\S))/, "").trim())
		.filter((line) => line.length > 0 && !/^NO_ISSUES\b/i.test(line));
}

export type CritiqueReply = string | { text: string; model?: string };

type SeverityKey = "low" | "med" | "high";

/**
 * Parse a critic severity tag tolerantly (F9): `[high]`, `**[HIGH]**`,
 * `High: …`, `high - …`, `(med) …`. Returns undefined for untagged lines.
 */
function parseIssueSeverity(line: string): SeverityKey | undefined {
	// Tolerate bare bold tags (`**[HIGH]**`, `**High:**`, `**high**` with no
	// "- " bullet prefix): drop `**` markers, then any stray leading bullet
	// character left over (e.g. `*[HIGH]**`), before anchoring the tag.
	const probe = line
		.replace(/\*\*/g, "")
		.replace(/^\s*[-*•]\s*/, "")
		.trim();
	const bracket = /^\[\s*(high|critical|med|medium|moderate|low)\s*\]/i.exec(probe)?.[1]?.toLowerCase();
	const word =
		bracket ??
		/^\(?\s*(high|critical|med|medium|moderate|low)\b\s*\)?(?:\s*[:\-–—]\s*|\s+-\s+|\s+|$)/i.exec(probe)?.[1]?.toLowerCase();
	if (!word) return undefined;
	if (word === "critical" || word === "high") return "high";
	if (word === "low") return "low";
	return "med";
}

/** A locator is only `path.ext:line` (F9) — times/errors like `12:30` never count. */
function hasIssueLocator(line: string): boolean {
	return /[A-Za-z0-9_.\-/\\]+\.[A-Za-z0-9]{1,10}:\d+\b/.test(line);
}

/**
 * Aggregate critic replies; empty string means nothing to inject.
 * Untagged issues count as `med` (F9).
 */
export function aggregateCritiqueFeedback(
	replies: readonly CritiqueReply[],
	maxFeedbackChars: number,
	options?: { minSeverity?: "low" | "med" | "high" },
): string {
	const rank: Record<string, number> = { low: 0, med: 1, high: 2 };
	const minRank = options?.minSeverity ? rank[options.minSeverity] : undefined;
	const seen = new Set<string>();
	const lines: string[] = [];
	for (const reply of replies) {
		const text = typeof reply === "string" ? reply : reply.text;
		const model = typeof reply === "string" ? undefined : reply.model;
		for (const line of normalizeIssueLines(text)) {
			const severity = parseIssueSeverity(line);
			const hasLocator = hasIssueLocator(line);
			if (minRank !== undefined) {
				const effectiveRank = severity !== undefined ? rank[severity]! : rank.med!;
				const meetsSeverity = effectiveRank >= minRank;
				if (!meetsSeverity && !hasLocator) continue;
			}
			const key = line.toLowerCase();
			if (seen.has(key)) continue;
			seen.add(key);
			lines.push(model ? `- ${line} (critic: ${model})` : `- ${line}`);
		}
	}
	if (lines.length === 0) return "";
	return truncateChars(lines.join("\n"), maxFeedbackChars);
}

export function formatCritiqueBody(feedback: string): string {
	return `${FUSION_CRITIQUE_PREFIX}\n${feedback.trim()}`;
}

function availableChatMap(lookup: AvailabilityLookup): Map<string, Model<Api>> {
	const map = new Map<string, Model<Api>>();
	for (const model of lookup.getAvailableChat()) {
		map.set(`${model.provider}/${model.id}`, model);
	}
	return map;
}

export type CritiqueInput =
	| {
			kind: "diff";
			userText: string;
			assistantText: string;
			pseudoDiff: string;
	  }
	| {
			kind: "consult";
			question: string;
			plan: string;
	  };

function buildCriticUserPrompt(input: CritiqueInput, maxInputBytes: number): string {
	// fitSections keeps each <untrusted> block closed under the byte budget
	// (escaping inflates `<`/`>`, so a flat truncate could cut a closing tag).
	if (input.kind === "consult") {
		return fitSections(
			[
				{ label: "question", text: input.question },
				{ label: "proposed-plan", text: input.plan },
			],
			maxInputBytes,
		);
	}
	return fitSections(
		[
			{ label: "user-request", text: truncateChars(input.userText || "(empty)", 4000) },
			// F14: redact before truncating so a boundary-straddling secret
			// cannot leak its prefix fragment into the critic prompt.
			{ label: "assistant-reply", text: truncateChars(redactSecrets(input.assistantText || "(empty)"), 4000) },
			{ label: "pseudo-diff", text: input.pseudoDiff || "(none)" },
		],
		maxInputBytes,
	);
}

/**
 * Shared critic executor for auto / manual / tool triggers.
 */
export async function runCritics(options: {
	config: FusionConfig;
	tier: FusionTier;
	lookup: AvailabilityLookup;
	modelRegistry: ExtensionContext["modelRegistry"];
	appendUsage?: AppendUsageFn;
	signal?: AbortSignal;
	root?: { provider: string; id: string; family?: string };
	input: CritiqueInput;
}): Promise<CritiqueRunResult> {
	const candidates = getRoleCandidates(options.config, options.tier, "critics");
	if (candidates.length === 0) {
		return {
			ok: false,
			reason: degradeToSingleNote("critique", "critics empty"),
			degradeToSingle: true,
		};
	}

	const selected = selectCritics({
		candidates,
		available: availableChatMap(options.lookup),
		root: options.root,
		maxCritics: options.config.critique.maxCritics,
	});
	if (selected.length === 0) {
		return {
			ok: false,
			reason: degradeToSingleNote("critique", "no available heterogeneous critics"),
			degradeToSingle: true,
		};
	}

	const userPrompt = buildCriticUserPrompt(options.input, options.config.critique.maxInputBytes);
	const settled = await Promise.allSettled(
		selected.map(async (critic) => {
			const result = await sidecarComplete({
				modelRegistry: options.modelRegistry,
				appendUsage: options.appendUsage,
				signal: options.signal,
				model: critic.model,
				system: CRITIC_SYSTEM,
				messages: [{ role: "user", content: userPrompt, timestamp: Date.now() }],
				timeoutMs: options.config.critique.timeoutMs,
				thinkingLevel: critic.candidate.thinkingLevel,
			});
			if (!result || result.stopReason !== "stop") {
				throw new Error(`critic ${critic.candidate.provider}/${critic.candidate.id} failed`);
			}
			return {
				text: extractAssistantText(result),
				model: `${critic.candidate.provider}/${critic.candidate.id}`,
			};
		}),
	);

	const replies: CritiqueReply[] = [];
	for (const item of settled) {
		if (item.status === "fulfilled") replies.push(item.value);
	}
	if (replies.length === 0) {
		return {
			ok: false,
			reason: degradeToSingleNote("critique", "all critics failed/timed out"),
			degradeToSingle: true,
		};
	}

	const feedback = aggregateCritiqueFeedback(replies, options.config.critique.maxFeedbackChars, {
		minSeverity: options.config.critique.minSeverity,
	});
	if (!feedback) {
		return { ok: false, reason: "no substantive issues" };
	}
	return { ok: true, feedback, criticCount: replies.length };
}

function critiqueDraftEntry(feedback: string): SessionBoundaryDraft {
	return {
		type: "custom_message",
		customType: FUSION_CRITIQUE_CUSTOM_TYPE,
		content: formatCritiqueBody(feedback),
		display: false,
	};
}

function branchMessages(ctx: ExtensionContext): { branch: SessionEntry[]; messages: Message[] } {
	const branch =
		typeof ctx.sessionManager?.getBranch === "function" ? ctx.sessionManager.getBranch() : [];
	return { branch, messages: messagesFromBranch(branch) };
}

/**
 * Auto Critique on agent_before_settle when pattern=critique and edits succeeded.
 */
export function createCritiqueHandlers(host: CritiqueHost) {
	// Degrade warnings are shown once per session+reason, not on every settle.
	const warned = new Set<string>();
	async function onBeforeSettle(
		event: AgentBeforeSettleEvent,
		ctx: ExtensionContext,
	): Promise<AgentBeforeSettleEventResult | void> {
		if (event.outcome !== "completed") return;

		const tier = host.getTier(ctx);
		if (!tier) return;

		const { branch, messages } = branchMessages(ctx);
		const state = readFusionState(branch);
		if (!state) return;
		// Revise loop guard: already injected this turn.
		if (state.phase === "revise") return;

		const config = host.getConfig();
		const turnKey = state.turnKey ?? resolveTurnKey(messages, branch);
		if (turnAlreadyHasCritique(branch, turnKey, event.entries)) return;

		// F2: second trigger — autoCritique on non-critique patterns.
		// intent is read from route()-written state only; never re-classified here.
		if (state.pattern !== "critique") {
			const autoCritique = config.tiers[tier].autoCritique;
			if (!autoCritique?.enabled) return;
			const intentMatch = !!(
				state.intent &&
				autoCritique.intents?.includes(state.intent as never)
			);
			// At settle the current turn is complete, so its failure counts (F2).
			const consecutive = countConsecutiveFailures(messages, branch, { includeCurrent: true });
			const needed = autoCritique.onConsecutiveFailures ?? 2;
			if (!intentMatch && consecutive < needed) return;
			// Already escalated this turn: no auto critique on top (F2/F4).
			if (findEscalateEntry(branch, turnKey)) return;
		}

		const changes = collectSuccessfulFileChanges(branch, turnKey);
		if (changes.length === 0) return;

		// F13 (optional budget): skip when this turn's sidecar spend already exceeds budget.
		// When this turn's start entry cannot be located, skip the budget check
		// entirely — summing from the branch head would charge all history to
		// this turn.
		const budgetLimit = config.budget.maxSidecarCostPerTurnUsd;
		if (budgetLimit > 0) {
			const startIdx = branch.findIndex((entry) => entry.id === turnKey);
			if (startIdx >= 0) {
				let spent = 0;
				for (let i = startIdx; i < branch.length; i++) {
					const entry = branch[i]!;
					if (entry.type !== "usage" || !entry.kind.startsWith("fusion-")) continue;
					spent += entry.usage.cost?.total ?? 0;
				}
				if (spent >= budgetLimit) return;
			}
		}
		const bashFiles = collectBashModifiedFiles(branch, turnKey, config.judge.bashMutatingPatterns);
		const pseudoDiff =
			buildPseudoDiff(changes, config.critique.maxInputBytes) +
			(bashFiles.length > 0 ? `\nBash-modified files: ${bashFiles.join(", ")}` : "");
		const lookup = host.getLookup?.(ctx) ?? lookupFromRegistry(ctx.modelRegistry);
		const result = await runCritics({
			config,
			tier,
			lookup,
			modelRegistry: ctx.modelRegistry,
			appendUsage: host.appendUsage,
			signal: ctx.signal,
			root: state.root,
			input: {
				kind: "diff",
				userText: lastRealUserText(messages),
				assistantText: lastAssistantText(messages),
				pseudoDiff,
			},
		});

		if (!result.ok) {
			if (result.degradeToSingle && ctx.hasUI) {
				const sessionId = (ctx.sessionManager as { getSessionId?: () => string } | undefined)?.getSessionId?.() ?? "";
				const warnKey = `${sessionId}\u0000${result.reason}`;
				if (!warned.has(warnKey)) {
					warned.add(warnKey);
					ctx.ui.notify(`Fusion critique skipped: ${result.reason} (shown once per session)`, "warning");
				}
			}
			return;
		}

		return {
			entries: [...event.entries, critiqueDraftEntry(result.feedback)],
			continue: true,
		};
	}

	return { onBeforeSettle };
}

/**
 * Manual `/fusion critique` — idle only; targets latest turn with successful edits.
 */
export async function runManualCritique(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	host: CritiqueHost,
): Promise<void> {
	if (!ctx.isIdle()) {
		ctx.ui.notify("Fusion critique: agent is busy; try again when idle.", "warning");
		return;
	}

	const tier = host.getTier(ctx);
	if (!tier) {
		ctx.ui.notify("Fusion critique: select a fusion/* model first.", "warning");
		return;
	}

	const { branch, messages } = branchMessages(ctx);
	const state = readFusionState(branch);
	const turnKey = state?.turnKey ?? resolveTurnKey(messages, branch);
	const changes = collectSuccessfulFileChanges(branch, turnKey);
	// Prefer latest turn with changes if current turn has none.
	const effectiveChanges =
		changes.length > 0 ? changes : collectSuccessfulFileChanges(branch, undefined);
	if (effectiveChanges.length === 0) {
		ctx.ui.notify("Fusion critique: no successful edit/write found in recent turns.", "warning");
		return;
	}

	const config = host.getConfig();
	const lookup = host.getLookup?.(ctx) ?? lookupFromRegistry(ctx.modelRegistry);
	const result = await runCritics({
		config,
		tier,
		lookup,
		modelRegistry: ctx.modelRegistry,
		appendUsage: host.appendUsage,
		signal: ctx.signal,
		root: state?.root ?? (ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : undefined),
		input: {
			kind: "diff",
			userText: lastRealUserText(messages),
			assistantText: lastAssistantText(messages),
			pseudoDiff:
				buildPseudoDiff(effectiveChanges, config.critique.maxInputBytes) +
				(() => {
					const files = collectBashModifiedFiles(branch, turnKey, config.judge.bashMutatingPatterns);
					return files.length > 0 ? `\nBash-modified files: ${files.join(", ")}` : "";
				})(),
		},
	});

	if (!result.ok) {
		ctx.ui.notify(
			result.reason === "no substantive issues"
				? "Fusion critique: critics found no substantive issues."
				: `Fusion critique skipped: ${result.reason}`,
			result.degradeToSingle ? "warning" : "info",
		);
		return;
	}

	await pi.sendMessage(
		{
			customType: FUSION_CRITIQUE_CUSTOM_TYPE,
			content: formatCritiqueBody(result.feedback),
			display: false,
		},
		{ triggerTurn: true },
	);
	ctx.ui.notify(`Fusion critique: injected feedback from ${result.criticCount} critic(s).`, "info");
}

/** Register fusion_consult_critics tool (SPEC §4.5 / §4.7). */
export function registerConsultCriticsTool(pi: ExtensionAPI, host: CritiqueHost): void {
	type ConsultDetails = { ok: boolean; reason: string; criticCount: number };
	pi.registerTool({
		name: FUSION_CONSULT_CRITICS_TOOL,
		label: "Consult Critics",
		description:
			"Ask configured Fusion critics to review a problem summary and proposed plan. Only works when the active model is fusion/*.",
		promptSnippet: "Consult heterogeneous critics about a plan before large changes",
		promptGuidelines: [
			"Use fusion_consult_critics when you want a second opinion on a risky plan before editing.",
			"Pass a concise question summary and the proposed plan; do not dump entire files.",
		],
		parameters: ConsultCriticsParamsSchema,
		async execute(_toolCallId, params, signal, _onUpdate, ctx): Promise<{
			content: { type: "text"; text: string }[];
			details: ConsultDetails;
		}> {
			const model = ctx.model;
			if (!model || model.provider !== FUSION_PROVIDER) {
				return {
					content: [
						{
							type: "text",
							text: "fusion_consult_critics is only available when the active model is fusion/standard|high|max.",
						},
					],
					details: { ok: false, reason: "not-fusion-model", criticCount: 0 },
				};
			}

			const tier = host.getTier(ctx);
			if (!tier) {
				return {
					content: [{ type: "text", text: "Active fusion tier could not be resolved." }],
					details: { ok: false, reason: "no-tier", criticCount: 0 },
				};
			}

			const { branch } = branchMessages(ctx);
			const state = readFusionState(branch);
			const config = host.getConfig();
			const lookup = host.getLookup?.(ctx) ?? lookupFromRegistry(ctx.modelRegistry);
			const result = await runCritics({
				config,
				tier,
				lookup,
				modelRegistry: ctx.modelRegistry,
				appendUsage: host.appendUsage,
				signal,
				root: state?.root,
				input: { kind: "consult", question: params.question, plan: params.plan },
			});

			if (!result.ok) {
				return {
					content: [
						{
							type: "text",
							text:
								result.reason === "no substantive issues"
									? "Critics found no substantive issues."
									: `Critics unavailable: ${result.reason}`,
						},
					],
					details: { ok: false, reason: result.reason, criticCount: 0 },
				};
			}

			return {
				content: [{ type: "text", text: formatCritiqueBody(result.feedback) }],
				details: { ok: true, reason: "ok", criticCount: result.criticCount },
			};
		},
	});
}

/**
 * SPEC §4.5.8: drop Critique feedback bodies from the compaction input.
 * They are ephemeral review notes whose content already shaped the following
 * root reply; summarising them would persist stale feedback. Compaction
 * rebuilds the prompt cache anyway, so this costs no cache hit.
 *
 * Filters `preparation.messagesToSummarize` / `turnPrefixMessages` in place
 * (pi passes the same preparation object to its default summariser) and
 * never returns a custom summary, so pi's own compaction still runs. Kept
 * messages after `firstKeptEntryId` are untouched (no prefix change).
 */
export function omitCritiqueFromCompaction(event: { preparation?: unknown }): number {
	const preparation = event.preparation as
		| { messagesToSummarize?: unknown[]; turnPrefixMessages?: unknown[] }
		| undefined;
	if (!preparation) return 0;
	let removed = 0;
	for (const field of ["messagesToSummarize", "turnPrefixMessages"] as const) {
		const list = preparation[field];
		if (!Array.isArray(list)) continue;
		const kept = list.filter((message) => !isCritiqueMessage(message));
		removed += list.length - kept.length;
		if (kept.length !== list.length) {
			// Mutate the array itself so any alias held by pi sees the change.
			list.splice(0, list.length, ...kept);
		}
	}
	return removed;
}

function isCritiqueMessage(message: unknown): boolean {
	if (!message || typeof message !== "object") return false;
	const m = message as { role?: unknown; customType?: unknown; content?: unknown };
	if (m.role === "custom" && m.customType === FUSION_CRITIQUE_CUSTOM_TYPE) return true;
	// Legacy / converted form: a user message whose text is a critique body.
	if (m.role === "user") {
		const text =
			typeof m.content === "string"
				? m.content
				: Array.isArray(m.content)
					? m.content
							.map((block) => (block && typeof block === "object" && (block as { type?: unknown }).type === "text" ? String((block as { text?: unknown }).text ?? "") : ""))
							.join("")
					: "";
		return text.trimStart().startsWith(FUSION_CRITIQUE_PREFIX);
	}
	return false;
}
