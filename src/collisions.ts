export interface TriggerCollision {
  skillA: string;
  skillB: string;
  similarity: number;
  sharedKeywords: string[];
}

const STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "into",
  "your",
  "about",
  "when",
  "use",
  "used",
  "using",
  "skill",
  "skills",
  "agent",
  "agents",
  "help",
  "helps",
  "work",
  "working",
  "code",
  "file",
  "files",
  "folder",
  "project",
  "projects",
  "repo",
  "repository",
  "app",
  "tool",
  "tools",
  "task",
  "tasks",
  "create",
  "creating",
  "manage",
  "managing",
  "build",
  "building",
  "run",
  "running",
  "check",
  "checking",
  "update",
  "updating",
  "add",
  "adding",
  "fix",
  "fixing",
  "need",
  "needs",
  "want",
  "wants",
  "should",
  "must",
  "can",
  "will",
  "are",
  "was",
  "has",
  "have",
  "does",
  "make",
  "get",
  "set",
  "all",
  "any",
  "more",
  "new",
  "also",
  "only",
  "not",
  "based",
  "like",
  "such",
  "including",
  "before",
  "after",
  "during",
  "across",
  "via",
  "etc",
  "user",
  "users",
  "asks",
  "ask",
  "requested",
  "request",
]);

export function stripNegativeTriggerClauses(description: string): string {
  // Strip negative trigger clauses ("Do not use...", "When NOT to use...", etc.)
  // up to a sentence boundary (`. ` / end / `;` / newline) so dotted tokens like
  // `Next.js` or `.env` inside a negative clause don't prematurely end stripping.
  return description.replace(
    /\b(?:do\s+not\s+use|don't\s+use|when\s+not\s+to\s+use|not\s+intended\s+for|not\s+for|avoid\s+using)(?:[^.;\n]|\.(?!\s|$))*/gi,
    " ",
  );
}

export function extractDescriptionKeywords(description: string): Set<string> {
  const positivePart = stripNegativeTriggerClauses(description);

  const tokens = positivePart
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 3 && !STOPWORDS.has(t));

  return new Set(tokens);
}

/**
 * Detect pairs of active skills whose descriptions share heavy domain keyword
 * overlap, which causes LLM routing ambiguity / trigger collisions.
 */
export function detectTriggerCollisions(
  skills: Array<{ name: string; description?: string }>,
  options: {
    minKeywords?: number;
    minShared?: number;
    minJaccard?: number;
    minOverlap?: number;
  } = {},
): TriggerCollision[] {
  const minKeywords = options.minKeywords ?? 3;
  const minShared = options.minShared ?? 3;
  const minJaccard = options.minJaccard ?? 0.5;
  const minOverlap = options.minOverlap ?? 0.75;

  const tokenized: Array<{ name: string; keywords: Set<string> }> = [];
  for (const s of skills) {
    if (!s.description) continue;
    const kw = extractDescriptionKeywords(s.description);
    if (kw.size >= minKeywords) {
      tokenized.push({ name: s.name, keywords: kw });
    }
  }

  tokenized.sort((a, b) => a.name.localeCompare(b.name));

  const collisions: TriggerCollision[] = [];
  for (let i = 0; i < tokenized.length; i++) {
    const a = tokenized[i]!;
    for (let j = i + 1; j < tokenized.length; j++) {
      const b = tokenized[j]!;
      const shared: string[] = [];
      for (const word of a.keywords) {
        if (b.keywords.has(word)) shared.push(word);
      }
      if (shared.length < minShared) continue;

      const unionSize = a.keywords.size + b.keywords.size - shared.length;
      const jaccard = unionSize > 0 ? shared.length / unionSize : 0;
      const minSize = Math.min(a.keywords.size, b.keywords.size);
      const overlap = minSize > 0 ? shared.length / minSize : 0;

      if (jaccard >= minJaccard || overlap >= minOverlap) {
        collisions.push({
          skillA: a.name,
          skillB: b.name,
          similarity: Math.round(Math.max(jaccard, overlap) * 100) / 100,
          sharedKeywords: shared.sort(),
        });
      }
    }
  }

  return collisions;
}
