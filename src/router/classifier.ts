/**
 * Intent classification for fusion routing (SPEC §4.3).
 * Prefer configured classifier models; fall back to heuristics.
 * Sidecar usage is recorded via appendUsage(kind: "fusion-classifier").
 */
import type {
	ClassifierApi,
	ClassifierModel,
	ClassifierResult,
	Message,
	Usage,
} from "@earendil-works/pi-ai";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { FusionConfig, FusionIntents, FusionTier } from "../config/schema.ts";
import {
	resolveRole,
	type AvailabilityLookup,
} from "./availability.ts";
import {
	FUSION_ESCALATE_CUSTOM_TYPE,
	FUSION_REJECTED_PREFIX,
	isFusionMarkerText,
	lastRealUserText,
	messageText,
	type FusionEscalateData,
} from "./markers.ts";

export const FUSION_CLASSIFIER_USAGE_KIND = "fusion-classifier" as const;

export const INTENT_LABELS = [
	"chat",
	"edit",
	"multi_file",
	"architecture",
	"debug",
] as const satisfies readonly FusionIntents[];

const USER_TEXT_LIMIT = 4096;

export type AppendUsageFn = (record: {
	kind: string;
	provider: string;
	model: string;
	usage: Usage;
	note?: string;
}) => void;

export type ClassifySource = "classifier" | "heuristic";

export type IntentClassification = {
	intent: FusionIntents;
	verifiable: boolean;
	source: ClassifySource;
	/** Human-readable reason for lastDecision / status. */
	detail: string;
	/** Consecutive-failure boost applied. */
	consecutiveFailures: boolean;
};

export type ClassifyIntentOptions = {
	config: FusionConfig;
	tier: FusionTier;
	messages: readonly Message[];
	lookup: AvailabilityLookup;
	/** Live registry for classify(); optional in pure heuristic tests. */
	modelRegistry?: Pick<ExtensionContext["modelRegistry"], "classify">;
	signal?: AbortSignal;
	appendUsage?: AppendUsageFn;
	/** Branch for consecutive-failure / escalate signals (optional). */
	branch?: readonly SessionEntry[];
};


/**
 * Tool names from the previous completed turn (between the previous real user
 * message and the current one). Used as classifier state, not file contents.
 */
export function previousTurnToolNames(messages: readonly Message[]): string[] {
	let currentUser = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message.role !== "user") continue;
		const text = messageText(message);
		if (isFusionMarkerText(text)) continue;
		currentUser = i;
		break;
	}
	if (currentUser <= 0) return [];

	let previousUser = -1;
	for (let i = currentUser - 1; i >= 0; i--) {
		const message = messages[i];
		if (message.role !== "user") continue;
		const text = messageText(message);
		if (isFusionMarkerText(text)) continue;
		previousUser = i;
		break;
	}
	if (previousUser < 0) return [];

	const names: string[] = [];
	for (let i = previousUser + 1; i < currentUser; i++) {
		const message = messages[i];
		if (message.role === "toolResult" && "toolName" in message) {
			names.push(String(message.toolName));
		}
	}
	return names;
}

type UserTurnSlice = { start: number; end: number };

/** Partition messages into real-user turns [start, end). */
function userTurnSlices(messages: readonly Message[]): UserTurnSlice[] {
	const starts: number[] = [];
	for (let i = 0; i < messages.length; i++) {
		const message = messages[i];
		if (message.role !== "user") continue;
		const text = messageText(message);
		if (isFusionMarkerText(text)) continue;
		starts.push(i);
	}
	const slices: UserTurnSlice[] = [];
	for (let i = 0; i < starts.length; i++) {
		const start = starts[i]!;
		const end = i + 1 < starts.length ? starts[i + 1]! : messages.length;
		slices.push({ start, end });
	}
	return slices;
}

function turnHasBashError(messages: readonly Message[], slice: UserTurnSlice): boolean {
	for (let i = slice.start; i < slice.end; i++) {
		const message = messages[i];
		if (message.role !== "toolResult") continue;
		if (!("toolName" in message) || message.toolName !== "bash") continue;
		if ("isError" in message && message.isError) return true;
	}
	return false;
}

function turnHasEscalate(
	messages: readonly Message[],
	slice: UserTurnSlice,
	branch?: readonly SessionEntry[],
	sliceIndex?: number,
	sliceCount?: number,
): boolean {
	for (let i = slice.start; i < slice.end; i++) {
		const message = messages[i];
		if (message.role === "user" && messageText(message).startsWith(FUSION_REJECTED_PREFIX)) {
			return true;
		}
		if (message.role === "toolResult") {
			const text =
				"content" in message
					? typeof message.content === "string"
						? message.content
						: Array.isArray(message.content)
							? message.content
									.flatMap((block) => (block.type === "text" ? [block.text] : []))
									.join("\n")
							: ""
					: "";
			if (text.trimStart().startsWith(FUSION_REJECTED_PREFIX)) return true;
		}
	}
	if (branch) {
		// Real-user entries on the branch, in order; the i-th matches the i-th turn slice.
		const userEntries = branch.filter(
			(entry) =>
				entry.type === "message" &&
				entry.message.role === "user" &&
				!isFusionMarkerText(messageText(entry.message as Message)),
		);
		let turnKey: string | undefined;
		if (sliceIndex !== undefined && sliceCount === userEntries.length) {
			turnKey = userEntries[sliceIndex]?.id;
		} else {
			// Counts disagree (e.g. compaction): fall back to the latest same-text entry.
			const userText = messageText(messages[slice.start]!);
			for (let i = userEntries.length - 1; i >= 0; i--) {
				const entry = userEntries[i]!;
				if (entry.type === "message" && messageText(entry.message as Message) === userText) {
					turnKey = entry.id;
					break;
				}
			}
		}
		if (turnKey !== undefined) {
			for (const candidate of branch) {
				if (candidate.type !== "custom") continue;
				if (candidate.customType !== FUSION_ESCALATE_CUSTOM_TYPE) continue;
				const data = candidate.data as FusionEscalateData | undefined;
				if (data?.turnKey === turnKey) return true;
			}
		}
	}
	return false;
}

/**
 * True when the two most recent *completed* user turns (before the current one)
 * each show bash isError or fusion-escalate (SPEC §4.3).
 */
export function detectConsecutiveFailures(
	messages: readonly Message[],
	branch?: readonly SessionEntry[],
): boolean {
	const slices = userTurnSlices(messages);
	// Exclude the in-progress current turn (last slice).
	if (slices.length < 3) return false;
	const base = slices.length - 3;
	const prior = slices.slice(-3, -1);
	return prior.every(
		(slice, offset) =>
			turnHasBashError(messages, slice) ||
			turnHasEscalate(messages, slice, branch, base + offset, slices.length),
	);
}

const VERIFY_RE =
	/\b(test|tests|testing|lint|linter|compile|tsc|vitest|jest|pytest|npm\s+run|pnpm\s+|yarn\s+|cargo\s+test|go\s+test|make\s+test|ci)\b|编译|单测|跑测|检查/;

const DEBUG_RE =
	/\b(debug|debugging|fix|traceback|stack\s*trace|exception|regression|not\s+working|broken|crash|segfault)\b|报错|崩溃|失败|挂了|修 bug|定位/;

const ARCH_RE =
	/\b(architect(?:ure|ing)?|system\s+design|design\s+(?:doc|a|the)|migration\s+plan|rfc)\b|架构|系统设计|技术方案|方案设计/;

const MULTI_RE =
	/\b(multi[-_\s]?file|across\s+files|several\s+files|refactor|rename\s+across|codebase[-_\s]?wide)\b|跨文件|多个文件|重构|全仓/;

const EDIT_RE =
	/\b(edit|fix|implement|add|change|update|write|patch|create\s+file|modify)\b|修改|实现|添加|更新|写入|修复/;

/** Pure heuristic intent from user text + recent tool names. */
export function heuristicIntent(
	userText: string,
	previousTools: readonly string[] = [],
): { intent: FusionIntents; verifiable: boolean; detail: string } {
	const text = userText.trim();
	const lower = text.toLowerCase();
	const verifiable = VERIFY_RE.test(lower) || previousTools.some((name) => name === "bash");

	if (!text) {
		return { intent: "chat", verifiable, detail: "empty → chat" };
	}
	if (DEBUG_RE.test(lower)) {
		return { intent: "debug", verifiable, detail: "keyword → debug" };
	}
	if (ARCH_RE.test(lower)) {
		return { intent: "architecture", verifiable, detail: "keyword → architecture" };
	}
	if (MULTI_RE.test(lower)) {
		return { intent: "multi_file", verifiable, detail: "keyword → multi_file" };
	}
	if (EDIT_RE.test(lower) || previousTools.some((name) => name === "edit" || name === "write")) {
		return { intent: "edit", verifiable, detail: "keyword/tools → edit" };
	}
	return { intent: "chat", verifiable, detail: "default → chat" };
}

function buildClassifierContext(userText: string, previousTools: readonly string[]) {
	return {
		state: {
			prompt: userText.slice(0, USER_TEXT_LIMIT),
			previousTools: [...previousTools],
		},
		questions: {
			intent: {
				type: "choice" as const,
				instructions:
					"Classify the software-engineering intent of `prompt` (and recent `previousTools` if any). Pick exactly one label.",
				criteria: {
					chat: "Question, explanation, or discussion that does not change files",
					edit: "Localized code change in one or a few places",
					multi_file: "Cross-file refactor, rename, or multi-file feature work",
					architecture: "Design, system architecture, or high-level planning",
					debug: "Diagnose failures, bugs, test/CI breakages, or regressions",
				},
			},
			verifiable: {
				type: "bool" as const,
				instructions:
					"Is there an automatic verification signal this turn (tests, compile, lint, or similar commands)?",
				criteria: {
					true: "User asks to run or rely on tests/compile/lint/CI",
					false: "No automatic verification signal",
				},
			},
		},
	};
}

function parseClassifierResult(result: ClassifierResult): {
	intent: FusionIntents;
	verifiable: boolean;
} | undefined {
	if (result.stopReason !== "stop") return undefined;
	const intentAnswer = result.answers.intent;
	if (!intentAnswer || intentAnswer.type !== "choice") return undefined;
	const choice = intentAnswer.choice;
	if (!(INTENT_LABELS as readonly string[]).includes(choice)) return undefined;

	const verifiableAnswer = result.answers.verifiable;
	const verifiable =
		verifiableAnswer?.type === "bool" ? verifiableAnswer.probability >= 0.5 : false;

	return { intent: choice as FusionIntents, verifiable };
}

function withTimeoutSignal(parent: AbortSignal | undefined, timeoutMs: number): {
	signal: AbortSignal;
	cleanup: () => void;
} {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	const onParentAbort = () => controller.abort();
	if (parent) {
		if (parent.aborted) controller.abort();
		else parent.addEventListener("abort", onParentAbort, { once: true });
	}
	return {
		signal: controller.signal,
		cleanup: () => {
			clearTimeout(timer);
			parent?.removeEventListener("abort", onParentAbort);
		},
	};
}

/**
 * Classify the current user turn. Prefers the tier's classifier role; on miss,
 * timeout, or bad stopReason, falls back to heuristics. Never throws.
 */
export async function classifyIntent(options: ClassifyIntentOptions): Promise<IntentClassification> {
	const userText = lastRealUserText(options.messages);
	const previousTools = previousTurnToolNames(options.messages);
	const consecutiveFailures = detectConsecutiveFailures(options.messages, options.branch);

	const applyBoost = (base: Omit<IntentClassification, "consecutiveFailures">): IntentClassification => {
		if (!consecutiveFailures) {
			return { ...base, consecutiveFailures: false };
		}
		return {
			intent: "debug",
			verifiable: base.verifiable,
			source: base.source,
			detail: `${base.detail}; consecutive-failures → debug`,
			consecutiveFailures: true,
		};
	};

	const heuristic = heuristicIntent(userText, previousTools);

	try {
		const resolved = await resolveRole(options.config, options.tier, "classifier", options.lookup);
		if (!resolved.ok || !options.modelRegistry) {
			return applyBoost({
				intent: heuristic.intent,
				verifiable: heuristic.verifiable,
				source: "heuristic",
				detail: `heuristic(${heuristic.detail})`,
			});
		}

		const model = resolved.resolved.model as ClassifierModel<ClassifierApi>;
		const timeoutMs = options.config.classifier.timeoutMs;
		const { signal, cleanup } = withTimeoutSignal(options.signal, timeoutMs);
		let result: ClassifierResult;
		try {
			result = await options.modelRegistry.classify(
				model,
				buildClassifierContext(userText, previousTools),
				{ signal },
			);
		} finally {
			cleanup();
		}

		if (result.usage && options.appendUsage) {
			try {
				options.appendUsage({
					kind: FUSION_CLASSIFIER_USAGE_KIND,
					provider: result.provider,
					model: result.model,
					usage: result.usage,
				});
			} catch {
				// accounting must not discard a successful classification
			}
		}

		const parsed = parseClassifierResult(result);
		if (!parsed) {
			return applyBoost({
				intent: heuristic.intent,
				verifiable: heuristic.verifiable,
				source: "heuristic",
				detail: `classifier ${result.stopReason}${result.errorMessage ? `: ${result.errorMessage}` : ""} → heuristic(${heuristic.detail})`,
			});
		}

		return applyBoost({
			intent: parsed.intent,
			verifiable: parsed.verifiable,
			source: "classifier",
			detail: `classifier → ${parsed.intent}${parsed.verifiable ? "+verifiable" : ""}`,
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return applyBoost({
			intent: heuristic.intent,
			verifiable: heuristic.verifiable,
			source: "heuristic",
			detail: `classifier error (${message}) → heuristic(${heuristic.detail})`,
		});
	}
}

export { lastRealUserText } from "./markers.ts";
