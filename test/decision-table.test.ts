import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadFusionConfig } from "../src/config/load.ts";
import {
	capPatternToTier,
	findDecisionRow,
	resolvePattern,
} from "../src/router/decision-table.ts";

const packageRoot = join(fileURLToPath(new URL("..", import.meta.url)));

describe("decision-table (M2)", () => {
	const { config } = loadFusionConfig({ packageRoot, agentDir: mkdtempSync(join(tmpdir(), "fusion-test-agent-")), isProjectTrusted: false });

	it("maps chat → single and edit → cascade on standard", () => {
		expect(resolvePattern(config, { tier: "standard", intent: "chat" })).toMatchObject({
			pattern: "single",
			allowEscalation: false,
		});
		expect(resolvePattern(config, { tier: "standard", intent: "edit" })).toMatchObject({
			pattern: "cascade",
			allowEscalation: true,
		});
	});

	it("maps hard intents to critique on high/max, cascade on standard", () => {
		expect(resolvePattern(config, { tier: "standard", intent: "architecture" }).pattern).toBe(
			"cascade",
		);
		expect(resolvePattern(config, { tier: "high", intent: "architecture" }).pattern).toBe(
			"critique",
		);
		expect(resolvePattern(config, { tier: "max", intent: "debug" }).pattern).toBe("critique");
	});

	it("caps critique to cascade when tier disallows critique", () => {
		const capped = capPatternToTier(config, "standard", "critique");
		expect(capped).toEqual({ pattern: "cascade", note: "critique not allowed on tier → cascade" });
	});

	it("prefers verifiable-exact rows when present, else wildcard", () => {
		const table = [
			{
				tier: "standard" as const,
				intent: "edit" as const,
				verifiable: true,
				pattern: "single" as const,
				allowEscalation: false,
			},
			{
				tier: "standard" as const,
				intent: "edit" as const,
				pattern: "cascade" as const,
				allowEscalation: true,
			},
		];
		const exact = findDecisionRow(table, { tier: "standard", intent: "edit", verifiable: true });
		expect(exact?.pattern).toBe("single");
		const wild = findDecisionRow(table, {
			tier: "standard",
			intent: "edit",
			verifiable: false,
		});
		expect(wild?.pattern).toBe("cascade");
		expect(wild?.verifiable).toBeUndefined();
	});

	it("does not match a row requiring the opposite verifiable value", () => {
		const table = [
			{
				tier: "standard" as const,
				intent: "edit" as const,
				verifiable: true,
				pattern: "cascade" as const,
				allowEscalation: true,
			},
		];
		expect(findDecisionRow(table, { tier: "standard", intent: "edit", verifiable: false })).toBeUndefined();
		expect(findDecisionRow(table, { tier: "standard", intent: "edit" })?.verifiable).toBe(true);
	});
});
