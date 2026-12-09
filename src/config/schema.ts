import { type Static, Type } from "typebox";

/** Fusion virtual-model tiers. */
export const FusionTier = ["standard", "high", "max"] as const;
export type FusionTier = (typeof FusionTier)[number];

/** Orchestration patterns. */
export const FusionPatterns = ["single", "cascade", "critique"] as const;
export type FusionPatterns = (typeof FusionPatterns)[number];

/** Classifier intent labels (SPEC §4.3). */
export const FusionIntents = ["chat", "edit", "multi_file", "architecture", "debug"] as const;
export type FusionIntents = (typeof FusionIntents)[number];

/** Configurable role keys. */
export const FusionRoles = [
	"classifier",
	"drafter",
	"root_workhorse",
	"root_heavy",
	"judge",
	"critics",
] as const;
export type FusionRoles = (typeof FusionRoles)[number];

/** Escalation targets (subset of root roles). */
export const EscalationTargets = ["root_workhorse", "root_heavy"] as const;
export type EscalationTargets = (typeof EscalationTargets)[number];

/** Optional thinking override on a candidate. */
export const ThinkingLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevels = (typeof ThinkingLevels)[number];

/** One model candidate in a role list. */
export const ThinkingLevelSchema = Type.Union([
	Type.Literal("off"),
	Type.Literal("minimal"),
	Type.Literal("low"),
	Type.Literal("medium"),
	Type.Literal("high"),
	Type.Literal("xhigh"),
	Type.Literal("max"),
]);

export const ModelCandidateSchema = Type.Object(
	{
		provider: Type.String({ minLength: 1 }),
		id: Type.String({ minLength: 1 }),
		thinkingLevel: Type.Optional(ThinkingLevelSchema),
		family: Type.Optional(Type.String({ minLength: 1 })),
	},
	{ additionalProperties: false },
);
export type ModelCandidate = Static<typeof ModelCandidateSchema>;

/** Ordered candidates for one role. */
export const RoleCandidatesSchema = Type.Array(ModelCandidateSchema);
export type RoleCandidates = Static<typeof RoleCandidatesSchema>;

/** Partial or full roles map (lists replace on merge). */
export const RolesMapSchema = Type.Object(
	{
		classifier: Type.Optional(RoleCandidatesSchema),
		drafter: Type.Optional(RoleCandidatesSchema),
		root_workhorse: Type.Optional(RoleCandidatesSchema),
		root_heavy: Type.Optional(RoleCandidatesSchema),
		judge: Type.Optional(RoleCandidatesSchema),
		critics: Type.Optional(RoleCandidatesSchema),
	},
	{ additionalProperties: false },
);
export type RolesMap = Static<typeof RolesMapSchema>;

export const IntentSchema = Type.Union([
	Type.Literal("chat"),
	Type.Literal("edit"),
	Type.Literal("multi_file"),
	Type.Literal("architecture"),
	Type.Literal("debug"),
]);

export const AutoCritiqueSchema = Type.Object(
	{
		enabled: Type.Boolean(),
		intents: Type.Optional(Type.Array(IntentSchema)),
		onConsecutiveFailures: Type.Optional(Type.Integer({ minimum: 1 })),
	},
	{ additionalProperties: false },
);
export type AutoCritique = Static<typeof AutoCritiqueSchema>;

export const PatternSchema = Type.Union([
	Type.Literal("single"),
	Type.Literal("cascade"),
	Type.Literal("critique"),
]);

export const EscalationTargetSchema = Type.Union([
	Type.Literal("root_workhorse"),
	Type.Literal("root_heavy"),
]);

export const TierConfigSchema = Type.Object(
	{
		patterns: Type.Array(PatternSchema, { minItems: 1 }),
		maxEscalation: EscalationTargetSchema,
		autoCritique: Type.Optional(AutoCritiqueSchema),
		roles: Type.Optional(RolesMapSchema),
	},
	{ additionalProperties: false },
);
export type TierConfig = Static<typeof TierConfigSchema>;

export const TierSchema = Type.Union([
	Type.Literal("standard"),
	Type.Literal("high"),
	Type.Literal("max"),
]);

export const DecisionRowSchema = Type.Object(
	{
		tier: TierSchema,
		intent: IntentSchema,
		verifiable: Type.Optional(Type.Boolean()),
		pattern: PatternSchema,
		allowEscalation: Type.Boolean(),
	},
	{ additionalProperties: false },
);
export type DecisionRow = Static<typeof DecisionRowSchema>;

export const ClassifierSettingsSchema = Type.Object(
	{
		timeoutMs: Type.Integer({ minimum: 1 }),
	},
	{ additionalProperties: false },
);

export const CascadeSettingsSchema = Type.Object(
	{
		maxContextTokens: Type.Integer({ minimum: 1 }),
	},
	{ additionalProperties: false },
);

export const JudgeSettingsSchema = Type.Object(
	{
		passProbability: Type.Number({ minimum: 0, maximum: 1 }),
		tools: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
		bashMutatingPatterns: Type.Array(Type.String({ minLength: 1 })),
		contextLines: Type.Integer({ minimum: 0 }),
		maxFieldBytes: Type.Integer({ minimum: 1 }),
		maxTotalBytes: Type.Integer({ minimum: 1 }),
		timeoutMs: Type.Integer({ minimum: 1 }),
	},
	{ additionalProperties: false },
);

export const CritiqueSettingsSchema = Type.Object(
	{
		maxCritics: Type.Integer({ minimum: 1, maximum: 3 }),
		timeoutMs: Type.Integer({ minimum: 1 }),
		maxInputBytes: Type.Integer({ minimum: 1 }),
		maxFeedbackChars: Type.Integer({ minimum: 1 }),
	},
	{ additionalProperties: false },
);

export const CacheSettingsSchema = Type.Object(
	{
		defaultTtlSeconds: Type.Integer({ minimum: 1 }),
	},
	{ additionalProperties: false },
);

/** Full merged fusion config (built-in defaults already applied). */
export const FusionConfigSchema = Type.Object(
	{
		version: Type.Literal(1),
		defaults: Type.Object(
			{
				roles: RolesMapSchema,
			},
			{ additionalProperties: false },
		),
		tiers: Type.Object(
			{
				standard: TierConfigSchema,
				high: TierConfigSchema,
				max: TierConfigSchema,
			},
			{ additionalProperties: false },
		),
		classifier: ClassifierSettingsSchema,
		cascade: CascadeSettingsSchema,
		judge: JudgeSettingsSchema,
		critique: CritiqueSettingsSchema,
		cache: CacheSettingsSchema,
		decisionTable: Type.Array(DecisionRowSchema, { minItems: 1 }),
	},
	{ additionalProperties: false },
);
export type FusionConfig = Static<typeof FusionConfigSchema>;

/**
 * User/project overlay: same keys as FusionConfig but every field optional so
 * partial fusion.json files validate. Arrays (incl. role lists) replace on merge.
 */
export const FusionConfigPartialSchema = Type.Object(
	{
		version: Type.Optional(Type.Literal(1)),
		defaults: Type.Optional(
			Type.Object(
				{
					roles: Type.Optional(RolesMapSchema),
				},
				{ additionalProperties: false },
			),
		),
		tiers: Type.Optional(
			Type.Object(
				{
					standard: Type.Optional(TierConfigSchema),
					high: Type.Optional(TierConfigSchema),
					max: Type.Optional(TierConfigSchema),
				},
				{ additionalProperties: false },
			),
		),
		classifier: Type.Optional(Type.Partial(ClassifierSettingsSchema)),
		cascade: Type.Optional(Type.Partial(CascadeSettingsSchema)),
		judge: Type.Optional(Type.Partial(JudgeSettingsSchema)),
		critique: Type.Optional(Type.Partial(CritiqueSettingsSchema)),
		cache: Type.Optional(Type.Partial(CacheSettingsSchema)),
		decisionTable: Type.Optional(Type.Array(DecisionRowSchema, { minItems: 1 })),
	},
	{ additionalProperties: false },
);
export type FusionConfigPartial = Static<typeof FusionConfigPartialSchema>;

export const FUSION_CONFIG_FILENAME = "fusion.json";
