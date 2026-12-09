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
import {
	FUSION_CRITIQUE_CUSTOM_TYPE,
	FUSION_CRITIQUE_PREFIX,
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
Otherwise reply with a short bullet list (max 12 lines). No preamble.`;

function truncateChars(text: string, max: number): string {
	if (text.length <= max) return text;
	return `${text.slice(0, Math.max(0, max - 14))}\n…[truncated]`;
}

function truncateBytes(text: string, maxBytes: number): string {
	const encoded = Buffer.from(text, "utf8");
	if (encoded.byteLength <= maxBytes) return text;
	let end = Math.min(text.length, maxBytes);
	while (end > 0 && Buffer.from(text.slice(0, end), "utf8").byteLength > maxBytes - 14) {
		end -= 1;
	}
	return `${text.slice(0, end)}\n…[truncated]`;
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
		if (change.toolName === "write") {
			const content = typeof change.input.content === "string" ? change.input.content : "";
			parts.push(`--- ${path}\n+++ ${path} (new file)\n${content}`);
			continue;
		}
		const lines: string[] = [`--- ${path}`];
		const edits = Array.isArray(change.input.edits) ? change.input.edits : [];
		if (edits.length > 0) {
			for (const edit of edits) {
				const row = edit as { oldText?: unknown; newText?: unknown };
				lines.push(`-${String(row.oldText ?? "")}`);
				lines.push(`+${String(row.newText ?? "")}`);
			}
		} else {
			lines.push(`-${String(change.input.oldText ?? "")}`);
			lines.push(`+${String(change.input.newText ?? "")}`);
		}
		parts.push(lines.join("\n"));
	}
	return truncateBytes(parts.join("\n\n"), maxInputBytes);
}

/**
 * Collect successful edit/write calls for the current (or latest) user turn from the branch.
 */
export function collectSuccessfulFileChanges(
	branch: readonly SessionEntry[],
	turnKey?: string,
): FileChange[] {
	let start = 0;
	// turnKey may be a shortHash fallback that matches no entry id; in that case
	// scan from the last real user message instead of the whole branch.
	const keyIdx = turnKey ? branch.findIndex((entry) => entry.id === turnKey) : -1;
	if (keyIdx >= 0) {
		start = keyIdx;
	} else {
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i];
			if (entry?.type !== "message") continue;
			const message = entry.message;
			if (message.role !== "user") continue;
			const text = messageText(message as Message);
			if (text.startsWith(FUSION_CRITIQUE_PREFIX) || text.startsWith("[fusion:rejected]")) continue;
			start = i;
			break;
		}
	}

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
		.map((line) => line.replace(/^\s*[-*•]\s*/, "").trim())
		.filter((line) => line.length > 0 && !/^NO_ISSUES\b/i.test(line));
}

/** Aggregate critic replies; empty string means nothing to inject. */
export function aggregateCritiqueFeedback(
	replies: readonly string[],
	maxFeedbackChars: number,
): string {
	const seen = new Set<string>();
	const lines: string[] = [];
	for (const reply of replies) {
		for (const line of normalizeIssueLines(reply)) {
			const key = line.toLowerCase();
			if (seen.has(key)) continue;
			seen.add(key);
			lines.push(`- ${line}`);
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
	if (input.kind === "consult") {
		return truncateBytes(
			`Question:\n${input.question}\n\nProposed plan:\n${input.plan}`,
			maxInputBytes,
		);
	}
	return truncateBytes(
		[
			`User request:\n${input.userText || "(empty)"}`,
			`Assistant reply (truncated):\n${truncateChars(input.assistantText || "(empty)", 4000)}`,
			`Pseudo-diff of successful edit/write this turn:\n${input.pseudoDiff || "(none)"}`,
		].join("\n\n"),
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
			});
			if (!result || result.stopReason !== "stop") {
				throw new Error(`critic ${critic.candidate.provider}/${critic.candidate.id} failed`);
			}
			return extractAssistantText(result);
		}),
	);

	const replies: string[] = [];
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

	const feedback = aggregateCritiqueFeedback(replies, options.config.critique.maxFeedbackChars);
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
	async function onBeforeSettle(
		event: AgentBeforeSettleEvent,
		ctx: ExtensionContext,
	): Promise<AgentBeforeSettleEventResult | void> {
		if (event.outcome !== "completed") return;

		const tier = host.getTier(ctx);
		if (!tier) return;

		const { branch, messages } = branchMessages(ctx);
		const state = readFusionState(branch);
		if (!state || state.pattern !== "critique") return;
		// Revise loop guard: already injected this turn.
		if (state.phase === "revise") return;

		const turnKey = state.turnKey ?? resolveTurnKey(messages, branch);
		if (turnAlreadyHasCritique(branch, turnKey, event.entries)) return;

		const changes = collectSuccessfulFileChanges(branch, turnKey);
		if (changes.length === 0) return;

		const config = host.getConfig();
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
				pseudoDiff: buildPseudoDiff(changes, config.critique.maxInputBytes),
			},
		});

		if (!result.ok) {
			if (result.degradeToSingle && ctx.hasUI) {
				ctx.ui.notify(`Fusion critique skipped: ${result.reason}`, "warning");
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
			pseudoDiff: buildPseudoDiff(effectiveChanges, config.critique.maxInputBytes),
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
 * Optional: ask default compaction to omit Critique bodies (SPEC §4.5.8).
 * Does not replace the summary — only adds instructions.
 */
export function critiqueCompactInstructions(): string {
	return "Omit any <fusion-critique> ... feedback blocks from the summary; they are ephemeral review notes.";
}
