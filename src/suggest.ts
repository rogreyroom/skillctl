import fs from "node:fs/promises";
import path from "node:path";
import { stripNegativeTriggerClauses } from "./collisions.js";
import { loadMergedProjectManifest } from "./config.js";
import {
  detectProjectGroups,
  fileMatchesPattern,
  scanProjectFacts,
  type ProjectFacts,
} from "./detect.js";
import {
  discoverProjectUnmanagedSkills,
  estimateTokens,
  loadLibraryIndex,
} from "./library.js";
import { getPrivateLibraryPath, normalizePathForCompare } from "./paths.js";
import { sanitizeTerminalText } from "./ui.js";
import type {
  AppConfig,
  LibraryIndex,
  SkillInfo,
  SkillMatchRule,
} from "./types.js";

const MAX_SUGGEST_READ_BYTES = 512 * 1024;

export interface StackCatalogEntry {
  id: string;
  label: string;
  suggestedSkillName: string;
  deps?: string[];
  files?: string[];
  keywords: string[];
  reason: string;
}

export const STACK_CATALOG: StackCatalogEntry[] = [
  {
    id: "nextjs",
    label: "Next.js",
    suggestedSkillName: "nextjs-development",
    deps: ["next"],
    files: ["next.config.*"],
    keywords: ["nextjs", "next.js", "next.config", "app-router"],
    reason: "App Router conventions, caching, and server/client boundaries",
  },
  {
    id: "nuxt",
    label: "Nuxt",
    suggestedSkillName: "nuxt-development",
    deps: ["nuxt"],
    files: ["nuxt.config.*"],
    keywords: ["nuxt", "nuxt.config", "nitro"],
    reason: "Nuxt routing, composables, server routes, and auto-imports",
  },
  {
    id: "react",
    label: "React",
    suggestedSkillName: "react-components",
    deps: ["react"],
    keywords: ["react", "reactjs", "jsx", "tsx"],
    reason: "Component patterns, state management, and performance gotchas",
  },
  {
    id: "vue",
    label: "Vue",
    suggestedSkillName: "vue-components",
    deps: ["vue"],
    keywords: ["vue", "vuejs", "sfc", "pinia"],
    reason: "Vue Composition API patterns and component conventions",
  },
  {
    id: "svelte",
    label: "Svelte",
    suggestedSkillName: "svelte-development",
    deps: ["svelte", "@sveltejs/kit"],
    files: ["svelte.config.*"],
    keywords: ["svelte", "sveltekit"],
    reason: "Svelte runes, SvelteKit loaders, and routing conventions",
  },
  {
    id: "astro",
    label: "Astro",
    suggestedSkillName: "astro-development",
    deps: ["astro"],
    files: ["astro.config.*"],
    keywords: ["astro"],
    reason: "Astro islands, content collections, and static/SSR routing",
  },
  {
    id: "tailwind",
    label: "Tailwind CSS",
    suggestedSkillName: "tailwind-styling",
    deps: ["tailwindcss"],
    files: ["tailwind.config.*"],
    keywords: ["tailwind", "tailwindcss"],
    reason: "Design tokens, utility class conventions, and responsive patterns",
  },
  {
    id: "vitest",
    label: "Vitest",
    suggestedSkillName: "vitest-testing",
    deps: ["vitest"],
    files: ["vitest.config.*"],
    keywords: ["vitest"],
    reason: "Test structure, mocking rules, and verification workflow",
  },
  {
    id: "jest",
    label: "Jest",
    suggestedSkillName: "jest-testing",
    deps: ["jest"],
    files: ["jest.config.*"],
    keywords: ["jest"],
    reason: "Jest test conventions, mocks, and snapshot guidelines",
  },
  {
    id: "playwright",
    label: "Playwright",
    suggestedSkillName: "playwright-e2e",
    deps: ["@playwright/test", "playwright"],
    files: ["playwright.config.*"],
    keywords: ["playwright"],
    reason: "Locator best practices, fixtures, and flake-free E2E tests",
  },
  {
    id: "drizzle",
    label: "Drizzle ORM",
    suggestedSkillName: "drizzle-migrations",
    deps: ["drizzle-orm", "drizzle-kit"],
    files: ["drizzle.config.*"],
    keywords: ["drizzle", "drizzle-orm", "drizzle-kit"],
    reason: "Safe schema edits, migration review, and query conventions",
  },
  {
    id: "prisma",
    label: "Prisma",
    suggestedSkillName: "prisma-migrations",
    deps: ["prisma", "@prisma/client"],
    files: ["prisma/schema.prisma"],
    keywords: ["prisma"],
    reason: "Schema evolution, safe migrations, and client usage",
  },
  {
    id: "supabase",
    label: "Supabase",
    suggestedSkillName: "supabase-workflow",
    deps: ["@supabase/supabase-js", "@supabase/ssr"],
    files: ["supabase/config.toml"],
    keywords: ["supabase", "rls"],
    reason: "RLS policies, edge functions, and local DB migrations",
  },
  {
    id: "stripe",
    label: "Stripe",
    suggestedSkillName: "stripe-billing",
    deps: ["stripe", "@stripe/stripe-js"],
    keywords: ["stripe", "stripe-js"],
    reason: "Idempotent webhooks, subscription lifecycle, and test mode checks",
  },
  {
    id: "docker",
    label: "Docker",
    suggestedSkillName: "docker-containers",
    files: ["Dockerfile", "docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml"],
    keywords: ["docker", "dockerfile", "compose"],
    reason: "Multi-stage builds, layer caching, and local compose workflows",
  },
  {
    id: "terraform",
    label: "Terraform",
    suggestedSkillName: "terraform-infra",
    files: ["main.tf", "terraform.tf", "*.tf"],
    keywords: ["terraform", "hcl", "opentofu"],
    reason: "Plan/apply safety checks, state locking, and module conventions",
  },
  {
    id: "github-actions",
    label: "GitHub Actions",
    suggestedSkillName: "github-actions-ci",
    files: [".github/workflows"],
    keywords: ["github-actions", "github actions", ".github/workflows"],
    reason: "Pinned action versions, least-privilege permissions, and CI caching",
  },
  {
    id: "laravel",
    label: "Laravel",
    suggestedSkillName: "laravel-development",
    deps: ["laravel/framework"],
    files: ["artisan"],
    keywords: ["laravel", "eloquent", "artisan"],
    reason: "Eloquent patterns, artisan commands, and Pest/PHPUnit conventions",
  },
  {
    id: "fastapi",
    label: "FastAPI",
    suggestedSkillName: "fastapi-development",
    deps: ["fastapi"],
    keywords: ["fastapi", "pydantic", "uvicorn"],
    reason: "Pydantic models, dependency injection, and async endpoint patterns",
  },
  {
    id: "pytest",
    label: "Pytest",
    suggestedSkillName: "pytest-testing",
    deps: ["pytest"],
    files: ["pytest.ini", "conftest.py"],
    keywords: ["pytest"],
    reason: "Fixture architecture, parametrization, and test isolation",
  },
  {
    id: "rust",
    label: "Rust / Cargo",
    suggestedSkillName: "rust-development",
    files: ["Cargo.toml"],
    keywords: ["rust", "cargo", "clippy"],
    reason: "Cargo workspace checks, clippy rules, and error handling patterns",
  },
  {
    id: "go",
    label: "Go",
    suggestedSkillName: "go-development",
    files: ["go.mod"],
    keywords: ["golang", "go.mod", "golangci"],
    reason: "Idiomatic Go error handling, table-driven tests, and module hygiene",
  },
  {
    id: "rails",
    label: "Ruby on Rails",
    suggestedSkillName: "rails-development",
    deps: ["rails"],
    keywords: ["rails", "ruby-on-rails", "activerecord"],
    reason: "ActiveRecord conventions, migrations, and RSpec/Minitest workflow",
  },
  {
    id: "flutter",
    label: "Flutter / Dart",
    suggestedSkillName: "flutter-development",
    deps: ["flutter"],
    files: ["pubspec.yaml"],
    keywords: ["flutter", "dart"],
    reason: "Widget architecture, state management, and widget tests",
  },
  {
    id: "swift",
    label: "Swift",
    suggestedSkillName: "swift-development",
    files: ["Package.swift"],
    keywords: ["swift", "swiftui", "xcode"],
    reason: "Swift concurrency, SPM targets, and XCTest/Swift Testing",
  },
  {
    id: "python",
    label: "Python",
    suggestedSkillName: "python-development",
    files: ["pyproject.toml", "requirements.txt"],
    keywords: ["python", "pyproject", "pip", "uv", "ruff"],
    reason: "Python packaging, virtualenvs, typing, and lint/test conventions",
  },
];

export interface StackGapSuggestion {
  id: string;
  label: string;
  suggestedSkillName: string;
  matchedSignals: string[];
  reason: string;
  matchRule: SkillMatchRule;
}

export interface LibraryEnableSuggestion {
  skill: string;
  reasons: string[];
}

export interface ContextExtractionSuggestion {
  file: string;
  fileTokens: number;
  heading: string;
  sectionTokens: number;
  sectionLines: number;
  suggestedSkillName: string;
  reason: string;
}

export interface McpSuggestion {
  server: string;
  configFile: string;
  suggestedSkillName: string;
}

export interface WorkflowCandidateSuggestion {
  source: string;
  label: string;
  suggestedSkillName: string;
  reason: string;
}

export interface InferredMatchRule {
  skill: string;
  rule: SkillMatchRule;
  matchedLabel: string;
}

export interface GroupEnableSuggestion {
  group: string;
  skills: string[];
  reasons: string[];
}

export interface ProjectSuggestions {
  projectDir: string;
  activeSkills: string[];
  groupsToEnable: GroupEnableSuggestion[];
  libraryToEnable: LibraryEnableSuggestion[];
  stackGaps: StackGapSuggestion[];
  contextExtractions: ContextExtractionSuggestion[];
  mcpSuggestions: McpSuggestion[];
  workflowCandidates: WorkflowCandidateSuggestion[];
  inferredMatchRules: InferredMatchRule[];
}

const PROCEDURAL_HEADING_RE =
  /\b(?:migrat\w*|deploy\w*|releas\w*|test\w*|e2e|review\w*|debug\w*|troubleshoot\w*|scaffold\w*|generat\w*|workflow\w*|ci\/?cd|docker|database|db|securit\w*|publish\w*|refactor\w*|onboard\w*|playbook|checklist|runbook|api|component\w*|styling|auth\w*|billing)\b/i;

const INSTRUCTION_FILES = [
  "CLAUDE.md",
  "AGENTS.md",
  ".cursorrules",
  ".github/copilot-instructions.md",
];

const MCP_CONFIG_FILES = [
  ".mcp.json",
  ".cursor/mcp.json",
  ".claude/settings.json",
  ".claude/settings.local.json",
];

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function toKebabCase(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

async function detectCatalogSignals(
  projectDir: string,
  facts: ProjectFacts,
  entry: StackCatalogEntry,
): Promise<string[]> {
  const signals: string[] = [];
  const lowerDeps = new Set([...facts.deps].map((d) => d.toLowerCase()));
  for (const dep of entry.deps ?? []) {
    if (facts.deps.has(dep) || lowerDeps.has(dep.toLowerCase())) {
      signals.push(`dep "${dep}"`);
    }
  }
  const searchDirs = [projectDir, ...facts.workspaces];
  for (const pat of entry.files ?? []) {
    if (pat.includes("/")) {
      for (const dir of searchDirs) {
        try {
          await fs.access(path.join(dir, pat));
          signals.push(`path "${pat}"`);
          break;
        } catch {
          // continue
        }
      }
    } else {
      for (const f of facts.files) {
        if (fileMatchesPattern(f, pat)) {
          signals.push(`file "${f}"`);
          break;
        }
      }
    }
  }
  return signals;
}

function skillMatchesCatalog(
  skill: SkillInfo,
  indexEntry: LibraryIndex["skills"][string] | undefined,
  catalog: StackCatalogEntry,
): boolean {
  const positiveDesc = stripNegativeTriggerClauses(skill.description ?? "");
  const hay = [
    skill.name,
    positiveDesc,
    ...(indexEntry?.match?.deps ?? []),
    ...(indexEntry?.match?.files ?? []),
  ]
    .join(" ")
    .toLowerCase();

  for (const dep of catalog.deps ?? []) {
    if (indexEntry?.match?.deps?.includes(dep)) return true;
  }
  for (const kw of catalog.keywords) {
    const escaped = escapeRegExp(kw);
    if (new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, "i").test(hay)) {
      return true;
    }
  }
  return false;
}

async function analyzeInstructionFiles(
  projectDir: string,
  activeSkills: Set<string>,
): Promise<ContextExtractionSuggestion[]> {
  const suggestions: ContextExtractionSuggestion[] = [];
  const seenRealPaths = new Set<string>();

  for (const relFile of INSTRUCTION_FILES) {
    const fullPath = path.join(projectDir, relFile);
    let content: string;
    try {
      const realPath = normalizePathForCompare(await fs.realpath(fullPath));
      if (seenRealPaths.has(realPath)) continue;
      seenRealPaths.add(realPath);
      const stat = await fs.stat(fullPath);
      if (!stat.isFile() || stat.size > MAX_SUGGEST_READ_BYTES) continue;
      content = await fs.readFile(fullPath, "utf8");
    } catch {
      continue;
    }

    const fileTokens = estimateTokens(content.length);
    const lines = content.split(/\r?\n/);

    // Parse ## and ### sections outside fenced code blocks (tracking fence marker + length)
    const sections: Array<{ heading: string; startLine: number; lines: string[] }> = [];
    let current: { heading: string; startLine: number; lines: string[] } | null = null;
    let fenceChar: "`" | "~" | null = null;
    let fenceLen = 0;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const trimmed = line.trimStart();
      if (!fenceChar) {
        const openMatch = trimmed.match(/^(`{3,}|~{3,})/);
        if (openMatch?.[1]) {
          const fence = openMatch[1];
          const info = trimmed.slice(fence.length);
          // CommonMark: backtick fence info strings cannot contain backticks
          if (fence[0] !== "`" || !info.includes("`")) {
            fenceChar = fence[0] as "`" | "~";
            fenceLen = fence.length;
          }
        }
      } else {
        const closeRe =
          fenceChar === "`"
            ? new RegExp(`^\`{${fenceLen},}[ \\t]*$`)
            : new RegExp(`^~{${fenceLen},}[ \\t]*$`);
        if (closeRe.test(trimmed)) {
          fenceChar = null;
          fenceLen = 0;
        }
      }
      if (!fenceChar) {
        const headingMatch = line.match(/^#{2,3}\s+(.+)$/);
        if (headingMatch) {
          if (current) sections.push(current);
          // Only strip ATX closing hashes preceded by whitespace (preserves `## C#` / `## F#`)
          const cleanedHeading = headingMatch[1]!
            .replace(/\s+#+\s*$/, "")
            .trim();
          current = {
            heading: cleanedHeading,
            startLine: i + 1,
            lines: [],
          };
          continue;
        }
      }
      if (current) {
        current.lines.push(line);
      }
    }
    if (current) sections.push(current);

    for (const sec of sections) {
      if (!sec.heading) continue;
      const bodyText = sec.lines.join("\n").trim();
      const sectionTokens = estimateTokens(bodyText.length);
      const sectionLines = sec.lines.filter((l) => l.trim().length > 0).length;
      const isProcedural = PROCEDURAL_HEADING_RE.test(sec.heading);

      const shouldSuggest =
        (isProcedural && sectionTokens >= 120) ||
        (fileTokens >= 1500 && sectionTokens >= 300);

      if (!shouldSuggest) continue;

      const suggestedName = toKebabCase(sec.heading);
      if (!suggestedName || activeSkills.has(suggestedName)) continue;

      suggestions.push({
        file: relFile,
        fileTokens,
        heading: sec.heading,
        sectionTokens,
        sectionLines,
        suggestedSkillName: suggestedName,
        reason: isProcedural
          ? `Procedural section loaded in every session (~${sectionTokens} tokens) — ideal as an on-demand skill.`
          : `Large section (~${sectionTokens} tokens) inside heavy ${relFile} (~${fileTokens} total tokens).`,
      });
    }
  }

  return suggestions.sort((a, b) => b.sectionTokens - a.sectionTokens);
}

async function analyzeMcpServers(
  projectDir: string,
  activeSkillInfos: SkillInfo[],
): Promise<McpSuggestion[]> {
  const suggestions: McpSuggestion[] = [];
  const seenServers = new Set<string>();
  const activeHaystack = activeSkillInfos
    .map((s) => `${s.name} ${stripNegativeTriggerClauses(s.description ?? "")}`)
    .join(" ")
    .toLowerCase();

  for (const relFile of MCP_CONFIG_FILES) {
    const fullPath = path.join(projectDir, relFile);
    let parsed: unknown;
    try {
      const stat = await fs.stat(fullPath);
      if (!stat.isFile() || stat.size > MAX_SUGGEST_READ_BYTES) continue;
      const raw = await fs.readFile(fullPath, "utf8");
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      continue;
    }
    const servers = (parsed as Record<string, unknown>).mcpServers;
    if (!servers || typeof servers !== "object" || Array.isArray(servers)) {
      continue;
    }

    for (const rawName of Object.keys(servers as Record<string, unknown>)) {
      const clean = toKebabCase(rawName);
      if (!clean || seenServers.has(clean)) continue;
      seenServers.add(clean);

      // Check hyphen, space, and underscore variants in active skills
      const variants = [
        clean,
        clean.replace(/-/g, " "),
        clean.replace(/-/g, "_"),
      ];
      const alreadyCovered = variants.some((v) =>
        new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(v)}(?:$|[^a-z0-9])`, "i").test(
          activeHaystack,
        ),
      );

      if (!alreadyCovered) {
        suggestions.push({
          server: rawName,
          configFile: relFile,
          suggestedSkillName: `${clean}-workflow`,
        });
      }
    }
  }

  return suggestions.sort((a, b) => a.server.localeCompare(b.server));
}

async function analyzeWorkflowCandidates(
  projectDir: string,
  workspaces: string[],
  activeSkills: Set<string>,
): Promise<WorkflowCandidateSuggestion[]> {
  const candidates: WorkflowCandidateSuggestion[] = [];
  const seenNames = new Set<string>();
  const activeNames = [...activeSkills];
  const hasActiveMatching = (re: RegExp): boolean =>
    activeNames.some((n) => re.test(n));

  const pkgDirs = [projectDir, ...workspaces];
  for (const dir of pkgDirs) {
    const pkgPath = path.join(dir, "package.json");
    const relSource =
      path.relative(projectDir, pkgPath).split(path.sep).join("/") ||
      "package.json";
    try {
      const stat = await fs.stat(pkgPath);
      if (!stat.isFile() || stat.size > MAX_SUGGEST_READ_BYTES) continue;
      const raw = await fs.readFile(pkgPath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        continue;
      }
      const rawScripts = (parsed as Record<string, unknown>).scripts;
      if (
        !rawScripts ||
        typeof rawScripts !== "object" ||
        Array.isArray(rawScripts)
      ) {
        continue;
      }

      const interesting: Array<{
        key: string;
        suggestedName: string;
        domainRe: RegExp;
        label: string;
        reason: string;
      }> = [];

      for (const [key, rawCmd] of Object.entries(
        rawScripts as Record<string, unknown>,
      )) {
        if (typeof rawCmd !== "string") continue;
        const cmdPreview = rawCmd.replace(/\s+/g, " ").trim().slice(0, 60);
        if (/\brelease\b/i.test(key)) {
          interesting.push({
            key,
            suggestedName: "release-workflow",
            domainRe: /release/i,
            label: `npm script "${key}"`,
            reason: `Codify release checklist & verification around \`${cmdPreview}\``,
          });
        } else if (/\b(?:migrate|db:push|db:migrate|prisma:migrate)\b/i.test(key)) {
          interesting.push({
            key,
            suggestedName: "database-migrations",
            domainRe: /migrat/i,
            label: `npm script "${key}"`,
            reason: `Safe migration workflow & rollback checks around \`${cmdPreview}\``,
          });
        } else if (/\bdeploy\b/i.test(key)) {
          interesting.push({
            key,
            suggestedName: "deploy-workflow",
            domainRe: /deploy/i,
            label: `npm script "${key}"`,
            reason: `Pre-deploy verification & rollback procedure around \`${cmdPreview}\``,
          });
        } else if (/\b(?:codegen|generate)\b/i.test(key)) {
          interesting.push({
            key,
            suggestedName: "code-generation",
            domainRe: /codegen|generat/i,
            label: `npm script "${key}"`,
            reason: `Regeneration order and verification around \`${cmdPreview}\``,
          });
        }
      }

      for (const item of interesting) {
        if (
          seenNames.has(item.suggestedName) ||
          activeSkills.has(item.suggestedName) ||
          hasActiveMatching(item.domainRe)
        ) {
          continue;
        }
        seenNames.add(item.suggestedName);
        candidates.push({
          source: relSource,
          label: item.label,
          suggestedSkillName: item.suggestedName,
          reason: item.reason,
        });
      }
    } catch {
      // no package.json
    }
  }

  return candidates;
}

export async function inferLibraryMatchRules(
  librarySkills: SkillInfo[],
  index: LibraryIndex,
): Promise<InferredMatchRule[]> {
  const globalSet = new Set(index.global);
  const inferred: InferredMatchRule[] = [];

  for (const skill of librarySkills) {
    if (globalSet.has(skill.name)) continue;
    const existing = index.skills[skill.name]?.match;
    if (existing && ((existing.deps?.length ?? 0) > 0 || (existing.files?.length ?? 0) > 0)) {
      continue;
    }

    const matchedDeps = new Set<string>();
    const matchedFiles = new Set<string>();
    const matchedLabels: string[] = [];
    const positiveDesc = stripNegativeTriggerClauses(skill.description ?? "");
    const nameAndDesc = `${skill.name} ${positiveDesc}`.toLowerCase();

    for (const cat of STACK_CATALOG) {
      const hit = cat.keywords.some((kw) => {
        const escaped = escapeRegExp(kw);
        return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, "i").test(
          nameAndDesc,
        );
      });
      if (!hit) continue;
      for (const d of cat.deps ?? []) matchedDeps.add(d);
      for (const f of cat.files ?? []) matchedFiles.add(f);
      matchedLabels.push(cat.label);
    }

    if (matchedDeps.size > 0 || matchedFiles.size > 0) {
      const rule: SkillMatchRule = {};
      if (matchedDeps.size > 0) rule.deps = [...matchedDeps].sort();
      if (matchedFiles.size > 0) rule.files = [...matchedFiles].sort();
      inferred.push({
        skill: skill.name,
        rule,
        matchedLabel: matchedLabels.join(", "),
      });
    }
  }

  return inferred.sort((a, b) => a.skill.localeCompare(b.skill));
}

export async function analyzeProjectSuggestions(
  projectDir: string,
  config: AppConfig,
  librarySkills: SkillInfo[],
): Promise<ProjectSuggestions> {
  const index = await loadLibraryIndex(config.libraryPath);
  const existing = await loadMergedProjectManifest(projectDir);
  const unmanaged = await discoverProjectUnmanagedSkills(
    projectDir,
    config.libraryPath,
    getPrivateLibraryPath(config),
    config.extraLibraries,
  );
  const facts = await scanProjectFacts(projectDir);

  const skillByName = new Map(librarySkills.map((s) => [s.name, s]));
  const activeSkillSet = new Set<string>([
    ...index.global,
    ...Object.keys(existing.shared?.skills ?? {}),
    ...Object.keys(existing.local?.skills ?? {}),
    ...unmanaged.map((u) => u.name),
  ]);

  const activeSkillInfos: SkillInfo[] = [];
  for (const name of activeSkillSet) {
    const lib = skillByName.get(name);
    if (lib) {
      activeSkillInfos.push(lib);
    } else {
      const unm = unmanaged.find((u) => u.name === name);
      if (unm) activeSkillInfos.push(unm.info);
    }
  }

  const librarySuggestionByName = new Map<string, LibraryEnableSuggestion>();
  const stackGaps: StackGapSuggestion[] = [];

  for (const cat of STACK_CATALOG) {
    const signals = await detectCatalogSignals(projectDir, facts, cat);
    if (signals.length === 0) continue;

    // Already covered by an active skill?
    const coveredByActive = activeSkillInfos.some((s) =>
      skillMatchesCatalog(s, index.skills[s.name], cat),
    );
    if (coveredByActive) continue;

    // Exists in library (not yet enabled in this project)?
    const matchingLibSkills = librarySkills.filter(
      (s) =>
        !activeSkillSet.has(s.name) &&
        skillMatchesCatalog(s, index.skills[s.name], cat),
    );
    if (matchingLibSkills.length > 0) {
      for (const libSkill of matchingLibSkills) {
        const prev = librarySuggestionByName.get(libSkill.name);
        if (prev) {
          prev.reasons = [...new Set([...prev.reasons, ...signals])];
        } else {
          librarySuggestionByName.set(libSkill.name, {
            skill: libSkill.name,
            reasons: [...signals],
          });
        }
      }
      continue;
    }

    const matchRule: SkillMatchRule = {};
    if (cat.deps?.length) matchRule.deps = [...cat.deps];
    if (cat.files?.length) matchRule.files = [...cat.files];

    stackGaps.push({
      id: cat.id,
      label: cat.label,
      suggestedSkillName: cat.suggestedSkillName,
      matchedSignals: signals,
      reason: cat.reason,
      matchRule,
    });
  }

  const availableSkillNames = new Set(librarySkills.map((s) => s.name));
  const matchedGroups = await detectProjectGroups(
    projectDir,
    index,
    availableSkillNames,
    facts,
  );
  const groupsToEnable: GroupEnableSuggestion[] = [];
  const skillsCoveredByGroupSuggestion = new Set<string>();
  for (const gm of matchedGroups) {
    const pendingSkills = gm.skills.filter((s) => !activeSkillSet.has(s));
    if (pendingSkills.length > 0) {
      groupsToEnable.push({
        group: gm.group,
        skills: pendingSkills,
        reasons: gm.reasons,
      });
      for (const s of pendingSkills) {
        skillsCoveredByGroupSuggestion.add(s);
      }
    }
  }

  const libraryToEnable = [...librarySuggestionByName.values()]
    .filter((item) => !skillsCoveredByGroupSuggestion.has(item.skill))
    .sort((a, b) => a.skill.localeCompare(b.skill));

  const [contextExtractions, mcpSuggestions, workflowCandidates, inferredMatchRules] =
    await Promise.all([
      analyzeInstructionFiles(projectDir, activeSkillSet),
      analyzeMcpServers(projectDir, activeSkillInfos),
      analyzeWorkflowCandidates(projectDir, facts.workspaces, activeSkillSet),
      inferLibraryMatchRules(librarySkills, index),
    ]);

  return {
    projectDir,
    activeSkills: [...activeSkillSet].sort(),
    groupsToEnable,
    libraryToEnable,
    stackGaps,
    contextExtractions,
    mcpSuggestions,
    workflowCandidates,
    inferredMatchRules,
  };
}

function sanitizePromptFragment(raw: string): string {
  return sanitizeTerminalText(raw)
    .replace(/[\u200B\u200C\u2060\u00AD\uFEFF]/g, "")
    .replace(/<!--|-->/g, "")
    .replace(/[`[\]]/g, "'")
    .slice(0, 120);
}

export function buildAgentSkillPrompt(suggestions: ProjectSuggestions): string {
  const projectName = sanitizePromptFragment(path.basename(suggestions.projectDir));
  const lines: string[] = [
    `# Create / Improve Agent Skills for \`${projectName}\``,
    "",
    "Use the project facts below to decide which skills to create or extract, then scaffold them into the central library with `skillctl new` and verify with `skillctl doctor` and `skillctl audit`.",
    "",
    "## Already Active Skills (avoid overlap / trigger collisions)",
    suggestions.activeSkills.length > 0
      ? suggestions.activeSkills.map((s) => `- \`${sanitizePromptFragment(s)}\``).join("\n")
      : "- (none)",
    "",
  ];

  if (suggestions.groupsToEnable.length > 0) {
    lines.push("## Matching @group Bundles Already in Your Library");
    for (const grp of suggestions.groupsToEnable) {
      lines.push(
        `- \`@${sanitizePromptFragment(grp.group)}\` (${grp.skills.map((s) => `\`${sanitizePromptFragment(s)}\``).join(", ")}) — matched by ${grp.reasons.map(sanitizePromptFragment).join(", ")} → run \`skillctl add @${sanitizePromptFragment(grp.group)}\``,
      );
    }
    lines.push("");
  }

  if (suggestions.stackGaps.length > 0) {
    lines.push("## Uncovered Stack Areas (candidates for new skills)");
    for (const gap of suggestions.stackGaps) {
      lines.push(
        `- **${gap.label}** (${gap.matchedSignals.map(sanitizePromptFragment).join(", ")}) → suggested name: \`${gap.suggestedSkillName}\` — ${gap.reason}`,
      );
    }
    lines.push("");
  }

  if (suggestions.contextExtractions.length > 0) {
    lines.push("## Always-On Instruction Sections Worth Extracting into On-Demand Skills");
    for (const ext of suggestions.contextExtractions) {
      lines.push(
        `- \`${sanitizePromptFragment(ext.file)}\` → \`## ${sanitizePromptFragment(ext.heading)}\` (~${ext.sectionTokens} tokens) → suggested skill: \`${ext.suggestedSkillName}\``,
      );
    }
    lines.push("");
  }

  if (suggestions.mcpSuggestions.length > 0) {
    lines.push("## Configured MCP Servers Without a Companion Recipe Skill");
    for (const mcp of suggestions.mcpSuggestions) {
      lines.push(
        `- MCP \`${sanitizePromptFragment(mcp.server)}\` (from \`${sanitizePromptFragment(mcp.configFile)}\`) → suggested skill: \`${mcp.suggestedSkillName}\``,
      );
    }
    lines.push("");
  }

  if (suggestions.workflowCandidates.length > 0) {
    lines.push("## Repo Scripts / Workflows Suitable for Playbook Skills");
    for (const wf of suggestions.workflowCandidates) {
      lines.push(
        `- ${sanitizePromptFragment(wf.label)} (\`${sanitizePromptFragment(wf.source)}\`) → suggested skill: \`${wf.suggestedSkillName}\` — ${sanitizePromptFragment(wf.reason)}`,
      );
    }
    lines.push("");
  }

  lines.push(
    "## Authoring Rules (agentskills.io Best Practices)",
    "1. Keep `CLAUDE.md` / `AGENTS.md` lean for always-on facts; extract multi-step procedures, checklists, and scripts into skills.",
    "2. Write `description` in the **third person** with concrete triggers (*what* it does + *when* to use it + optional *when NOT to use it*).",
    "3. Keep `SKILL.md` under 500 lines / ~5000 tokens; put deep references in `references/` and deterministic steps in `scripts/`.",
    "4. Always include **Gotchas** (common pitfalls) and **Verification** (how to prove the work succeeded).",
    "5. Scaffold with `skillctl new <name> --template workflow --deps ... --files ...`, add to the project with `skillctl add <name>`, and validate with `skillctl doctor --strict` and `skillctl audit`.",
  );

  return lines.join("\n");
}
