import type { ModelCandidate } from "./schema.ts";

/** Infer model family for critic diversity (SPEC §4.5). No import cycle with load.ts. */
export function inferFamily(candidate: ModelCandidate): string {
	if (candidate.family) return candidate.family;
	const id = candidate.id.toLowerCase();
	if (id.startsWith("claude-")) return "anthropic";
	if (id.startsWith("gpt-") || /^o\d/.test(id)) return "openai";
	if (id.startsWith("gemini-")) return "google";
	if (id.startsWith("grok-")) return "xai";
	if (id.startsWith("glm-")) return "zhipu";
	if (id.startsWith("kimi-")) return "moonshot";
	if (id.startsWith("mai-")) return "microsoft";
	if (id.startsWith("deepseek-")) return "deepseek";
	return candidate.provider;
}
