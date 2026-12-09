/**
 * Single pattern: sticky root via `route()` only (SPEC §4 / M1).
 * No sidecar, no phase machine — Cascade/Critique degrade here on failure.
 */
import type { FusionPatterns } from "../config/schema.ts";

export const SINGLE_PATTERN = "single" as const satisfies FusionPatterns;

/** Human-readable degrade note when a richer pattern cannot run. */
export function degradeToSingleNote(from: FusionPatterns | string, reason: string): string {
	return `${from} unavailable → ${SINGLE_PATTERN}: ${reason}`;
}

/**
 * Single has no event hooks: routing + sticky continuation cover the pattern.
 * Exported so callers can assert the workflow module is the intentional no-op
 * surface (not an empty stub file).
 */
export function createSingleHandlers(): {
	readonly pattern: typeof SINGLE_PATTERN;
	readonly hooks: readonly [];
} {
	return { pattern: SINGLE_PATTERN, hooks: [] };
}
