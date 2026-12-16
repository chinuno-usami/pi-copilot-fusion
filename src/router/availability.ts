import type { AnyModel, Api, Model } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { getRoleCandidates, getRoleSource, type RoleSourceLayer } from "../config/load.ts";
import {
	FUSION_RETRY_CUSTOM_TYPE,
	type FusionRetryData,
} from "./markers.ts";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type {
	FusionConfig,
	FusionRoles,
	FusionTier,
	ModelCandidate,
	RoleCandidates,
} from "../config/schema.ts";

export type AvailabilityWarning = {
	role: FusionRoles;
	candidate: ModelCandidate;
	message: string;
};

export type ResolvedCandidate = {
	candidate: ModelCandidate;
	model: AnyModel;
	source: RoleSourceLayer;
};

export type RoleResolution =
	| {
			ok: true;
			role: FusionRoles;
			resolved: ResolvedCandidate;
			skipped: AvailabilityWarning[];
	  }
	| {
			ok: false;
			role: FusionRoles;
			reason: string;
			skipped: AvailabilityWarning[];
	  };

export type TierCapabilityFlags = {
	/** Cascade needs a usable drafter and a judge path (judge chat or classifier bool). */
	cascadeEnabled: boolean;
	/** Critique needs at least one configured critic candidate that survives type checks (availability may still be empty at runtime). */
	critiqueEnabled: boolean;
	/** Prefer classifier bool judge when no chat judge is available. */
	judgeViaClassifier: boolean;
	/** Use heuristics when no classifier candidate is available. */
	classifierHeuristic: boolean;
	notes: string[];
};

export type AvailabilityLookup = {
	/** Chat models with credentials (ModelRegistry.getAvailable). */
	getAvailableChat: () => readonly Model<Api>[];
	/** Classifier models with credentials. */
	getAvailableClassifiers: () => readonly AnyModel[] | Promise<readonly AnyModel[]>;
	/** Catalog lookup for type warnings (may include uncredentialed entries). */
	findChat?: (provider: string, id: string) => Model<Api> | undefined;
	findClassifier?: (provider: string, id: string) => AnyModel | undefined;
};

function keyOf(candidate: ModelCandidate): string {
	return `${candidate.provider}/${candidate.id}`;
}

function isClassifierModel(model: AnyModel | undefined): boolean {
	return model?.type === "classifier";
}

function isChatModel(model: AnyModel | undefined): boolean {
	// Chat is the default type; absent type means chat.
	return model === undefined ? false : model.type === undefined || model.type === "chat";
}

/** Build lookup helpers from a Pi ModelRegistry (sync chat + async classifiers). */
export function lookupFromRegistry(registry: ModelRegistry): AvailabilityLookup {
	return {
		getAvailableChat: () => registry.getAvailable(),
		getAvailableClassifiers: () => registry.getAvailableOfType("classifier"),
		findChat: (provider, id) => registry.find(provider, id),
		findClassifier: (provider, id) => registry.findOfType("classifier", provider, id),
	};
}

function filterCandidatesByType(
	role: FusionRoles,
	candidates: RoleCandidates,
	lookup: AvailabilityLookup,
	warnings: AvailabilityWarning[],
): RoleCandidates {
	const wantClassifier = role === "classifier";
	const kept: ModelCandidate[] = [];
	for (const candidate of candidates) {
		if (wantClassifier) {
			const catalog = lookup.findClassifier?.(candidate.provider, candidate.id);
			if (catalog) {
				kept.push(candidate);
				continue;
			}
			const asChat = lookup.findChat?.(candidate.provider, candidate.id);
			if (asChat) {
				warnings.push({
					role,
					candidate,
					message: `ignoring ${keyOf(candidate)} for classifier: not a classifier-type model`,
				});
				continue;
			}
			// Unknown to catalog — keep; availability pass decides.
			kept.push(candidate);
			continue;
		}

		const asClassifier = lookup.findClassifier?.(candidate.provider, candidate.id);
		if (asClassifier && isClassifierModel(asClassifier)) {
			warnings.push({
				role,
				candidate,
				message: `ignoring ${keyOf(candidate)} for ${role}: classifier-type model is not valid for chat roles`,
			});
			continue;
		}
		const catalog = lookup.findChat?.(candidate.provider, candidate.id);
		if (catalog && !isChatModel(catalog)) {
			warnings.push({
				role,
				candidate,
				message: `ignoring ${keyOf(candidate)} for ${role}: model type is not chat`,
			});
			continue;
		}
		kept.push(candidate);
	}
	return kept;
}

async function availableKeys(role: FusionRoles, lookup: AvailabilityLookup): Promise<Set<string>> {
	if (role === "classifier") {
		const models = await Promise.resolve(lookup.getAvailableClassifiers());
		return new Set(models.map((model) => `${model.provider}/${model.id}`));
	}
	const models = lookup.getAvailableChat();
	return new Set(models.map((model) => `${model.provider}/${model.id}`));
}

function pickModel(role: FusionRoles, candidate: ModelCandidate, lookup: AvailabilityLookup): AnyModel | undefined {
	if (role === "classifier") {
		return lookup.findClassifier?.(candidate.provider, candidate.id);
	}
	return lookup.findChat?.(candidate.provider, candidate.id);
}

/**
 * Candidate keys currently in cooldown, derived from branch fusion-retry records (F5).
 * Only *consecutive* failures within the cooldown window count: a successful
 * assistant message from the same candidate (stopReason != "error") resets
 * its streak. Assistant error messages are ignored here — the matching
 * fusion-retry record already accounts for that failure (no double count).
 */
export function cooledCandidateKeys(
	branch: readonly SessionEntry[] | undefined,
	cooldownMs: number,
	nowMs: number,
	failureThreshold = 2,
): Set<string> {
	const cooled = new Set<string>();
	if (!branch || cooldownMs <= 0) return cooled;
	const streaks = new Map<string, number>();
	const threshold = Math.max(1, failureThreshold);
	for (const entry of branch) {
		if (entry.type === "custom" && entry.customType === FUSION_RETRY_CUSTOM_TYPE) {
			const data = entry.data as FusionRetryData | undefined;
			if (!data?.provider || !data?.id) continue;
			const failedAtMs = typeof data.failedAtMs === "number" ? data.failedAtMs : Date.parse(entry.timestamp as string);
			const key = `${data.provider}/${data.id}`;
			// Expired failures (earlier than the window) break/reset the streak.
			if (!Number.isFinite(failedAtMs) || nowMs - failedAtMs > cooldownMs) {
				streaks.set(key, 0);
				continue;
			}
			streaks.set(key, (streaks.get(key) ?? 0) + 1);
			continue;
		}
		if (entry.type === "message" && entry.message.role === "assistant") {
			const message = entry.message as { provider?: unknown; model?: unknown; stopReason?: unknown };
			if (typeof message.provider !== "string" || typeof message.model !== "string") continue;
			if (message.stopReason === "error") continue;
			streaks.set(`${message.provider}/${message.model}`, 0);
		}
	}
	for (const [key, count] of streaks) {
		if (count >= threshold) cooled.add(key);
	}
	return cooled;
}

export type ResolveRoleOptions = {
	skipKeys?: ReadonlySet<string>;
	branch?: readonly SessionEntry[];
	nowMs?: number;
	cooldownMs?: number;
	failureThreshold?: number;
};

/**
 * Resolve the first available candidate for a role (tier → defaults),
 * with type filtering. Does not apply cross-role degradation.
 */
export async function resolveRole(
	config: FusionConfig,
	tier: FusionTier,
	role: FusionRoles,
	lookup: AvailabilityLookup,
	options?: ResolveRoleOptions,
): Promise<RoleResolution> {
	const source = getRoleSource(config, tier, role);
	const raw = getRoleCandidates(config, tier, role);
	const cooled =
		options?.branch && options?.cooldownMs !== undefined
			? cooledCandidateKeys(options.branch, options.cooldownMs, options.nowMs ?? Date.now(), options.failureThreshold)
			: new Set<string>();
	const skipKeys = new Set<string>([...(options?.skipKeys ?? []), ...cooled]);
	const skipped: AvailabilityWarning[] = [];
	const typed = filterCandidatesByType(role, raw, lookup, skipped);
	const available = await availableKeys(role, lookup);

	for (const candidate of typed) {
		if (skipKeys.has(keyOf(candidate))) {
			skipped.push({
				role,
				candidate,
				message: `${keyOf(candidate)} skipped for ${role}: in cooldown or excluded after failure`,
			});
			continue;
		}
		if (!available.has(keyOf(candidate))) {
			skipped.push({
				role,
				candidate,
				message: `${keyOf(candidate)} configured for ${role} but not available (missing credentials or not in catalog)`,
			});
			continue;
		}
		const model = pickModel(role, candidate, lookup);
		if (!model) {
			// Available set can come from getAvailable without a find hit in tests.
			skipped.push({
				role,
				candidate,
				message: `${keyOf(candidate)} listed as available but catalog lookup failed`,
			});
			continue;
		}
		return {
			ok: true,
			role,
			resolved: { candidate, model, source: source === "missing" ? "defaults" : source },
			skipped,
		};
	}

	return {
		ok: false,
		role,
		reason:
			raw.length === 0
				? `role ${role} has no configured candidates for tier ${tier}`
				: `role ${role} has no available candidates for tier ${tier}`,
		skipped,
	};
}

/**
 * Resolve root for routing with SPEC §5.1 degradation:
 * root_workhorse → root_heavy → previous → throw.
 */
/**
 * Resolve the first role (in order) that has a healthy candidate; only when
 * *every* role's candidates are cooled, retry the same order without cooldown.
 * Cooldown therefore prefers a healthy model in another role (e.g. root_heavy
 * while root_workhorse is cooling) over a cooled one in the preferred role.
 */
async function resolveFirstRoleCooldownAware(
	config: FusionConfig,
	tier: FusionTier,
	roles: readonly FusionRoles[],
	lookup: AvailabilityLookup,
	options?: ResolveRoleOptions,
): Promise<{ resolved?: ResolvedCandidate; reasons: string[] }> {
	const reasons: string[] = [];
	for (const role of roles) {
		const result = await resolveRole(config, tier, role, lookup, options);
		if (result.ok) return { resolved: result.resolved, reasons };
		reasons.push(`${role}: ${result.reason}`);
	}
	if (options?.branch) {
		const relaxed: ResolveRoleOptions = { ...options, branch: undefined };
		for (const role of roles) {
			const result = await resolveRole(config, tier, role, lookup, relaxed);
			if (result.ok) return { resolved: result.resolved, reasons };
		}
	}
	return { reasons };
}

export async function resolveRootModel(
	config: FusionConfig,
	tier: FusionTier,
	lookup: AvailabilityLookup,
	previous?: ModelCandidate | null,
	options?: ResolveRoleOptions,
): Promise<ResolvedCandidate> {
	const first = await resolveFirstRoleCooldownAware(config, tier, ["root_workhorse", "root_heavy"], lookup, options);
	if (first.resolved) return first.resolved;

	if (previous) {
		const available = await availableKeys("root_workhorse", lookup);
		if (available.has(keyOf(previous))) {
			const model = pickModel("root_workhorse", previous, lookup);
			if (model) {
				return { candidate: previous, model, source: "missing" };
			}
		}
	}

	throw new Error(
		`fusion/${tier}: no usable root_workhorse or root_heavy model. Configure fusion.json with available chat models. ` +
			first.reasons.join("; "),
	);
}

/**
 * Escalation target: prefer root_heavy, fall back to root_workhorse when heavy
 * missing or cooling (SPEC §5.1).
 */
export async function resolveEscalationTarget(
	config: FusionConfig,
	tier: FusionTier,
	lookup: AvailabilityLookup,
	allowEscalation?: boolean,
	options?: ResolveRoleOptions,
): Promise<ResolvedCandidate | undefined> {
	// F3: allowEscalation=false caps the target at root_workhorse (and tier max below).
	const max = allowEscalation === false ? "root_workhorse" : config.tiers[tier].maxEscalation;
	const roles: FusionRoles[] = max === "root_heavy" ? ["root_heavy", "root_workhorse"] : ["root_workhorse"];
	return (await resolveFirstRoleCooldownAware(config, tier, roles, lookup, options)).resolved;
}

/**
 * Compute cascade/critique/classifier capability flags after role degradation rules (SPEC §5.1).
 * Availability is considered; missing judge falls back to classifier bool path.
 */
export async function resolveTierCapabilities(
	config: FusionConfig,
	tier: FusionTier,
	lookup: AvailabilityLookup,
): Promise<TierCapabilityFlags> {
	const notes: string[] = [];
	const patterns = new Set(config.tiers[tier].patterns);

	const classifier = await resolveRole(config, tier, "classifier", lookup);
	const classifierHeuristic = !classifier.ok;
	if (classifierHeuristic) notes.push("classifier unavailable → heuristic intent");

	const judge = await resolveRole(config, tier, "judge", lookup);
	const judgeViaClassifier = !judge.ok && classifier.ok;
	if (!judge.ok && !classifier.ok) {
		notes.push("judge and classifier unavailable → cascade disabled");
	} else if (!judge.ok && classifier.ok) {
		notes.push("judge unavailable → cascade judge via classifier bool");
	}

	const drafter = await resolveRole(config, tier, "drafter", lookup);
	if (!drafter.ok) notes.push("drafter unavailable → cascade disabled");

	const critics = await resolveRole(config, tier, "critics", lookup);
	// critics role uses first available; empty list means disabled
	const criticCandidates = getRoleCandidates(config, tier, "critics");
	if (criticCandidates.length === 0) notes.push("critics empty → critique disabled");

	const cascadeEnabled =
		patterns.has("cascade") && drafter.ok && (judge.ok || classifier.ok);
	const critiqueEnabled = patterns.has("critique") && criticCandidates.length > 0 && critics.ok;

	if (!critiqueEnabled && patterns.has("critique") && criticCandidates.length > 0 && !critics.ok) {
		notes.push("critics configured but none available → critique disabled");
	}

	return {
		cascadeEnabled,
		critiqueEnabled,
		judgeViaClassifier,
		classifierHeuristic,
		notes,
	};
}

export { inferFamily } from "../config/family.ts";
