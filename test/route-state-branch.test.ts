import { describe, expect, it } from "vitest";
import { VIRTUAL_MODEL_STATE_ENTRY, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { FUSION_PROVIDER, fusionStateEqual, readFusionState, type FusionState } from "../src/router/state.ts";

function customState(
	id: string,
	provider: string,
	modelId: string,
	state: FusionState,
	parentId: string | null = null,
): SessionEntry {
	return {
		type: "custom",
		id,
		parentId,
		timestamp: "2026-01-01T00:00:00.000Z",
		customType: VIRTUAL_MODEL_STATE_ENTRY,
		data: { provider, modelId, state },
	};
}

describe("readFusionState from branch", () => {
	const stateA: FusionState = {
		pattern: "single",
		phase: "root",
		root: { provider: "kiro", id: "sonnet" },
		turnKey: "turn-a",
	};
	const stateB: FusionState = {
		pattern: "cascade",
		phase: "draft",
		root: { provider: "kiro", id: "haiku" },
		turnKey: "turn-b",
	};

	it("returns the latest fusion pi.virtual-model-state on a branch", () => {
		const branch: SessionEntry[] = [
			customState("s1", FUSION_PROVIDER, "standard", stateA),
			{
				type: "message",
				id: "m1",
				parentId: "s1",
				timestamp: "2026-01-01T00:00:01.000Z",
				message: { role: "user", content: "hi", timestamp: 1 } as never,
			},
			customState("s2", FUSION_PROVIDER, "standard", stateB, "m1"),
		];
		expect(readFusionState(branch)).toEqual(stateB);
	});

	it("ignores non-fusion providers and reads each branch independently", () => {
		const other: SessionEntry[] = [
			customState("o1", "jev", "auto", stateA),
			customState("o2", FUSION_PROVIDER, "high", stateB, "o1"),
		];
		expect(readFusionState(other)).toEqual(stateB);

		const forkA: SessionEntry[] = [customState("a1", FUSION_PROVIDER, "max", stateA)];
		const forkB: SessionEntry[] = [customState("b1", FUSION_PROVIDER, "max", stateB)];
		expect(readFusionState(forkA)).toEqual(stateA);
		expect(readFusionState(forkB)).toEqual(stateB);
		expect(fusionStateEqual(stateA, stateB)).toBe(false);
		expect(fusionStateEqual(stateA, { ...stateA })).toBe(true);
	});

	it("returns undefined when no fusion state exists", () => {
		expect(readFusionState([])).toBeUndefined();
		expect(
			readFusionState([
				customState("x", "other", "auto", stateA),
				{
					type: "custom",
					id: "y",
					parentId: "x",
					timestamp: "2026-01-01T00:00:00.000Z",
					customType: "fusion-escalate",
					data: { turnKey: "t" },
				},
			]),
		).toBeUndefined();
	});
});
