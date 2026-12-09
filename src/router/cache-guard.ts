/**
 * Prompt-cache / cost guard (SPEC §4.6, cascade enable §4.4).
 * Pure functions over messages / branch / pricing / time — no module-level phase.
 */
import type { Message } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

/** Minimal cost rates (USD per million tokens, matching Model.cost). */
export type ModelCostRates = {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
};

export type CacheGuardModel = {
	provider: string;
	id: string;
	/** Catalog cost; missing or all-zero ⇒ unpriced (SPEC §4.6). */
	cost?: ModelCostRates;
	/** promptCache.short TTL in seconds when present. */
	promptCache?: { short?: number; long?: number };
};

export type ModelRef = { provider: string; id: string };

const CHARS_PER_TOKEN = 4;

function sameModel(a: ModelRef | undefined, b: ModelRef | undefined): boolean {
	if (!a || !b) return false;
	return a.provider === b.provider && a.id === b.id;
}

/** True when cost is missing or every rate is 0 (e.g. local / subscription proxies). */
export function isUnpriced(cost: ModelCostRates | undefined): boolean {
	if (!cost) return true;
	return cost.input === 0 && cost.output === 0 && cost.cacheRead === 0 && cost.cacheWrite === 0;
}

function messageCharLength(message: Message): number {
	if (!("content" in message)) return 0;
	const content = message.content;
	if (typeof content === "string") return content.length;
	if (!Array.isArray(content)) return 0;
	let n = 0;
	for (const block of content) {
		if (block.type === "text") n += block.text.length;
		else if (block.type === "thinking") n += block.thinking.length;
		else if (block.type === "toolCall") n += JSON.stringify(block.arguments ?? {}).length;
	}
	return n;
}

/**
 * Context token estimate: prefer latest assistant usage (input + cacheRead + cacheWrite);
 * else rough chars/4 (SPEC §4.6).
 */
export function estimateContextTokens(messages: readonly Message[]): number {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message?.role !== "assistant") continue;
		const usage = message.usage;
		if (usage && typeof usage.input === "number") {
			const cacheRead = typeof usage.cacheRead === "number" ? usage.cacheRead : 0;
			const cacheWrite = typeof usage.cacheWrite === "number" ? usage.cacheWrite : 0;
			return Math.max(0, usage.input + cacheRead + cacheWrite);
		}
	}
	let chars = 0;
	for (const message of messages) chars += messageCharLength(message);
	return Math.max(0, Math.ceil(chars / CHARS_PER_TOKEN));
}

type UsageLike = {
	cacheRead?: number;
	cacheWrite?: number;
};

/** Usage without cache fields ⇒ treat cache as cold (SPEC §4.6). */
export function usageLacksCacheFields(usage: UsageLike | undefined): boolean {
	if (!usage) return true;
	return typeof usage.cacheRead !== "number" && typeof usage.cacheWrite !== "number";
}

function parseEntryTimestampMs(timestamp: string | number | undefined): number | undefined {
	if (typeof timestamp === "number" && Number.isFinite(timestamp)) return timestamp;
	if (typeof timestamp === "string" && timestamp.length > 0) {
		const ms = Date.parse(timestamp);
		return Number.isFinite(ms) ? ms : undefined;
	}
	return undefined;
}

export type LastModelResponse = {
	timestampMs: number;
	usage?: UsageLike;
};

/**
 * Last assistant response for a physical model on the branch (or message list fallback).
 */
export function findLastModelResponse(
	model: ModelRef,
	options: {
		branch?: readonly SessionEntry[];
		messages?: readonly Message[];
	},
): LastModelResponse | undefined {
	if (options.branch) {
		for (let i = options.branch.length - 1; i >= 0; i--) {
			const entry = options.branch[i];
			if (entry?.type !== "message") continue;
			const message = entry.message;
			if (message.role !== "assistant") continue;
			if (message.provider !== model.provider || message.model !== model.id) continue;
			const fromMessage =
				typeof message.timestamp === "number" ? message.timestamp : undefined;
			const fromEntry = parseEntryTimestampMs(entry.timestamp);
			const timestampMs = fromMessage ?? fromEntry;
			if (timestampMs === undefined) continue;
			return {
				timestampMs,
				usage: "usage" in message ? (message.usage as UsageLike | undefined) : undefined,
			};
		}
	}
	if (options.messages) {
		for (let i = options.messages.length - 1; i >= 0; i--) {
			const message = options.messages[i];
			if (message?.role !== "assistant") continue;
			if (message.provider !== model.provider || message.model !== model.id) continue;
			if (typeof message.timestamp !== "number") continue;
			return { timestampMs: message.timestamp, usage: message.usage };
		}
	}
	return undefined;
}

export function resolveCacheTtlSeconds(
	model: CacheGuardModel | undefined,
	defaultTtlSeconds: number,
): number {
	const short = model?.promptCache?.short;
	if (typeof short === "number" && short > 0) return short;
	return defaultTtlSeconds > 0 ? defaultTtlSeconds : 300;
}

/**
 * Cache hot/cold for a model: last response age vs promptCache.short (default TTL).
 * No response, missing cache fields on usage, or expired ⇒ cold.
 */
export function isCacheHot(
	model: CacheGuardModel,
	options: {
		branch?: readonly SessionEntry[];
		messages?: readonly Message[];
		nowMs: number;
		defaultTtlSeconds: number;
	},
): boolean {
	const last = findLastModelResponse(model, options);
	if (!last) return false;
	if (usageLacksCacheFields(last.usage)) return false;
	const ttlSec = resolveCacheTtlSeconds(model, options.defaultTtlSeconds);
	return options.nowMs - last.timestampMs < ttlSec * 1000;
}

export type CascadeEnableInput = {
	/** Decision table (and capabilities) already chose cascade. */
	decisionAllowsCascade: boolean;
	contextTokens: number;
	maxContextTokens: number;
	currentRoot?: ModelRef;
	drafter: ModelRef;
	/** Escalation / heavy model whose warm cache makes cascade upgrades expensive. */
	heavy: CacheGuardModel;
	branch?: readonly SessionEntry[];
	messages?: readonly Message[];
	nowMs: number;
	defaultTtlSeconds: number;
};

export type CascadeEnableResult = {
	enable: boolean;
	reason: string;
};

/**
 * Cascade enable on user turns (SPEC §4.4): decision allows AND upgrade cost acceptable
 * (context < max OR current root is drafter OR heavy cache cold).
 */
export function shouldEnableCascade(input: CascadeEnableInput): CascadeEnableResult {
	if (!input.decisionAllowsCascade) {
		return { enable: false, reason: "decision disallows cascade" };
	}

	const underBudget = input.contextTokens < input.maxContextTokens;
	const rootIsDrafter = sameModel(input.currentRoot, input.drafter);
	const heavyCold = !isCacheHot(input.heavy, {
		branch: input.branch,
		messages: input.messages,
		nowMs: input.nowMs,
		defaultTtlSeconds: input.defaultTtlSeconds,
	});

	if (underBudget || rootIsDrafter || heavyCold) {
		const parts = [
			underBudget ? `ctx ${input.contextTokens}<${input.maxContextTokens}` : undefined,
			rootIsDrafter ? "root=drafter" : undefined,
			heavyCold ? "heavy cache cold" : undefined,
		].filter(Boolean);
		return { enable: true, reason: `cascade ok (${parts.join("; ")})` };
	}

	return {
		enable: false,
		reason: `cascade disabled: ctx ${input.contextTokens}≥${input.maxContextTokens}, root≠drafter, heavy cache hot`,
	};
}

/** Approximate USD cost for a token breakdown at catalog rates. */
export function estimateUsd(
	tokens: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number },
	cost: ModelCostRates,
): number {
	const m = 1_000_000;
	return (
		((tokens.input ?? 0) * cost.input +
			(tokens.output ?? 0) * cost.output +
			(tokens.cacheRead ?? 0) * cost.cacheRead +
			(tokens.cacheWrite ?? 0) * cost.cacheWrite) /
		m
	);
}

/**
 * Re-bill penalty when switching away from a warm cached root to a new model:
 * contextTokens × (new.cacheWrite − old.cacheRead) / 1e6 (floored at 0).
 */
export function estimateSwitchPenaltyUsd(
	contextTokens: number,
	from: ModelCostRates,
	to: ModelCostRates,
): number {
	const deltaPerM = to.cacheWrite - from.cacheRead;
	if (deltaPerM <= 0 || contextTokens <= 0) return 0;
	return (contextTokens * deltaPerM) / 1_000_000;
}

export type SwitchRootInput = {
	/** Preferred / resolved target root. */
	candidate: CacheGuardModel;
	/** Current physical root (from state.root or previous). */
	currentRoot?: CacheGuardModel;
	contextTokens: number;
	branch?: readonly SessionEntry[];
	messages?: readonly Message[];
	nowMs: number;
	defaultTtlSeconds: number;
	/**
	 * Optional projected USD savings from switching (e.g. cheaper output over a few turns).
	 * When omitted, switch only if current cache is cold / unpriced sticky rules allow.
	 */
	projectedGainUsd?: number;
	/** Safety margin on rebill (default 1.2). */
	rebillSafetyMargin?: number;
};

export type SwitchRootResult = {
	switch: boolean;
	reason: string;
};

/**
 * User-turn root switch guard (SPEC §4.6). Continuation should not call this.
 * Unpriced: never switch merely to chase cheaper rates; only when current cache cold or no current.
 */
export function shouldSwitchRoot(input: SwitchRootInput): SwitchRootResult {
	const { candidate, currentRoot } = input;
	if (!currentRoot) {
		return { switch: true, reason: "no current root" };
	}
	if (sameModel(currentRoot, candidate)) {
		return { switch: false, reason: "already on candidate" };
	}

	const currentHot = isCacheHot(currentRoot, {
		branch: input.branch,
		messages: input.messages,
		nowMs: input.nowMs,
		defaultTtlSeconds: input.defaultTtlSeconds,
	});

	if (isUnpriced(currentRoot.cost) || isUnpriced(candidate.cost)) {
		if (!currentHot) {
			return { switch: true, reason: "unpriced; current cache cold → allow switch" };
		}
		return {
			switch: false,
			reason: "unpriced; keep warm root (no dollar chase)",
		};
	}

	if (!currentHot) {
		return { switch: true, reason: "current cache cold → switch ok" };
	}

	const penalty = estimateSwitchPenaltyUsd(
		input.contextTokens,
		currentRoot.cost!,
		candidate.cost!,
	);
	const margin = input.rebillSafetyMargin ?? 1.2;
	const gain = input.projectedGainUsd ?? 0;
	if (gain > penalty * margin) {
		return {
			switch: true,
			reason: `gain $${gain.toFixed(4)} > penalty $${penalty.toFixed(4)}×${margin}`,
		};
	}
	return {
		switch: false,
		reason: `keep warm root (gain $${gain.toFixed(4)} ≤ penalty $${penalty.toFixed(4)}×${margin})`,
	};
}

/**
 * Replay helper: cost of serving `contextTokens` as a full cold prompt on a model
 * (all tokens billed as input, optional output).
 */
export function estimateColdPromptUsd(
	model: CacheGuardModel,
	contextTokens: number,
	outputTokens = 0,
): number {
	if (!model.cost || isUnpriced(model.cost)) return 0;
	return estimateUsd({ input: contextTokens, output: outputTokens }, model.cost);
}

/**
 * Replay helper: warm continuation — mostly cacheRead + small input/output.
 */
export function estimateWarmPromptUsd(
	model: CacheGuardModel,
	cacheReadTokens: number,
	freshInputTokens: number,
	outputTokens: number,
): number {
	if (!model.cost || isUnpriced(model.cost)) return 0;
	return estimateUsd(
		{ input: freshInputTokens, output: outputTokens, cacheRead: cacheReadTokens },
		model.cost,
	);
}
