import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("M0 scaffold", () => {
	it("declares a loadable pi-package extension entry", () => {
		const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
		expect(pkg.type).toBe("module");
		expect(pkg.keywords).toContain("pi-package");
		expect(pkg.pi?.extensions?.[0]).toBe("./src/index.ts");
		expect(pkg.scripts?.check).toMatch(/tsc/);
		expect(pkg.scripts?.test).toMatch(/vitest/);
		expect(pkg.peerDependencies?.["@earendil-works/pi-coding-agent"]).toBe("*");
		expect(pkg.peerDependencies?.["@earendil-works/pi-ai"]).toBe("*");
		expect(pkg.peerDependencies?.typebox).toBe("*");
		expect(pkg.dependencies?.["@earendil-works/pi-coding-agent"]).toBeUndefined();
	});
});
