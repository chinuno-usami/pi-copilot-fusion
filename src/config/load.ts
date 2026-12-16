import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Compile } from "typebox/compile";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import {
	FUSION_CONFIG_FILENAME,
	FusionConfigPartialSchema,
	FusionConfigSchema,
	FusionRoles,
	type FusionConfig,
	type FusionConfigPartial,
	type FusionRoles as FusionRoleName,
	type FusionTier,
	type ModelCandidate,
	type RoleCandidates,
	type RolesMap,
} from "./schema.ts";
import { inferFamily } from "./family.ts";

const fullChecker = Compile(FusionConfigSchema);
const partialChecker = Compile(FusionConfigPartialSchema);

export type ConfigLayer = "builtin" | "user" | "project";

export type ConfigWarning = {
	layer: ConfigLayer | "merge";
	path?: string;
	message: string;
};

export type LoadFusionConfigOptions = {
	/** Working directory for project-level fusion.json (default: process.cwd()). */
	cwd?: string;
	/** Agent config directory (default: getAgentDir()). */
	agentDir?: string;
	/** Whether project-local config may be read. */
	isProjectTrusted?: boolean;
	/** Override package root (tests). Default: resolve from this module. */
	packageRoot?: string;
	/** Optional notifier for ignored/invalid layers (e.g. ctx.ui.notify). */
	notify?: (message: string, level?: "warning" | "error" | "info") => void;
};

export type LoadedFusionConfig = {
	config: FusionConfig;
	/** Which overlay layers contributed (builtin always present). */
	layers: ConfigLayer[];
	warnings: ConfigWarning[];
	paths: Partial<Record<Exclude<ConfigLayer, "builtin">, string>>;
	/** Validated overlay payloads (for /fusion roles layer attribution). */
	overlays: {
		user?: FusionConfigPartial;
		project?: FusionConfigPartial;
	};
};

function packageRootFromModule(): string {
	return join(dirname(fileURLToPath(import.meta.url)), "../..");
}

function defaultPoliciesPath(packageRoot: string): string {
	return join(packageRoot, "config", "default-policies.json");
}

function readJsonFile(path: string): unknown {
	const text = readFileSync(path, "utf8");
	return JSON.parse(text) as unknown;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Deep-merge overlay onto base. Arrays (including role candidate lists) replace
 * wholesale — never concatenate (SPEC §5 / adopted C1).
 */
export function deepMerge<T>(base: T, overlay: unknown): T {
	if (overlay === undefined) return base;
	if (Array.isArray(overlay)) return overlay as T;
	if (!isPlainObject(overlay)) return overlay as T;
	if (!isPlainObject(base)) return structuredClone(overlay) as T;

	const out: Record<string, unknown> = { ...base };
	for (const [key, value] of Object.entries(overlay)) {
		if (value === undefined) continue;
		if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
		out[key] = key in out ? deepMerge(out[key], value) : structuredClone(value);
	}
	return out as T;
}

function formatErrors(errors: readonly { message?: string; path?: string }[]): string {
	return errors
		.map((error) => {
			const where = error.path ? `${error.path}: ` : "";
			return `${where}${error.message ?? "invalid"}`;
		})
		.join("; ");
}

function validatePartial(value: unknown, layer: ConfigLayer, path: string, warnings: ConfigWarning[]): FusionConfigPartial | undefined {
	if (!partialChecker.Check(value)) {
		const message = `invalid ${layer} fusion config at ${path}: ${formatErrors([...partialChecker.Errors(value)])}`;
		warnings.push({ layer, path, message });
		return undefined;
	}
	return value;
}

function validateFull(value: unknown, warnings: ConfigWarning[]): FusionConfig {
	if (!fullChecker.Check(value)) {
		const message = `merged fusion config failed schema: ${formatErrors([...fullChecker.Errors(value)])}`;
		warnings.push({ layer: "merge", message });
		throw new Error(message);
	}
	return value;
}

/** Pure validation warnings for a merged config (F13). */
export function validateFusionConfig(config: FusionConfig): ConfigWarning[] {
	const warnings: ConfigWarning[] = [];
	const push = (message: string) => warnings.push({ layer: "merge", message });
	const intents = ["chat", "edit", "multi_file", "architecture", "debug"] as const;
	for (const tier of ["standard", "high", "max"] as const) {
		for (const intent of intents) {
			const rows = config.decisionTable.filter((r) => r.tier === tier && r.intent === intent);
			if (rows.length === 0) {
				push(`missing decision row tier=${tier} intent=${intent}`);
				continue;
			}
			// F13: coverage is judged against verifiable branches — a wildcard
			// row or both exact rows cover the combo; a single exact row warns
			// about the missing verifiable branch specifically.
			const hasWildcard = rows.some((r) => r.verifiable === undefined);
			if (hasWildcard) continue;
			const hasTrue = rows.some((r) => r.verifiable === true);
			const hasFalse = rows.some((r) => r.verifiable === false);
			if (hasTrue && !hasFalse) {
				push(`missing decision row tier=${tier} intent=${intent} verifiable=false`);
			} else if (hasFalse && !hasTrue) {
				push(`missing decision row tier=${tier} intent=${intent} verifiable=true`);
			}
		}
		// Unreachable rows mirror findDecisionRow: exact verifiable rows are
		// preferred over wildcards regardless of order, so a wildcard before an
		// exact row does NOT shadow it. Only a second row with the same
		// (intent, verifiable) specificity is unreachable (find returns the first).
		const seenExact = new Set<string>();
		const seenWildcard = new Set<string>();
		for (const row of config.decisionTable.filter((r) => r.tier === tier)) {
			if (row.verifiable === undefined) {
				if (seenWildcard.has(row.intent)) {
					push(`unreachable decision row tier=${tier} intent=${row.intent} verifiable=undefined`);
				}
				seenWildcard.add(row.intent);
				continue;
			}
			const key = `${row.intent}/${String(row.verifiable)}`;
			if (seenExact.has(key)) push(`unreachable decision row tier=${tier} intent=${row.intent} verifiable=${String(row.verifiable)}`);
			seenExact.add(key);
		}
		for (const role of FusionRoles) {
			const list = getRoleCandidates(config, tier, role);
			const keys = list.map((c) => `${c.provider}/${c.id}`);
			if (new Set(keys).size !== keys.length) push(`duplicate candidates role=${role} tier=${tier}`);
		}
		const critics = getRoleCandidates(config, tier, "critics");
		const roots = [...getRoleCandidates(config, tier, "root_workhorse"), ...getRoleCandidates(config, tier, "root_heavy")];
		const rootFamilies = new Set(roots.map((c) => inferFamily(c)));
		for (const critic of critics) {
			if (rootFamilies.has(inferFamily(critic))) {
				push(`critic ${critic.provider}/${critic.id} shares family with root on tier=${tier}`);
			}
		}
	}
	return warnings;
}

/**
 * Load layered fusion config:
 * builtin default-policies < user getAgentDir()/fusion.json < trusted project cwd/${CONFIG_DIR_NAME}/fusion.json
 * Failed overlay layers are notified and ignored.
 */
export function loadFusionConfig(options: LoadFusionConfigOptions = {}): LoadedFusionConfig {
	const warnings: ConfigWarning[] = [];
	const layers: ConfigLayer[] = ["builtin"];
	const paths: LoadedFusionConfig["paths"] = {};
	const overlays: LoadedFusionConfig["overlays"] = {};
	const packageRoot = options.packageRoot ?? packageRootFromModule();
	const builtinPath = defaultPoliciesPath(packageRoot);

	if (!existsSync(builtinPath)) {
		throw new Error(`missing built-in policies: ${builtinPath}`);
	}

	let merged = validateFull(readJsonFile(builtinPath), warnings);

	const agentDir = options.agentDir ?? getAgentDir();
	const userPath = join(agentDir, FUSION_CONFIG_FILENAME);
	if (existsSync(userPath)) {
		try {
			const raw = readJsonFile(userPath);
			const partial = validatePartial(raw, "user", userPath, warnings);
			if (partial) {
				merged = validateFull(deepMerge(merged, partial), warnings);
				layers.push("user");
				paths.user = userPath;
				overlays.user = partial;
			} else {
				options.notify?.(warnings[warnings.length - 1]?.message ?? `ignored invalid user fusion.json`, "warning");
			}
		} catch (error) {
			const message = `failed to read user fusion.json at ${userPath}: ${error instanceof Error ? error.message : String(error)}`;
			warnings.push({ layer: "user", path: userPath, message });
			options.notify?.(message, "warning");
		}
	}

	const trusted = options.isProjectTrusted === true;
	const cwd = options.cwd ?? process.cwd();
	const projectPath = join(cwd, CONFIG_DIR_NAME, FUSION_CONFIG_FILENAME);
	if (trusted && existsSync(projectPath)) {
		try {
			const raw = readJsonFile(projectPath);
			const partial = validatePartial(raw, "project", projectPath, warnings);
			if (partial) {
				merged = validateFull(deepMerge(merged, partial), warnings);
				layers.push("project");
				paths.project = projectPath;
				overlays.project = partial;
			} else {
				options.notify?.(warnings[warnings.length - 1]?.message ?? `ignored invalid project fusion.json`, "warning");
			}
		} catch (error) {
			const message = `failed to read project fusion.json at ${projectPath}: ${error instanceof Error ? error.message : String(error)}`;
			warnings.push({ layer: "project", path: projectPath, message });
			options.notify?.(message, "warning");
		}
	}

	for (const w of validateFusionConfig(merged)) {
		warnings.push(w);
		options.notify?.(w.message, "warning");
	}
	return { config: merged, layers, warnings, paths, overlays };
}

/** Role candidates for a tier: tiers.<tier>.roles.<role> → defaults.roles.<role>. */
export function getRoleCandidates(config: FusionConfig, tier: FusionTier, role: FusionRoleName): RoleCandidates {
	const fromTier = config.tiers[tier].roles?.[role];
	if (fromTier !== undefined) return fromTier;
	const fromDefaults = config.defaults.roles[role];
	return fromDefaults ?? [];
}

/** Snapshot of every role's candidates after tier→defaults resolution (no availability yet). */
export function resolveTierRoleCandidates(config: FusionConfig, tier: FusionTier): Record<FusionRoleName, RoleCandidates> {
	const out = {} as Record<FusionRoleName, RoleCandidates>;
	for (const role of FusionRoles) {
		out[role] = getRoleCandidates(config, tier, role);
	}
	return out;
}

export type RoleSourceLayer = "tier" | "defaults" | "missing";

export function getRoleSource(config: FusionConfig, tier: FusionTier, role: FusionRoleName): RoleSourceLayer {
	if (config.tiers[tier].roles?.[role] !== undefined) return "tier";
	if (config.defaults.roles[role] !== undefined) return "defaults";
	return "missing";
}

const LAYER_LABELS: Record<ConfigLayer, string> = {
	builtin: "内置",
	user: "用户",
	project: "项目",
};

/** Which config file layer last defined the effective role candidate list (SPEC §4.7 roles). */
export function resolveRoleConfigLayer(
	loaded: LoadedFusionConfig,
	tier: FusionTier,
	role: FusionRoleName,
): ConfigLayer {
	const source = getRoleSource(loaded.config, tier, role);
	if (source === "missing") return "builtin";

	const definedIn = (partial: FusionConfigPartial | undefined): boolean => {
		if (!partial) return false;
		if (source === "tier") return partial.tiers?.[tier]?.roles?.[role] !== undefined;
		return partial.defaults?.roles?.[role] !== undefined;
	};

	if (definedIn(loaded.overlays.project)) return "project";
	if (definedIn(loaded.overlays.user)) return "user";
	return "builtin";
}

export function formatConfigLayer(layer: ConfigLayer): string {
	return LAYER_LABELS[layer];
}

/** Collect every model candidate referenced by the merged config (sidecar + route targets). */
export function listConfiguredCandidates(config: FusionConfig): ModelCandidate[] {
	const seen = new Set<string>();
	const out: ModelCandidate[] = [];
	const pushAll = (roles: RolesMap | undefined) => {
		if (!roles) return;
		for (const role of FusionRoles) {
			for (const candidate of roles[role] ?? []) {
				const key = `${candidate.provider}/${candidate.id}`;
				if (seen.has(key)) continue;
				seen.add(key);
				out.push(candidate);
			}
		}
	};
	pushAll(config.defaults.roles);
	for (const tier of ["standard", "high", "max"] as const) {
		pushAll(config.tiers[tier].roles);
	}
	return out;
}

export { CONFIG_DIR_NAME, FUSION_CONFIG_FILENAME };
