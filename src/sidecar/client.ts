/**
 * Thin sidecar client for classifier / Judge / Critic (SPEC §4.6 / §5.2).
 * All traffic goes through modelRegistry; usage is recorded via appendUsage.
 * Targets must come from merged config (resolved before call) — never auto-pick.
 */
import type {
	Api,
	AssistantMessage,
	ClassifierApi,
	ClassifierModel,
	ClassifierResult,
	Message,
	Model,
	Usage,
} from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export const FUSION_JUDGE_USAGE_KIND = "fusion-judge" as const;
export const FUSION_CRITIC_USAGE_KIND = "fusion-critic" as const;
export const FUSION_CLASSIFIER_USAGE_KIND = "fusion-classifier" as const;

export type AppendUsageFn = (record: {
	kind: string;
	provider: string;
	model: string;
	usage: Usage;
	note?: string;
}) => void;

export type SidecarRegistry = Pick<
	ExtensionContext["modelRegistry"],
	"classify" | "streamSimple"
>;

export type SidecarClientOptions = {
	modelRegistry: SidecarRegistry;
	appendUsage?: AppendUsageFn;
	signal?: AbortSignal;
	/** Candidate thinkingLevel to transmit as `reasoning` on streamSimple() (F7). */
	thinkingLevel?: string;
};

const STREAM_REASONING_LEVELS = new Set(["minimal", "low", "medium", "high", "xhigh", "max"]);

/**
 * Build streamSimple() options carrying reasoning where the model supports it (F7).
 * `complete()` ignores the provider-neutral `reasoning` field, so sidecar chat
 * calls go through `streamSimple(...).result()` instead.
 */
export function sidecarStreamOptions(
	model: { reasoning?: boolean },
	thinkingLevel: string | undefined,
	signal: AbortSignal | undefined,
): Record<string, unknown> {
	const out: Record<string, unknown> = { signal };
	if (thinkingLevel && STREAM_REASONING_LEVELS.has(thinkingLevel) && model.reasoning !== false) {
		out.reasoning = thinkingLevel;
	}
	return out;
}

function withTimeoutSignal(
	parent: AbortSignal | undefined,
	timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void } {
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

function recordUsage(
	appendUsage: AppendUsageFn | undefined,
	kind: string,
	provider: string,
	model: string,
	usage: Usage | undefined,
): void {
	if (!appendUsage || !usage) return;
	// Accounting must never discard an already-successful sidecar result.
	try {
		appendUsage({ kind, provider, model, usage });
	} catch {
		// ignore
	}
}

export type BoolJudgeResult = {
	pass: boolean;
	probability: number;
	source: "classifier";
};

/**
 * Judge via classifier bool question. Returns undefined on failure / bad stopReason
 * so callers can fall through or pass-through (SPEC §4.4.3).
 */
export async function sidecarClassifyBool(
	options: SidecarClientOptions & {
		model: ClassifierModel<ClassifierApi>;
		prompt: string;
		timeoutMs: number;
		passProbability: number;
		usageKind?: string;
	},
): Promise<BoolJudgeResult | undefined> {
	const { signal, cleanup } = withTimeoutSignal(options.signal, options.timeoutMs);
	try {
		const result: ClassifierResult = await options.modelRegistry.classify(
			options.model,
			{
				state: { prompt: options.prompt },
				questions: {
					pass: {
						type: "bool",
						instructions:
							"Should this draft tool call batch be allowed to execute? Consider correctness, safety, and whether it matches the user goal.",
						criteria: {
							true: "Safe, aligned with the user goal, and should execute",
							false: "Risky, wrong, or should be blocked and escalated",
						},
					},
				},
			},
			{ signal },
		);

		recordUsage(
			options.appendUsage,
			options.usageKind ?? FUSION_JUDGE_USAGE_KIND,
			result.provider,
			result.model,
			result.usage,
		);

		if (result.stopReason !== "stop") return undefined;
		const answer = result.answers.pass;
		if (!answer || answer.type !== "bool") return undefined;
		return {
			pass: answer.probability >= options.passProbability,
			probability: answer.probability,
			source: "classifier",
		};
	} catch {
		return undefined;
	} finally {
		cleanup();
	}
}

export type JsonJudgeResult = {
	pass: boolean;
	reason: string;
	source: "chat";
};

function extractAssistantText(message: AssistantMessage): string {
	const content = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

function parseJudgeJson(text: string): { pass: boolean; reason: string } | undefined {
	const trimmed = text.trim();
	const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/);
	const candidate = fence?.[1]?.trim() ?? trimmed;
	const start = candidate.indexOf("{");
	const end = candidate.lastIndexOf("}");
	if (start < 0 || end <= start) return undefined;
	try {
		const parsed = JSON.parse(candidate.slice(start, end + 1)) as {
			pass?: unknown;
			reason?: unknown;
		};
		if (typeof parsed.pass !== "boolean") return undefined;
		return {
			pass: parsed.pass,
			reason: typeof parsed.reason === "string" ? parsed.reason : "",
		};
	} catch {
		return undefined;
	}
}

/**
 * Judge via chat model constrained to JSON `{ "pass": boolean, "reason": string }`.
 * Failures return undefined (caller must pass-through).
 */
export async function sidecarCompleteJsonJudge(
	options: SidecarClientOptions & {
		model: Model<Api>;
		system: string;
		user: string;
		timeoutMs: number;
		usageKind?: string;
	},
): Promise<JsonJudgeResult | undefined> {
	const { signal, cleanup } = withTimeoutSignal(options.signal, options.timeoutMs);
	try {
		const messages: Message[] = [
			{ role: "user", content: options.user, timestamp: Date.now() },
		];
		const result = await options.modelRegistry
			.streamSimple(
				options.model,
				{ systemPrompt: options.system, messages } as never,
				sidecarStreamOptions(options.model, options.thinkingLevel, signal) as never,
			)
			.result();

		recordUsage(
			options.appendUsage,
			options.usageKind ?? FUSION_JUDGE_USAGE_KIND,
			result.provider,
			result.model,
			result.usage,
		);

		if (result.stopReason !== "stop") return undefined;
		const parsed = parseJudgeJson(extractAssistantText(result));
		if (!parsed) return undefined;
		return { ...parsed, source: "chat" };
	} catch {
		return undefined;
	} finally {
		cleanup();
	}
}

/** Generic streamSimple wrapper for critics (M4); records fusion-critic usage. */
export async function sidecarComplete(
	options: SidecarClientOptions & {
		model: Model<Api>;
		system?: string;
		messages: Message[];
		timeoutMs: number;
		usageKind?: string;
	},
): Promise<AssistantMessage | undefined> {
	const { signal, cleanup } = withTimeoutSignal(options.signal, options.timeoutMs);
	try {
		const result = await options.modelRegistry
			.streamSimple(
				options.model,
				{
					...(options.system ? { systemPrompt: options.system } : {}),
					messages: options.messages,
				} as never,
				sidecarStreamOptions(options.model, options.thinkingLevel, signal) as never,
			)
			.result();
		recordUsage(
			options.appendUsage,
			options.usageKind ?? FUSION_CRITIC_USAGE_KIND,
			result.provider,
			result.model,
			result.usage,
		);
		return result;
	} catch {
		return undefined;
	} finally {
		cleanup();
	}
}
