export interface TriggerCollision {
  skillA: string;
  skillB: string;
  similarity: number;
  sharedKeywords: string[];
}

export interface SimilarSkillMatch {
  candidate: string;
  existingSkill: string;
  similarity: number;
  sharedKeywords: string[];
  reason: "same-name" | "keyword-overlap";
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

const NEGATIVE_TRIGGER_CLAUSE_RE =
  /\b(?:do\s+not\s+use|don't\s+use|when\s+not\s+to\s+use|not\s+intended\s+for|not\s+for|avoid\s+using)(?:[^.;\n]|\.(?!\s|$))*/gi;

export function stripNegativeTriggerClauses(description: string): string {
  // Strip negative trigger clauses ("Do not use...", "When NOT to use...", etc.)
  // up to a sentence boundary (`. ` / end / `;` / newline) so dotted tokens like
  // `Next.js` or `.env` inside a negative clause don't prematurely end stripping.
  return description.replace(NEGATIVE_TRIGGER_CLAUSE_RE, " ");
}

export function extractNegativeTriggerKeywords(description: string): Set<string> {
  const matches = description.match(NEGATIVE_TRIGGER_CLAUSE_RE);
  if (!matches || matches.length === 0) return new Set();
  const tokens = matches
    .join(" ")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 3 && !STOPWORDS.has(t));
  return new Set(tokens);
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

function extractNameTokens(name: string): Set<string> {
  return new Set(
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .split(/\s+/)
      .filter((t) => t.length >= 3 && !STOPWORDS.has(t)),
  );
}

/**
 * Compare incoming candidate skills (e.g. from `find` or `install`) against
 * existing library skills to surface potential duplicate/overlap warnings.
 */
export function findSimilarLibrarySkills(
  candidates: Array<{ name: string; description?: string }>,
  existingLibrarySkills: Array<{ name: string; description?: string }>,
  options: {
    minKeywords?: number;
    minShared?: number;
    minJaccard?: number;
    minOverlap?: number;
    includeNameOnly?: boolean;
    maxMatchesPerCandidate?: number;
  } = {},
): SimilarSkillMatch[] {
  const minKeywords = options.minKeywords ?? 3;
  const minShared = options.minShared ?? 3;
  const minJaccard = options.minJaccard ?? 0.5;
  const minOverlap = options.minOverlap ?? 0.75;
  const includeNameOnly = Boolean(options.includeNameOnly);
  const maxMatches = options.maxMatchesPerCandidate ?? 2;

  const existingPrepared = existingLibrarySkills.map((s) => ({
    name: s.name,
    lowerName: s.name.toLowerCase(),
    nameTokens: extractNameTokens(s.name),
    descKeywords: s.description ? extractDescriptionKeywords(s.description) : new Set<string>(),
  }));

  const results: SimilarSkillMatch[] = [];

  for (const cand of candidates) {
    const candLower = cand.name.toLowerCase();
    const candDescKw = cand.description
      ? extractDescriptionKeywords(cand.description)
      : new Set<string>();
    const candNameTokens = extractNameTokens(cand.name);
    const candMatches: SimilarSkillMatch[] = [];

    for (const ex of existingPrepared) {
      // Exact name match
      if (ex.lowerName === candLower) {
        if (includeNameOnly) {
          candMatches.push({
            candidate: cand.name,
            existingSkill: ex.name,
            similarity: 1,
            sharedKeywords: [ex.name],
            reason: "same-name",
          });
        }
        continue;
      }

      // Description-to-description keyword overlap (same engine as detectTriggerCollisions)
      if (candDescKw.size >= minKeywords && ex.descKeywords.size >= minKeywords) {
        const shared: string[] = [];
        for (const word of candDescKw) {
          if (ex.descKeywords.has(word)) shared.push(word);
        }
        if (shared.length >= minShared) {
          const unionSize = candDescKw.size + ex.descKeywords.size - shared.length;
          const jaccard = unionSize > 0 ? shared.length / unionSize : 0;
          const minSize = Math.min(candDescKw.size, ex.descKeywords.size);
          const overlap = minSize > 0 ? shared.length / minSize : 0;
          if (jaccard >= minJaccard || overlap >= minOverlap) {
            candMatches.push({
              candidate: cand.name,
              existingSkill: ex.name,
              similarity: Math.round(Math.max(jaccard, overlap) * 100) / 100,
              sharedKeywords: shared.sort(),
              reason: "keyword-overlap",
            });
            continue;
          }
        }
      }

      // Name-based keyword overlap fallback (used by `find` when remote API has no description)
      if (includeNameOnly && candNameTokens.size > 0) {
        const exCombined = new Set<string>([...ex.nameTokens, ...ex.descKeywords]);
        const sharedNameOnly: string[] = [];
        const sharedCombined: string[] = [];
        for (const tok of candNameTokens) {
          if (ex.nameTokens.has(tok)) sharedNameOnly.push(tok);
          if (exCombined.has(tok)) sharedCombined.push(tok);
        }
        const meetsNameMatch =
          sharedNameOnly.length >= 2 ||
          (candNameTokens.size === 1 && sharedNameOnly.length === 1) ||
          (candNameTokens.size >= 2 &&
            sharedCombined.length >= 2 &&
            sharedCombined.length / candNameTokens.size >= 0.5);
        if (meetsNameMatch) {
          const shared = (
            sharedCombined.length >= sharedNameOnly.length
              ? sharedCombined
              : sharedNameOnly
          ).sort();
          const similarity =
            Math.round((shared.length / Math.max(candNameTokens.size, 1)) * 100) /
            100;
          candMatches.push({
            candidate: cand.name,
            existingSkill: ex.name,
            similarity: Math.min(1, similarity),
            sharedKeywords: shared,
            reason: "keyword-overlap",
          });
        }
      }
    }

    candMatches.sort(
      (a, b) =>
        b.similarity - a.similarity ||
        a.existingSkill.localeCompare(b.existingSkill),
    );
    results.push(...candMatches.slice(0, maxMatches));
  }

  return results;
}
