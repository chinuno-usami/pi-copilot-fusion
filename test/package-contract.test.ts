import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	FUSION_COMMAND_ARGS,
	fusionArgumentCompletions,
	parseFusionArg,
} from "../src/ui/commands.ts";
import { formatConfigLayer, loadFusionConfig, resolveRoleConfigLayer } from "../src/config/load.ts";

const root = fileURLToPath(new URL("..", import.meta.url));

function listSources(dir: string): string[] {
	return readdirSync(dir).flatMap((name) => {
		const path = join(dir, name);
		if (statSync(path).isDirectory()) return listSources(path);
		return path.endsWith(".ts") ? [path] : [];
	});
}

describe("package-contract (M1c+M2)", () => {
	it("keeps M1/M2 required sources and only allows setModel in ui/commands.ts", () => {
		const required = [
			"src/index.ts",
			"src/config/schema.ts",
			"src/config/load.ts",
			"src/router/availability.ts",
			"src/router/state.ts",
			"src/router/route.ts",
			"src/router/classifier.ts",
			"src/router/decision-table.ts",
			"src/ui/commands.ts",
			"config/default-policies.json",
			"config/fusion.example.json",
		];
		for (const file of required) {
			expect(existsSync(join(root, file)), file).toBe(true);
		}

		const index = readFileSync(join(root, "src/index.ts"), "utf8");
		expect(index).toContain("registerVirtualModel");
		expect(index).toContain("registerFusionCommands");
		expect(index).toContain("appendUsage");
		expect(index).not.toMatch(/\.setModel\s*\(/);

		const classifier = readFileSync(join(root, "src/router/classifier.ts"), "utf8");
		expect(classifier).toContain("fusion-classifier");
		expect(classifier).toContain("appendUsage");

		const commands = readFileSync(join(root, "src/ui/commands.ts"), "utf8");
		expect(commands).toMatch(/\.setModel\s*\(/);
		expect(commands).toContain('registerCommand("fusion"');

		const allowed = new Set(["src/ui/commands.ts"]);
		for (const abs of listSources(join(root, "src"))) {
			const rel = relative(root, abs);
			const text = readFileSync(abs, "utf8");
			if (/\.setModel\s*\(/.test(text)) {
				expect(allowed.has(rel), `${rel} must not call setModel`).toBe(true);
			}
		}
	});

	it("parses /fusion args and autocomplete", () => {
		expect(parseFusionArg("  High ")).toBe("high");
		expect(parseFusionArg("")).toBe("");
		expect(fusionArgumentCompletions("st")).toEqual([
			{ value: "status", label: "status" },
			{ value: "stats", label: "stats" },
			{ value: "standard", label: "standard" },
		]);
		expect(FUSION_COMMAND_ARGS).toContain("reload");
		expect(FUSION_COMMAND_ARGS).toContain("roles");
	});

	it("attributes role candidate lists to builtin/user/project layers", () => {
		const tmp = join(root, "test/.tmp-fusion-layers");
		rmSync(tmp, { recursive: true, force: true });
		mkdirSync(join(tmp, "agent"), { recursive: true });
		mkdirSync(join(tmp, "project", ".pi"), { recursive: true });
		writeFileSync(
			join(tmp, "agent", "fusion.json"),
			JSON.stringify({
				version: 1,
				defaults: {
					roles: {
						classifier: [{ provider: "user-prov", id: "clf-u" }],
					},
				},
				tiers: {
					standard: {
						patterns: ["single", "cascade"],
						maxEscalation: "root_workhorse",
						roles: {
							drafter: [{ provider: "user-prov", id: "drafter-u" }],
						},
					},
				},
			}),
		);
		writeFileSync(
			join(tmp, "project", ".pi", "fusion.json"),
			JSON.stringify({
				version: 1,
				tiers: {
					standard: {
						patterns: ["single", "cascade"],
						maxEscalation: "root_workhorse",
						roles: {
							judge: [{ provider: "proj", id: "judge-p" }],
						},
					},
				},
			}),
		);

		const loaded = loadFusionConfig({
			packageRoot: root,
			agentDir: join(tmp, "agent"),
			cwd: join(tmp, "project"),
			isProjectTrusted: true,
		});
		expect(loaded.layers).toEqual(["builtin", "user", "project"]);
		// classifier lives in defaults; user overlay wins attribution
		expect(resolveRoleConfigLayer(loaded, "standard", "classifier")).toBe("user");
		expect(formatConfigLayer("user")).toBe("用户");
		// drafter is tier-scoped; user overlay set standard.roles.drafter
		expect(resolveRoleConfigLayer(loaded, "standard", "drafter")).toBe("user");
		// project introduced tier-scoped judge (defaults→tier via project)
		expect(resolveRoleConfigLayer(loaded, "standard", "judge")).toBe("project");
		expect(formatConfigLayer("project")).toBe("项目");
		expect(resolveRoleConfigLayer(loaded, "standard", "root_workhorse")).toBe("builtin");
		expect(formatConfigLayer("builtin")).toBe("内置");

		rmSync(tmp, { recursive: true, force: true });
	});
});
