/**
 * Fusion text markers and "this turn" boundary helpers (SPEC §4.3a / §4.4).
 * All turn-scoped judgments share these helpers — do not reimplement elsewhere.
 */
import type { Message } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

/** Blocked tool-result / reason prefix when Judge rejects a draft batch. */
export const FUSION_REJECTED_PREFIX = "[fusion:rejected]";

/** Critique custom_message body prefix (M4). */
export const FUSION_CRITIQUE_PREFIX = "<fusion-critique>";

/** Custom entry written on turn_end to signal Cascade escalation. */
export const FUSION_ESCALATE_CUSTOM_TYPE = "fusion-escalate";

/** Custom message type for Critique feedback (M4). */
export const FUSION_CRITIQUE_CUSTOM_TYPE = "fusion-critique";

export type FusionEscalateData = {
	turnKey: string;
	reason: string;
};

/** Custom entry written by route() on each classified user turn (F11). */
export const FUSION_DECISION_CUSTOM_TYPE = "fusion-decision";

/** Custom entry recording a failed candidate attempt (F5 cooling derivation). */
export const FUSION_RETRY_CUSTOM_TYPE = "fusion-retry";

export type FusionDecisionData = {
	turnKey: string;
	intent: string;
	verifiable: boolean;
	confidence?: number;
	pattern: string;
	root?: { provider: string; id: string };
	drafter?: { provider: string; id: string };
	contextTokens: number;
	cacheHot: boolean;
	escalate: boolean;
	critique: boolean;
	classifierElapsedMs?: number;
	source?: string;
};

export type FusionRetryData = {
	provider: string;
	id: string;
	failedAtMs: number;
	errorKind?: string;
};

export function messageText(message: Message): string {
	const content = "content" in message ? message.content : "";
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

/** True when user/custom text is a fusion control marker, not a real user turn. */
export function isFusionMarkerText(text: string): boolean {
	return text.startsWith(FUSION_REJECTED_PREFIX) || text.startsWith(FUSION_CRITIQUE_PREFIX);
}

/**
 * Last real user message text: last `role:"user"` whose body does not start with
 * any fusion marker (SPEC §4.3a.5).
 */
export function lastRealUserText(messages: readonly Message[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message.role !== "user") continue;
		const text = messageText(message);
		if (isFusionMarkerText(text)) continue;
		return text;
	}
	return "";
}

/** Short FNV-1a hex hash for turnKey fallback when branch entry id is unavailable. */
export function shortHash(text: string): string {
	let hash = 2166136261;
	for (let i = 0; i < text.length; i++) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 16777619);
	}
	return `t${(hash >>> 0).toString(16)}`;
}

/**
 * turnKey = branch entry id of this turn's real user message, else short hash of its text (SPEC §4.4.9).
 */
export function resolveTurnKey(
	messages: readonly Message[],
	branch: readonly SessionEntry[] | undefined,
): string {
	if (branch) {
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i];
			if (entry.type !== "message") continue;
			const message = entry.message;
			if (message.role !== "user") continue;
			const text = messageText(message as Message);
			if (isFusionMarkerText(text)) continue;
			return entry.id;
		}
	}
	return shortHash(lastRealUserText(messages));
}

/** Index of the last real user message in `messages`, or -1. */
export function lastRealUserIndex(messages: readonly Message[]): number {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message.role !== "user") continue;
		if (isFusionMarkerText(messageText(message))) continue;
		return i;
	}
	return -1;
}

/**
 * Messages belonging to the current real-user turn: after the last real user
 * message through the end of the array.
 */
export function currentTurnMessages(messages: readonly Message[]): readonly Message[] {
	const start = lastRealUserIndex(messages);
	if (start < 0) return [];
	return messages.slice(start);
}

/** True when this turn's messages still contain a rejected draft marker (route fallback). */
export function turnHasRejectedMarker(messages: readonly Message[]): boolean {
	const start = lastRealUserIndex(messages);
	// Include marker-only tails (no real user) so the §4.4.7.3 fallback still fires.
	const slice = start < 0 ? messages : messages.slice(start);
	for (const message of slice) {
		if (message.role === "user" || message.role === "toolResult") {
			const text =
				message.role === "toolResult"
					? toolResultText(message)
					: messageText(message);
			if (startsWithRejectedPrefix(text)) return true;
		}
	}
	return false;
}

function toolResultText(message: Message): string {
	if (!("content" in message)) return "";
	const content = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

/** Find the latest fusion-escalate custom entry for a turnKey on the branch. */
export function findEscalateEntry(
	branch: readonly SessionEntry[],
	turnKey: string,
): { entryId: string; data: FusionEscalateData } | undefined {
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type !== "custom") continue;
		if (entry.customType !== FUSION_ESCALATE_CUSTOM_TYPE) continue;
		const data = entry.data as FusionEscalateData | undefined;
		if (!data || data.turnKey !== turnKey) continue;
		return { entryId: entry.id, data };
	}
	return undefined;
}

/** True when a tool result / block reason indicates Judge rejection. */
export function isRejectedReason(text: string | undefined): boolean {
	return typeof text === "string" && startsWithRejectedPrefix(text);
}

/**
 * Prefix-only match. Substring matching would misfire when a tool result merely
 * contains the marker text (e.g. read/grep of this repo), hiding legitimate
 * results and making the model repeat the same call.
 */
export function startsWithRejectedPrefix(text: string): boolean {
	return text.trimStart().startsWith(FUSION_REJECTED_PREFIX);
}

/** Format a block reason for tool_call (SPEC §4.4.5). */
export function rejectedReason(brief: string): string {
	const clean = brief.replace(/\s+/g, " ").trim().slice(0, 200);
	return `${FUSION_REJECTED_PREFIX} ${clean || "draft rejected"}`;
}

/** True when text is a Critique feedback body (SPEC §4.5.5). */
export function isCritiqueMarkerText(text: string): boolean {
	return text.startsWith(FUSION_CRITIQUE_PREFIX);
}

/**
 * True when the current real-user turn already contains a fusion-critique
 * custom_message on the branch (auto-inject guard, SPEC §4.5.6).
 * `turnKey` is preferably the user message entry id; when missing, scan from
 * the last real user message.
 */
export function turnAlreadyHasCritique(
	branch: readonly SessionEntry[],
	turnKey: string | undefined,
	proposedEntries?: readonly { type: string; customType?: string }[],
): boolean {
	if (
		proposedEntries?.some(
			(entry) =>
				entry.type === "custom_message" && entry.customType === FUSION_CRITIQUE_CUSTOM_TYPE,
		)
	) {
		return true;
	}

	let start = -1;
	if (turnKey) {
		for (let i = 0; i < branch.length; i++) {
			if (branch[i]?.id === turnKey) {
				start = i;
				break;
			}
		}
	}
	if (start < 0) {
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i];
			if (entry?.type !== "message") continue;
			const message = entry.message;
			if (message.role !== "user") continue;
			const text = messageText(message as Message);
			if (isFusionMarkerText(text)) continue;
			start = i;
			break;
		}
	}
	const slice = start >= 0 ? branch.slice(start) : branch;
	for (const entry of slice) {
		if (entry.type === "custom_message" && entry.customType === FUSION_CRITIQUE_CUSTOM_TYPE) {
			return true;
		}
		if (entry.type === "message" && entry.message.role === "user") {
			if (isCritiqueMarkerText(messageText(entry.message as Message))) return true;
		}
	}
	return false;
}

/** True when this turn's messages already include a Critique marker (route revise signal). */
export function turnHasCritiqueMarker(messages: readonly Message[]): boolean {
	const start = lastRealUserIndex(messages);
	const slice = start < 0 ? messages : messages.slice(start);
	for (const message of slice) {
		if (message.role !== "user") continue;
		if (isCritiqueMarkerText(messageText(message))) return true;
	}
	return false;
}
