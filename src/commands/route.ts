import path from "node:path";
import pc from "picocolors";
import {
  detectTriggerCollisions,
  extractDescriptionKeywords,
  extractNegativeTriggerKeywords,
  type TriggerCollision,
} from "../collisions.js";
import { loadConfig, loadMergedProjectManifest } from "../config.js";
import {
  discoverProjectUnmanagedSkills,
  inspectSkillDir,
  listLibrarySkills,
  loadLibraryIndex,
} from "../library.js";
import { pathExists } from "../linker.js";
import {
  getPrivateLibraryPath,
  getProjectAgentsSkillsDir,
  getProjectTempSkillsDir,
  isSafeSkillSegment,
  resolveProjectDir,
  resolveSafeChildPath,
} from "../paths.js";
import { badge, icons, padEndVisible, sanitizeTerminalText, sectionHeader } from "../ui.js";

export interface RouteCandidateSkill {
  name: string;
  description?: string;
  scopes: string[];
}

export interface RouteSkillResult {
  name: string;
  scopes: string[];
  score: number;
  matchedKeywords: string[];
  nameMatches: string[];
  negativeMatches: string[];
  excluded: boolean;
  description?: string;
}

export interface RouteSimulationResult {
  prompt: string;
  promptKeywords: string[];
  totalEvaluated: number;
  matches: RouteSkillResult[];
  excluded: RouteSkillResult[];
  collisions: TriggerCollision[];
  ambiguous: boolean;
  warnings: string[];
}

const PROMPT_EXTRA_STOPWORDS = new Set([
  "please",
  "could",
  "would",
  "should",
  "need",
  "want",
  "write",
  "create",
  "make",
  "help",
  "show",
  "tell",
  "explain",
  "how",
  "what",
  "why",
  "where",
  "when",
  "this",
  "that",
  "these",
  "those",
  "with",
  "from",
  "into",
  "about",
  "for",
  "the",
  "and",
  "but",
  "are",
  "was",
  "were",
  "have",
  "has",
  "had",
  "does",
  "did",
  "can",
  "will",
  "just",
  "some",
  "my",
  "our",
  "your",
  "its",
  "in",
  "to",
  "of",
  "on",
  "at",
  "by",
  "is",
  "it",
  "be",
  "as",
  "or",
  "an",
  "if",
  "no",
  "so",
  "up",
  "do",
  "me",
  "we",
  "us",
  "he",
  "am",
]);

function extractPromptTokens(prompt: string): Set<string> {
  const fromDesc = extractDescriptionKeywords(prompt);
  // Also preserve meaningful 2-char domain tokens like "go", "ts", "ui", "db", "ci", "pr"
  const rawTokens = prompt
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !PROMPT_EXTRA_STOPWORDS.has(t));
  const combined = new Set<string>(fromDesc);
  for (const tok of rawTokens) {
    combined.add(tok);
  }
  return combined;
}

function extractNameTokens(name: string): Set<string> {
  return new Set(
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .split(/\s+/)
      .filter((t) => t.length >= 2 && !PROMPT_EXTRA_STOPWORDS.has(t)),
  );
}

/**
 * Pure heuristic prompt-routing simulator reusing `src/collisions.ts` keyword
 * extraction, negative-trigger clause stripping, and collision detection.
 */
export function simulatePromptRouting(
  prompt: string,
  skills: RouteCandidateSkill[],
): RouteSimulationResult {
  const promptTokens = extractPromptTokens(prompt);
  const promptKeywords = [...promptTokens].sort();

  const matches: RouteSkillResult[] = [];
  const excluded: RouteSkillResult[] = [];

  for (const skill of skills) {
    const descKeywords = skill.description
      ? extractDescriptionKeywords(skill.description)
      : new Set<string>();
    const negativeKeywords = skill.description
      ? extractNegativeTriggerKeywords(skill.description)
      : new Set<string>();
    const nameTokens = extractNameTokens(skill.name);

    const positiveUniverse = new Set<string>([...descKeywords, ...nameTokens]);
    const matchedKeywords: string[] = [];
    const nameMatches: string[] = [];
    const negativeMatches: string[] = [];

    for (const tok of promptTokens) {
      if (positiveUniverse.has(tok)) {
        matchedKeywords.push(tok);
      }
      if (nameTokens.has(tok)) {
        nameMatches.push(tok);
      }
      if (negativeKeywords.has(tok) && !descKeywords.has(tok)) {
        negativeMatches.push(tok);
      }
    }

    matchedKeywords.sort();
    nameMatches.sort();
    negativeMatches.sort();

    // Negative trigger exclusion: prompt hits explicit negative-trigger terms
    // without a stronger positive match (or without naming the skill directly)
    const isExcluded =
      negativeMatches.length > 0 &&
      (matchedKeywords.length === 0 ||
        (negativeMatches.length >= matchedKeywords.length && nameMatches.length === 0));

    if (isExcluded) {
      excluded.push({
        name: skill.name,
        scopes: skill.scopes,
        score: 0,
        matchedKeywords,
        nameMatches,
        negativeMatches,
        excluded: true,
        ...(skill.description ? { description: skill.description } : {}),
      });
      continue;
    }

    if (matchedKeywords.length === 0) {
      continue;
    }

    const promptCoverage = promptTokens.size > 0 ? matchedKeywords.length / promptTokens.size : 0;
    const skillPrecision =
      positiveUniverse.size > 0 ? matchedKeywords.length / positiveUniverse.size : 0;
    const nameBoost = nameTokens.size > 0 ? (nameMatches.length / nameTokens.size) * 0.25 : 0;
    const negPenalty = negativeMatches.length * 0.15;

    const rawScore = Math.max(
      0,
      Math.min(1, promptCoverage * 0.55 + skillPrecision * 0.35 + nameBoost - negPenalty),
    );
    const score = Math.max(1, Math.round(rawScore * 100));

    matches.push({
      name: skill.name,
      scopes: skill.scopes,
      score,
      matchedKeywords,
      nameMatches,
      negativeMatches,
      excluded: false,
      ...(skill.description ? { description: skill.description } : {}),
    });
  }

  matches.sort(
    (a, b) =>
      b.score - a.score ||
      b.matchedKeywords.length - a.matchedKeywords.length ||
      a.name.localeCompare(b.name),
  );
  excluded.sort((a, b) => a.name.localeCompare(b.name));

  // Check collisions among top-ranked matched skills (bounded so 250+ skill libraries never explode O(N^2) JSON)
  const MAX_COLLISION_CANDIDATES = 25;
  const MAX_REPORTED_COLLISIONS = 50;
  const matchedSkillInputs = matches.slice(0, MAX_COLLISION_CANDIDATES).map((m) => ({
    name: m.name,
    description: m.description,
  }));
  const collisions = detectTriggerCollisions(matchedSkillInputs).slice(0, MAX_REPORTED_COLLISIONS);

  const warnings: string[] = [];
  let ambiguous = false;

  if (matches.length >= 2) {
    const first = matches[0]!;
    const second = matches[1]!;
    if (first.score > 0 && (second.score >= first.score * 0.8 || first.score - second.score <= 8)) {
      ambiguous = true;
      warnings.push(
        `Ambiguous routing: "${first.name}" (${first.score}%) and "${second.name}" (${second.score}%) scored closely for this prompt. Clarify descriptions or add "Do not use for..." negative triggers.`,
      );
    }
  }

  for (const col of collisions) {
    ambiguous = true;
    warnings.push(
      `Trigger collision between "${col.skillA}" and "${col.skillB}" (${Math.round(col.similarity * 100)}% overlap on: ${col.sharedKeywords.slice(0, 6).join(", ")}).`,
    );
  }

  return {
    prompt,
    promptKeywords,
    totalEvaluated: skills.length,
    matches,
    excluded,
    collisions,
    ambiguous,
    warnings,
  };
}

export interface RouteCommandOptions {
  all?: boolean;
  dir?: string;
  json?: boolean;
}

const MAX_ROUTE_PROMPT_CHARS = 16_384;

export async function runRouteCommand(
  promptParts: string[],
  options: RouteCommandOptions = {},
): Promise<void> {
  const prompt = promptParts.join(" ").trim();
  if (!prompt) {
    console.error(
      pc.red('Provide a sample prompt: `skillctl route "write unit tests with vitest"`'),
    );
    process.exitCode = 1;
    return;
  }
  if (prompt.length > MAX_ROUTE_PROMPT_CHARS) {
    console.error(
      pc.red(
        `Prompt exceeds maximum length (${MAX_ROUTE_PROMPT_CHARS} characters). Provide a concise sample prompt.`,
      ),
    );
    process.exitCode = 1;
    return;
  }

  const config = await loadConfig();
  const privateLibraryPath = getPrivateLibraryPath(config);
  const index = await loadLibraryIndex(config.libraryPath);
  const librarySkills = await listLibrarySkills(
    config.libraryPath,
    privateLibraryPath,
    config.extraLibraries,
  );
  const skillByName = new Map(librarySkills.map((s) => [s.name, s]));
  const globalSet = new Set(index.global);

  const candidates = new Map<string, RouteCandidateSkill>();
  let projectDir: string | undefined;

  if (options.all) {
    for (const s of librarySkills) {
      const scopes = [globalSet.has(s.name) ? "global" : "library"];
      if (s.isPrivate) scopes.push("private");
      candidates.set(s.name, {
        name: s.name,
        description: s.description,
        scopes,
      });
    }
  } else {
    projectDir = await resolveProjectDir(options.dir);
    const existing = await loadMergedProjectManifest(projectDir);
    const unmanaged = await discoverProjectUnmanagedSkills(
      projectDir,
      config.libraryPath,
      privateLibraryPath,
      config.extraLibraries,
    );
    const projectTempDir = getProjectTempSkillsDir(projectDir);
    const projectAgentsDir = getProjectAgentsSkillsDir(projectDir);

    const addCandidate = (
      name: string,
      description: string | undefined,
      scope: string,
      preferDescription = false,
    ) => {
      const prev = candidates.get(name);
      if (prev) {
        if (preferDescription) prev.description = description;
        if (!prev.scopes.includes(scope)) prev.scopes.push(scope);
      } else {
        candidates.set(name, { name, description, scopes: [scope] });
      }
    };

    for (const gName of index.global) {
      const info = skillByName.get(gName);
      if (info) addCandidate(gName, info.description, "global");
    }

    for (const [name, entry] of Object.entries(existing.shared?.skills ?? {})) {
      if (entry.mode === "copy" && isSafeSkillSegment(name)) {
        const diskDir = resolveSafeChildPath(projectAgentsDir, name);
        if (await pathExists(diskDir)) {
          const diskInfo = await inspectSkillDir(diskDir);
          addCandidate(name, diskInfo.description, `repo:${entry.mode}`, true);
          continue;
        }
      }
      const info = skillByName.get(name);
      if (info) {
        addCandidate(name, info.description, `repo:${entry.mode}`);
      }
    }

    for (const [name, entry] of Object.entries(existing.local?.skills ?? {})) {
      const label = entry.temp ? "temp" : `local:${entry.mode}`;
      if (entry.temp && isSafeSkillSegment(name)) {
        const tempDir = resolveSafeChildPath(projectTempDir, name);
        if (await pathExists(tempDir)) {
          const tempInfo = await inspectSkillDir(tempDir);
          addCandidate(name, tempInfo.description, label, true);
          continue;
        }
      }
      if (entry.mode === "copy" && !entry.temp && isSafeSkillSegment(name)) {
        const diskDir = resolveSafeChildPath(projectAgentsDir, name);
        if (await pathExists(diskDir)) {
          const diskInfo = await inspectSkillDir(diskDir);
          addCandidate(name, diskInfo.description, label, true);
          continue;
        }
      }
      const info = skillByName.get(name);
      if (info) addCandidate(name, info.description, label);
    }

    for (const u of unmanaged) {
      addCandidate(u.name, u.info.description, "unmanaged");
    }
  }

  const simulation = simulatePromptRouting(prompt, [...candidates.values()]);

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          scope: options.all ? "library" : "active",
          ...(projectDir ? { projectDir } : {}),
          ...simulation,
        },
        null,
        2,
      ),
    );
    return;
  }

  const scopeLabel = options.all
    ? `all library (${simulation.totalEvaluated} skills)`
    : `active (${simulation.totalEvaluated} skills · ${sanitizeTerminalText(path.basename(projectDir!))})`;
  console.log(sectionHeader("skillctl route", scopeLabel));
  console.log(`  ${pc.dim("Prompt:")} ${sanitizeTerminalText(prompt)}`);
  console.log(
    `  ${pc.dim("Keywords:")} ${simulation.promptKeywords.length > 0 ? simulation.promptKeywords.join(", ") : pc.dim("(none extracted)")}`,
  );

  if (simulation.matches.length === 0) {
    console.log(`\n  ${icons.warn} ${pc.yellow("No active skills matched this prompt.")}`);
  } else {
    console.log(`\n  ${pc.bold("Ranked matches")}`);
    const nameWidth = Math.min(28, Math.max(12, ...simulation.matches.map((m) => m.name.length)));
    simulation.matches.forEach((m, idx) => {
      const rank = pc.dim(`${idx + 1}.`);
      const safeName = padEndVisible(pc.bold(sanitizeTerminalText(m.name)), nameWidth);
      const scoreBadge = badge(`${m.score}%`, idx === 0 ? "green" : m.score >= 50 ? "cyan" : "dim");
      const scopeBadges = m.scopes
        .map((rawScope) => {
          const s = sanitizeTerminalText(rawScope);
          return s === "global"
            ? badge("global", "cyan")
            : s === "library"
              ? badge("library", "dim")
              : badge(s, "blue");
        })
        .join(" ");
      const kwText = pc.dim(`matched: ${m.matchedKeywords.join(", ")}`);
      const negNote =
        m.negativeMatches.length > 0
          ? ` ${pc.yellow(`(negative hits: ${m.negativeMatches.join(", ")})`)}`
          : "";
      console.log(`    ${rank} ${safeName} ${scoreBadge} ${scopeBadges}  ${kwText}${negNote}`);
    });
  }

  if (simulation.excluded.length > 0) {
    console.log(`\n  ${pc.bold("Excluded by negative triggers")}`);
    for (const ex of simulation.excluded) {
      console.log(
        `    ${icons.bullet} ${pc.dim(sanitizeTerminalText(ex.name))} ${badge("EXCLUDED", "dim")} ${pc.dim(`negative triggers: ${ex.negativeMatches.join(", ")}`)}`,
      );
    }
  }

  if (simulation.warnings.length > 0) {
    console.log(`\n  ${pc.bold("Ambiguity & collision warnings")}`);
    for (const w of simulation.warnings) {
      console.log(`    ${icons.warn} ${pc.yellow(sanitizeTerminalText(w))}`);
    }
  }
  console.log("");
}
