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
	confidence?: number;
	elapsedMs?: number;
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
	/** Previous turn intent from route() state; low-confidence results keep it (F10). */
	previousIntent?: FusionIntents;
	previousVerifiable?: boolean;
};


/**
 * Slice [start,end) of the previous completed turn (between previous real
 * user message and current real user message), or undefined.
 */
function previousTurnSlice(messages: readonly Message[]): { start: number; end: number } | undefined {
	let currentUser = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message.role !== "user") continue;
		const text = messageText(message);
		if (isFusionMarkerText(text)) continue;
		currentUser = i;
		break;
	}
	if (currentUser <= 0) return undefined;
	let previousUser = -1;
	for (let i = currentUser - 1; i >= 0; i--) {
		const message = messages[i];
		if (message.role !== "user") continue;
		const text = messageText(message);
		if (isFusionMarkerText(text)) continue;
		previousUser = i;
		break;
	}
	if (previousUser < 0) return undefined;
	return { start: previousUser + 1, end: currentUser };
}

/**
 * Tool names from the previous completed turn (between the previous real user
 * message and the current one). Used as classifier state, not file contents.
 */
export function previousTurnToolNames(messages: readonly Message[]): string[] {
	const slice = previousTurnSlice(messages);
	if (!slice) return [];
	const names: string[] = [];
	for (let i = slice.start; i < slice.end; i++) {
		const message = messages[i];
		if (message.role === "toolResult" && "toolName" in message) {
			names.push(String(message.toolName));
		}
	}
	return names;
}

/** Bash commands actually run in the previous completed turn (F3). */
export function previousTurnBashCommands(messages: readonly Message[]): string[] {
	const slice = previousTurnSlice(messages);
	if (!slice) return [];
	const commands: string[] = [];
	for (let i = slice.start; i < slice.end; i++) {
		const message = messages[i];
		if (message.role !== "assistant") continue;
		const content = (message as { content?: unknown }).content;
		if (!Array.isArray(content)) continue;
		for (const block of content as Array<Record<string, unknown>>) {
			if (block.type !== "toolCall" || block.name !== "bash") continue;
			const args = block.arguments as Record<string, unknown> | undefined;
			if (typeof args?.command === "string") commands.push(args.command);
		}
	}
	return commands;
}

/** Number of edit/write tool calls in messages after the last real user message (F10 context). */
export function countEditedFiles(messages: readonly Message[]): number {
	let start = 0;
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message.role !== "user") continue;
		if (isFusionMarkerText(messageText(message))) continue;
		start = i;
		break;
	}
	let count = 0;
	for (let i = start; i < messages.length; i++) {
		const message = messages[i];
		if (message.role !== "assistant") continue;
		const content = (message as { content?: unknown }).content;
		if (!Array.isArray(content)) continue;
		for (const block of content as Array<Record<string, unknown>>) {
			if (block.type === "toolCall" && (block.name === "edit" || block.name === "write")) count++;
		}
	}
	// Also count prior-turn edits when current slice has none yet (classifier runs at turn start).
	if (count === 0) {
		const slice = previousTurnSlice(messages);
		if (slice) {
			for (let i = slice.start; i < slice.end; i++) {
				const message = messages[i];
				if (message.role !== "assistant") continue;
				const content = (message as { content?: unknown }).content;
				if (!Array.isArray(content)) continue;
				for (const block of content as Array<Record<string, unknown>>) {
					if (block.type === "toolCall" && (block.name === "edit" || block.name === "write")) count++;
				}
			}
		}
	}
	return count;
}

/** Recent real user messages (newest last), capped count and total length (F10). */
export function recentUserTexts(messages: readonly Message[], count: number): string[] {
	if (count <= 0) return [];
	const texts: string[] = [];
	for (let i = messages.length - 1; i >= 0 && texts.length < count; i--) {
		const message = messages[i];
		if (message.role !== "user") continue;
		const text = messageText(message);
		if (isFusionMarkerText(text)) continue;
		texts.unshift(text.slice(0, 500));
	}
	let total = texts.reduce((sum, text) => sum + text.length, 0);
	while (total > 4000 && texts.length > 1) {
		const dropped = texts.shift()!;
		total -= dropped.length;
	}
	return texts;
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
 * Count consecutive failed user turns (bash isError or fusion-escalate, SPEC §4.3).
 * Default: only turns *before* the current one (used at classify time, when the
 * current turn has not run yet). With `includeCurrent`, the current/last slice
 * is counted first — for settle-time callers (F2) where the current turn is done.
 */
export function countConsecutiveFailures(
	messages: readonly Message[],
	branch?: readonly SessionEntry[],
	options?: { includeCurrent?: boolean },
): number {
	const slices = userTurnSlices(messages);
	if (slices.length < 2) return 0;
	let count = 0;
	const startIdx = options?.includeCurrent ? slices.length - 1 : slices.length - 2;
	for (let idx = startIdx; idx >= 0; idx--) {
		const slice = slices[idx]!;
		const failed =
			turnHasBashError(messages, slice) ||
			turnHasEscalate(messages, slice, branch, idx, slices.length);
		if (!failed) break;
		count++;
	}
	return count;
}

export function detectConsecutiveFailures(
	messages: readonly Message[],
	branch?: readonly SessionEntry[],
): boolean {
	return countConsecutiveFailures(messages, branch) >= 2;
}

export const VERIFY_RE =
	/\b(test|tests|testing|lint|linter|compile|tsc|vitest|jest|pytest|npm\s+run|pnpm\s+|yarn\s+|cargo\s+test|go\s+test|make\s+test|ci)\b|编译|单测|跑测|检查/;

/**
 * Anchored verification-command test (F4): a test/compile/lint runner only
 * counts when it *starts* a command segment (beginning of the command or
 * after `&&`/`||`/`;`/`|`), after stripping wrappers (`sudo`/`env` + flags,
 * `time`, `nice [-n N]`, `timeout`, `uv/poetry/... run`, `bash -c '…'`) and
 * env assignments. Mentions inside grep/rg/ls/find arguments never count.
 * Token-based (no backtracking-heavy regex) so it stays linear on long input.
 */
const VERIFY_SCRIPTS = new Set([
	"test", "tests", "t", "tst", "lint", "build", "check", "typecheck", "type-check",
	"vitest", "jest", "tsc", "eslint", "mocha", "ava", "ci",
]);
const VERIFY_TOOLS = new Set(["vitest", "jest", "tsc", "eslint", "pytest", "ruff", "mocha", "mypy", "pyright"]);
const PM_VALUE_FLAGS = new Set(["--filter", "-F", "--prefix", "-C", "--dir", "--cwd", "--workspace", "-w"]);
const NPX_VALUE_FLAGS = new Set(["-p", "--package"]);
const MAX_VERIFY_DEPTH = 2;

/** Bare tool token (optionally path-qualified); `vitest.config.ts` is not a tool. */
function isToolToken(token: string | undefined): boolean {
	if (!token) return false;
	const base = token.split("/").pop() ?? token;
	return VERIFY_TOOLS.has(base.toLowerCase());
}

function stripVerifyWrappers(segment: string): string {
	for (;;) {
		const before = segment;
		segment = segment.replace(/^(?:sudo|env)(?:\s+-{1,2}[A-Za-z][\w-]*(?:=\S+)?)*\s+/, "");
		segment = segment.replace(/^env\s+-u\s+\S+\s+/, "");
		segment = segment.replace(/^time(?:\s+-p)?\s+/, "");
		segment = segment.replace(/^nice(?:\s+(?:-n\s*)?-?\d+)?\s+/, "");
		if (/^timeout\s+/i.test(segment)) {
			const tokens = segment.trim().split(/\s+/);
			tokens.shift();
			while (tokens.length > 0 && tokens[0]!.startsWith("-")) {
				const flag = tokens.shift()!;
				if (!flag.includes("=") && /^(?:-k|-s|--kill-after|--signal)$/.test(flag) && tokens.length > 0) {
					tokens.shift();
				}
			}
			if (tokens.length > 0 && /^[0-9]+(?:\.[0-9]+)?[smhd]?$/i.test(tokens[0]!)) tokens.shift();
			segment = tokens.join(" ");
		}
		segment = segment.replace(
			/^(?:uv|poetry|pipenv|pdm|hatch)\s+run\s+(?:--?[A-Za-z0-9_.-]+(?:=\S+)?\s+)*/i,
			"",
		);
		segment = segment.replace(/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+/, "");
		if (segment === before) return segment;
	}
}

function isVerifySegment(tokens: readonly string[]): boolean {
	const head = tokens[0]?.toLowerCase();
	if (!head) return false;
	const rest = tokens.slice(1);

	// npx / bunx / pnpx [flags] <tool>
	if (head === "npx" || head === "bunx" || head === "pnpx") {
		let i = 0;
		while (i < rest.length && rest[i]!.startsWith("-")) {
			i += NPX_VALUE_FLAGS.has(rest[i]!) ? 2 : 1;
		}
		return isToolToken(rest[i]);
	}

	// npm / pnpm / yarn / bun [flags] [workspace <name>] (run|run-script|exec|dlx)? <script|tool>
	if (head === "npm" || head === "pnpm" || head === "yarn" || head === "bun") {
		let i = 0;
		for (;;) {
			const token = rest[i];
			if (token === undefined) return false;
			if (token.startsWith("-")) {
				i += PM_VALUE_FLAGS.has(token) && !token.includes("=") ? 2 : 1;
				continue;
			}
			if (token === "workspace") {
				i += 2;
				continue;
			}
			break;
		}
		const sub = rest[i]!.toLowerCase();
		if (sub === "run" || sub === "run-script") {
			let j = i + 1;
			while (j < rest.length && rest[j]!.startsWith("-")) j += 1;
			return VERIFY_SCRIPTS.has((rest[j] ?? "").toLowerCase());
		}
		if (sub === "exec" || sub === "dlx" || sub === "x") {
			let j = i + 1;
			while (j < rest.length && rest[j]!.startsWith("-")) j += 1;
			return isToolToken(rest[j]);
		}
		return VERIFY_SCRIPTS.has(sub) || isToolToken(sub);
	}

	if (isToolToken(head)) return true;
	if (/^python3?$/.test(head)) {
		return rest[0] === "-m" && /^(?:pytest|unittest|tox|mypy)$/.test(rest[1] ?? "");
	}
	const sub = rest[0]?.toLowerCase() ?? "";
	if (head === "go") return sub === "test" || sub === "vet";
	if (head === "cargo") return /^(?:test|build|clippy|check|nextest)$/.test(sub);
	if (head === "make") return /^(?:test|check|lint|ci)$/.test(sub);
	if (head === "node") return rest.includes("--test");
	if (head === "deno") return /^(?:test|check|lint)$/.test(sub);
	if (head === "tox" || head === "nox") return true;
	if (/^(?:\.\/)?(?:mvnw?|gradlew?)$/.test(head)) {
		return rest.some((token) => /^(?:test|verify|check|build|integrationtest)$/i.test(token));
	}
	return false;
}

/** Split on `&&` `||` `;` `|` and newlines outside single/double quotes. */
function splitShellSegments(command: string): string[] {
	const segments: string[] = [];
	let current = "";
	let quote: string | undefined;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		if (quote) {
			current += ch;
			if (ch === quote) quote = undefined;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			current += ch;
			continue;
		}
		if (ch === ";" || ch === "|" || ch === "&" || ch === "\n" || ch === "\r") {
			// `&` alone (background) and `&&` both end a segment; `2>&1` keeps going.
			if (ch === "&" && (command[i - 1] === ">" || command[i + 1] === ">")) {
				current += ch;
				continue;
			}
			segments.push(current);
			current = "";
			if ((ch === "&" || ch === "|") && command[i + 1] === ch) i += 1;
			continue;
		}
		current += ch;
	}
	segments.push(current);
	return segments;
}

function isVerifyCommandAt(command: string, depth: number): boolean {
	if (!command) return false;
	const segments = splitShellSegments(command);
	for (const raw of segments) {
		const segment = stripVerifyWrappers(raw.trim());
		// `bash -c '…'` / `sh -c "…"`: inspect the inner script.
		const inner = /^(?:ba|z)?sh\s+(?:-\w*c\w*)\s+(['"])([\s\S]*)\1\s*$/.exec(segment);
		if (inner && depth < MAX_VERIFY_DEPTH) {
			if (isVerifyCommandAt(inner[2]!, depth + 1)) return true;
			continue;
		}
		if (isVerifySegment(segment.split(/\s+/).filter(Boolean))) return true;
	}
	return false;
}

export function isVerifyCommand(command: string): boolean {
	return isVerifyCommandAt(command, 0);
}

const DEBUG_RE =
	/\b(debug|debugging|fix|traceback|stack\s*trace|exception|regression|not\s+working|broken|crash|segfault)\b|报错|崩溃|失败|挂了|修 bug|定位/;

const ARCH_RE =
	/\b(architect(?:ure|ing)?|system\s+design|design\s+(?:doc|a|the)|migration\s+plan|rfc)\b|架构|系统设计|技术方案|方案设计/;

const MULTI_RE =
	/\b(multi[-_\s]?file|across\s+files|several\s+files|refactor|rename\s+across|codebase[-_\s]?wide)\b|跨文件|多个文件|重构|全仓/;

const EDIT_RE =
	/\b(edit|fix|implement|add|change|update|write|patch|create\s+file|modify)\b|修改|实现|添加|更新|写入|修复/;

/** Pure heuristic intent from user text + recent tool names / bash commands. */
export function heuristicIntent(
	userText: string,
	previousTools: readonly string[] = [],
	previousBashCommands: readonly string[] = [],
): { intent: FusionIntents; verifiable: boolean; detail: string } {
	const text = userText.trim();
	const lower = text.toLowerCase();
	// F3/F4: verifiable iff user text matches VERIFY_RE or a previous bash
	// *command* actually runs a verifier (anchored at a command segment start).
	// Bare "bash" tool name no longer counts; grep/rg mentions never count.
	const verifiable =
		VERIFY_RE.test(lower) ||
		previousBashCommands.some((command) => isVerifyCommand(command)) ||
		previousTools.some((entry) => entry.includes(" ") && isVerifyCommand(entry));

	if (!text) {
		return { intent: "chat", verifiable, detail: "empty → chat" };
	}
	// ARCH/MULTI take priority over a bare "fix" (which also appears in DEBUG_RE).
	if (ARCH_RE.test(lower)) {
		return { intent: "architecture", verifiable, detail: "keyword → architecture" };
	}
	if (MULTI_RE.test(lower)) {
		return { intent: "multi_file", verifiable, detail: "keyword → multi_file" };
	}
	if (DEBUG_RE.test(lower)) {
		return { intent: "debug", verifiable, detail: "keyword → debug" };
	}
	if (EDIT_RE.test(lower) || previousTools.some((name) => name === "edit" || name === "write")) {
		return { intent: "edit", verifiable, detail: "keyword/tools → edit" };
	}
	return { intent: "chat", verifiable, detail: "default → chat" };
}

export function buildClassifierContext(
	userText: string,
	previousTools: readonly string[],
	extra?: {
		previousBashCommands?: readonly string[];
		recentUserMessages?: readonly string[];
		editedFiles?: number;
		consecutiveFailures?: number;
	},
) {
	return {
		state: {
			prompt: userText.slice(0, USER_TEXT_LIMIT),
			previousTools: [...previousTools],
			previousBashCommands: [...(extra?.previousBashCommands ?? [])],
			recentUserMessages: [...(extra?.recentUserMessages ?? [])],
			editedFiles: extra?.editedFiles ?? 0,
			consecutiveFailures: extra?.consecutiveFailures ?? 0,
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
	confidence?: number;
} | undefined {
	if (result.stopReason !== "stop") return undefined;
	const intentAnswer = result.answers.intent;
	if (!intentAnswer || intentAnswer.type !== "choice") return undefined;
	const choice = intentAnswer.choice;
	if (!(INTENT_LABELS as readonly string[]).includes(choice)) return undefined;

	const verifiableAnswer = result.answers.verifiable;
	const verifiable =
		verifiableAnswer?.type === "bool" ? verifiableAnswer.probability >= 0.5 : false;
	// ClassifierResult choice answers carry confidence/probabilities at runtime (pi-ai types).
	const choiceAnswer = intentAnswer as unknown as { confidence?: unknown; probabilities?: Record<string, unknown> };
	const confidence =
		typeof choiceAnswer.confidence === "number"
			? choiceAnswer.confidence
			: typeof choiceAnswer.probabilities?.[choice] === "number"
				? (choiceAnswer.probabilities[choice] as number)
				: undefined;
	return { intent: choice as FusionIntents, verifiable, confidence };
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
	const startedAt = Date.now();
	const userText = lastRealUserText(options.messages);
	const previousTools = previousTurnToolNames(options.messages);
	const previousBashCommands = previousTurnBashCommands(options.messages);
	const failureCount = countConsecutiveFailures(options.messages, options.branch);
	const consecutiveFailures = failureCount >= 2;
	const contextUserMessages = options.config.classifier.contextUserMessages;

	const finish = (base: Omit<IntentClassification, "consecutiveFailures" | "elapsedMs">): IntentClassification => {
		const elapsedMs = Date.now() - startedAt;
		if (!consecutiveFailures) {
			return { ...base, elapsedMs, consecutiveFailures: false };
		}
		return {
			intent: "debug",
			verifiable: base.verifiable,
			confidence: base.confidence,
			source: base.source,
			detail: `${base.detail}; consecutive-failures → debug`,
			elapsedMs,
			consecutiveFailures: true,
		};
	};

	const heuristic = heuristicIntent(userText, previousTools, previousBashCommands);
	// F10: weak heuristic default (chat) conflicting with previous intent keeps previous.
	const heuristicResult = (): IntentClassification => {
		if (
			options.previousIntent &&
			options.previousIntent !== "chat" &&
			heuristic.intent === "chat" &&
			heuristic.detail.startsWith("default")
		) {
			return finish({
				intent: options.previousIntent,
				verifiable: options.previousVerifiable ?? heuristic.verifiable,
				source: "heuristic",
				detail: `heuristic weak → keep previous ${options.previousIntent}`,
			});
		}
		return finish({
			intent: heuristic.intent,
			verifiable: heuristic.verifiable,
			source: "heuristic",
			detail: `heuristic(${heuristic.detail})`,
		});
	};

	try {
		const resolved = await resolveRole(options.config, options.tier, "classifier", options.lookup);
		if (!resolved.ok || !options.modelRegistry) {
			return heuristicResult();
		}

		const model = resolved.resolved.model as ClassifierModel<ClassifierApi>;
		const timeoutMs = options.config.classifier.timeoutMs;
		const { signal, cleanup } = withTimeoutSignal(options.signal, timeoutMs);
		let result: ClassifierResult;
		try {
			result = await options.modelRegistry.classify(
				model,
				buildClassifierContext(userText, previousTools, {
					previousBashCommands,
					recentUserMessages: recentUserTexts(options.messages, contextUserMessages),
					editedFiles: countEditedFiles(options.messages),
					consecutiveFailures: failureCount,
				}),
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
			return heuristicResult();
		}

		// F10: low confidence (<0.5) keeps previous intent when available.
		if (
			options.previousIntent &&
			parsed.confidence !== undefined &&
			parsed.confidence < 0.5
		) {
			return finish({
				intent: options.previousIntent,
				verifiable: parsed.verifiable,
				confidence: parsed.confidence,
				source: "classifier",
				detail: `classifier low-confidence ${parsed.confidence.toFixed(2)} → keep previous ${options.previousIntent}`,
			});
		}

		return finish({
			intent: parsed.intent,
			verifiable: parsed.verifiable,
			confidence: parsed.confidence,
			source: "classifier",
			detail: `classifier → ${parsed.intent}${parsed.verifiable ? "+verifiable" : ""}`,
		});
	} catch {
		return heuristicResult();
	}
}

export { lastRealUserText } from "./markers.ts";
