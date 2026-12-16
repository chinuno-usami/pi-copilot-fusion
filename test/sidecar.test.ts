import { describe, expect, it } from "vitest";
import { sidecarClassifyBool } from "../src/sidecar/client.ts";

describe("sidecar usage accounting", () => {
	it("keeps a successful judge result when appendUsage throws", async () => {
		const registry = {
			classify: async () => ({
				provider: "p",
				model: "m",
				usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: "stop",
				answers: { pass: { type: "bool", probability: 0.9 } },
			}),
			streamSimple: () => ({
				result: async () => {
					throw new Error("unused");
				},
			}),
		};
		const result = await sidecarClassifyBool({
			modelRegistry: registry as never,
			appendUsage: () => {
				throw new Error("ledger down");
			},
			model: { provider: "p", id: "m", type: "classifier" } as never,
			prompt: "x",
			timeoutMs: 1000,
			passProbability: 0.5,
		});
		expect(result?.pass).toBe(true);
	});
});
