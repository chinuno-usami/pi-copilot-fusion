import {
	VIRTUAL_MODEL_STATE_ENTRY,
	type SessionEntry,
	type VirtualModelStateData,
} from "@earendil-works/pi-coding-agent";

/** Provider id for all fusion/* virtual models. */
export const FUSION_PROVIDER = "fusion";

export type FusionPattern = "single" | "cascade" | "critique";
export type FusionPhase = "root" | "draft" | "escalate" | "revise";

/**
 * Router state persisted via route() → pi.virtual-model-state (SPEC §4.2).
 * Never store phase/pattern in module-level memory.
 */
export type FusionState = {
	pattern: FusionPattern;
	phase: FusionPhase;
	root?: { provider: string; id: string };
	/** Entry id (preferred) or short hash of this turn's real user message. */
	turnKey?: string;
	lastDecision?: string;
	/** Intent/verifiable written by route() on user turns (read-only elsewhere, F2/F3). */
	intent?: string;
	verifiable?: boolean;
	allowEscalation?: boolean;
	confidence?: number;
	/** Same-model retry count for the current failed model (F5, route()-written). */
	retryAttempts?: number;
	retryKey?: string;
};

function isFusionState(value: unknown): value is FusionState {
	if (!value || typeof value !== "object") return false;
	const state = value as Record<string, unknown>;
	const patterns = new Set(["single", "cascade", "critique"]);
	const phases = new Set(["root", "draft", "escalate", "revise"]);
	return (
		typeof state.pattern === "string" &&
		patterns.has(state.pattern) &&
		typeof state.phase === "string" &&
		phases.has(state.phase)
	);
}

/**
 * Read the latest fusion router state from a session branch.
 * Hooks other than route() must use this (SPEC §4.3a).
 */
export function readFusionState(branch: readonly SessionEntry[]): FusionState | undefined {
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type !== "custom") continue;
		if (entry.customType !== VIRTUAL_MODEL_STATE_ENTRY) continue;
		const data = entry.data as VirtualModelStateData<unknown> | undefined;
		if (!data || data.provider !== FUSION_PROVIDER) continue;
		if (isFusionState(data.state)) return data.state;
	}
	return undefined;
}

/** Deep-equality for FusionState; used so unchanged route() returns undefined state. */
export function fusionStateEqual(a: FusionState | undefined, b: FusionState | undefined): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return (
		a.intent === b.intent &&
		a.verifiable === b.verifiable &&
		a.allowEscalation === b.allowEscalation &&
		a.confidence === b.confidence &&
		a.retryAttempts === b.retryAttempts &&
		a.retryKey === b.retryKey &&
		a.pattern === b.pattern &&
		a.phase === b.phase &&
		a.turnKey === b.turnKey &&
		a.lastDecision === b.lastDecision &&
		a.root?.provider === b.root?.provider &&
		a.root?.id === b.root?.id
	);
}

/** Stable JSON for tests / debugging. */
export function serializeFusionState(state: FusionState): string {
	return JSON.stringify(state);
}
