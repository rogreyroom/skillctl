import { execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import * as p from "@clack/prompts";
import pc from "picocolors";
import YAML from "yaml";
import { loadConfig, loadMergedProjectManifest } from "../config.js";
import {
  ensureLibraryScaffold,
  inspectSkillDir,
  isOfflineMode,
  isValidSkillName,
  isValidTag,
  listLibrarySkills,
  loadLibraryIndex,
  MAX_SKILL_NAME_LENGTH,
  parseTagList,
  refreshRecordedSkillHash,
  saveLibraryIndex,
  VALIDATION_WARN_CODES,
} from "../library.js";
import { pathExists, resolveGitInfo, syncGlobal, syncRaycast } from "../linker.js";

const execFileAsync = promisify(execFile);
import { getLibrarySkillsDir, getPrivateLibraryPath } from "../paths.js";
import { runFindCommand } from "./find.js";
import {
  badge,
  formatSkillRow,
  icons,
  isInteractiveTty,
  renderCard,
  sanitizeTerminalText,
  sectionHeader,
} from "../ui.js";

export type SkillTemplate = "basic" | "workflow" | "scripted" | "reference";

const VALID_TEMPLATES = new Set<SkillTemplate>([
  "basic",
  "workflow",
  "scripted",
  "reference",
]);

export interface NewSkillOptions {
  description?: string;
  deps?: string;
  files?: string;
  tags?: string;
  global?: boolean;
  template?: string;
  withScripts?: boolean;
  withReferences?: boolean;
  withAssets?: boolean;
  license?: string;
  compatibility?: string;
  yes?: boolean;
}

export async function runNewSkillCommand(
  rawName?: string,
  options: NewSkillOptions = {},
): Promise<void> {
  const isInteractive = !options.yes && isInteractiveTty();

  let name = rawName?.trim() ?? "";
  if (!name) {
    if (!isInteractive) {
      console.error(pc.red("Specify a skill name: `skillctl new <name>`"));
      process.exitCode = 1;
      return;
    }
    const answer = await p.text({
      message: "Skill name (kebab-case, e.g. db-migrations):",
      placeholder: "my-new-skill",
      validate: (val) => {
        const trimmed = (val ?? "").trim();
        if (!trimmed) return "Skill name is required.";
        if (!isValidSkillName(trimmed)) {
          return "Use kebab-case (lowercase letters, digits, hyphens).";
        }
        if (trimmed.length > MAX_SKILL_NAME_LENGTH) {
          return `Name must be <= ${MAX_SKILL_NAME_LENGTH} characters.`;
        }
        return undefined;
      },
    });
    if (p.isCancel(answer)) {
      p.cancel("Cancelled.");
      return;
    }
    name = answer.trim();
  }

  if (!isValidSkillName(name)) {
    console.error(
      pc.red(
        `Invalid skill name "${sanitizeTerminalText(name)}". Use kebab-case (lowercase letters, digits, hyphens — e.g. "my-skill").`,
      ),
    );
    process.exitCode = 1;
    return;
  }
  if (name.length > MAX_SKILL_NAME_LENGTH) {
    console.error(
      pc.red(
        `Skill name "${sanitizeTerminalText(name)}" exceeds the ${MAX_SKILL_NAME_LENGTH}-character limit (${name.length}).`,
      ),
    );
    process.exitCode = 1;
    return;
  }

  let parsedTags: string[] = [];
  if (options.tags !== undefined) {
    const { valid, invalid } = parseTagList(options.tags);
    if (invalid.length > 0 || valid.length === 0) {
      console.error(
        pc.red(
          `Invalid tag(s): ${invalid.length > 0 ? invalid.map(sanitizeTerminalText).join(", ") : "(empty)"}. Tags must be kebab-case (<= ${MAX_SKILL_NAME_LENGTH} chars, e.g. "frontend", "ci-cd").`,
        ),
      );
      process.exitCode = 1;
      return;
    }
    parsedTags = valid;
  }

  const config = await loadConfig();
  const skillDir = path.join(getLibrarySkillsDir(config.libraryPath), name);
  const privateSkillDir = path.join(getPrivateLibraryPath(config), name);
  if (await pathExists(skillDir)) {
    console.error(
      pc.red(`Skill "${sanitizeTerminalText(name)}" already exists at ${skillDir}.`),
    );
    process.exitCode = 1;
    return;
  }
  if (await pathExists(privateSkillDir)) {
    console.error(
      pc.red(
        `Skill "${sanitizeTerminalText(name)}" already exists in private-skills/ (${privateSkillDir}) and would shadow a public skill of the same name.`,
      ),
    );
    process.exitCode = 1;
    return;
  }

  let template: SkillTemplate;
  if (options.template !== undefined) {
    const rawTemplate = options.template.trim().toLowerCase();
    if (!VALID_TEMPLATES.has(rawTemplate as SkillTemplate)) {
      console.error(
        pc.red(
          `Invalid template "${sanitizeTerminalText(options.template)}". Supported templates: basic, workflow, scripted, reference.`,
        ),
      );
      process.exitCode = 1;
      return;
    }
    template = rawTemplate as SkillTemplate;
  } else if (isInteractive) {
    const chosenTemplate = await p.select<SkillTemplate>({
      message: "Choose a skill template:",
      options: [
        {
          value: "basic",
          label: "basic",
          hint: "Concise instructions, gotchas, and verification",
        },
        {
          value: "workflow",
          label: "workflow",
          hint: "Structured Explore → Plan → Implement → Verify playbook",
        },
        {
          value: "scripted",
          label: "scripted",
          hint: "Includes executable scripts/run.sh for deterministic steps",
        },
        {
          value: "reference",
          label: "reference",
          hint: "Lean SKILL.md + references/guide.md for progressive disclosure",
        },
      ],
    });
    if (p.isCancel(chosenTemplate)) {
      p.cancel("Cancelled.");
      return;
    }
    template = chosenTemplate;
  } else {
    template = "basic";
  }

  let includeScripts = Boolean(options.withScripts || template === "scripted");
  let includeReferences = Boolean(
    options.withReferences || template === "reference",
  );
  let includeAssets = Boolean(options.withAssets);

  if (
    options.template === undefined &&
    !options.withScripts &&
    !options.withReferences &&
    !options.withAssets &&
    isInteractive
  ) {
    const defaultExtras: string[] = [];
    if (includeScripts) defaultExtras.push("scripts");
    if (includeReferences) defaultExtras.push("references");
    const extras = await p.multiselect({
      message: "Optional folders to scaffold (space to toggle, enter to continue):",
      options: [
        { value: "scripts", label: "scripts/", hint: "executable scripts/run.sh" },
        { value: "references", label: "references/", hint: "on-demand references/guide.md" },
        { value: "assets", label: "assets/", hint: "reusable assets/template.txt" },
      ],
      initialValues: defaultExtras,
      required: false,
    });
    if (p.isCancel(extras)) {
      p.cancel("Cancelled.");
      return;
    }
    const chosenSet = new Set(extras as string[]);
    includeScripts = chosenSet.has("scripts");
    includeReferences = chosenSet.has("references");
    includeAssets = chosenSet.has("assets");
  }

  const title = name
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");

  let description = options.description?.trim();
  if (!description) {
    if (isInteractive) {
      const answer = await p.text({
        message: 'Description (third person — what it does + "Use when..."):',
        placeholder: "Processes ... Use when working with ...",
        validate: (val) =>
          !val || !val.trim()
            ? "Description is required for agents and Raycast."
            : undefined,
      });
      if (p.isCancel(answer)) {
        p.cancel("Cancelled.");
        return;
      }
      description = answer.trim();
    } else if (options.yes) {
      const topic = title.toLowerCase();
      description = `Handles ${topic} workflows and guidelines. Use when working with ${topic}.`;
    } else {
      console.error(
        pc.red(
          'Description is required in non-interactive mode. Pass `-d "<description>"` or `--yes`.',
        ),
      );
      process.exitCode = 1;
      return;
    }
  }

  await ensureLibraryScaffold(config.libraryPath);

  const frontmatterObj: Record<string, string> = {
    name,
    description,
    ...(options.license?.trim() ? { license: options.license.trim() } : {}),
    ...(options.compatibility?.trim()
      ? { compatibility: options.compatibility.trim() }
      : {}),
  };
  const frontmatterYaml = YAML.stringify(frontmatterObj).trimEnd();

  const sections: string[] = [
    `# ${title}`,
    "",
    "## When to Use",
    "",
    description,
    "",
    "## When NOT to Use",
    "",
    "- Clarify out-of-scope tasks here to avoid trigger collisions with neighboring skills.",
  ];

  if (template === "workflow") {
    sections.push(
      "",
      "## Workflow",
      "",
      "1. **Explore:** Inspect relevant files and existing conventions first.",
      "2. **Plan:** Outline concrete changes and edge cases before editing.",
      "3. **Implement:** Make minimal, focused changes following repo rules.",
      "4. **Verify:** Run the verification commands below before finishing.",
    );
  } else {
    sections.push(
      "",
      "## Instructions",
      "",
      "- Add clear, imperative guidelines here. Keep SKILL.md concise (< 500 lines).",
    );
  }

  if (includeScripts) {
    sections.push(
      "",
      "## Scripts",
      "",
      "- Run [scripts/run.sh](scripts/run.sh) for deterministic steps instead of ad-hoc commands.",
    );
  }

  if (includeReferences) {
    sections.push(
      "",
      "## References",
      "",
      "- Consult [references/guide.md](references/guide.md) on demand for detailed rules or schemas.",
    );
  }

  if (includeAssets) {
    sections.push(
      "",
      "## Assets",
      "",
      "- Reuse templates from [assets/template.txt](assets/template.txt).",
    );
  }

  sections.push(
    "",
    "## Gotchas",
    "",
    "- Document recurring pitfalls and edge cases here.",
    "",
    "## Verification",
    "",
    "- Run tests / typecheck / linter to verify the result before reporting completion.",
    "",
  );

  const content = `---\n${frontmatterYaml}\n---\n\n${sections.join("\n")}`;

  await fs.mkdir(skillDir, { recursive: true });
  const skillMdPath = path.join(skillDir, "SKILL.md");
  await fs.writeFile(skillMdPath, content, "utf8");

  const createdExtras: string[] = [];
  if (includeScripts) {
    const scriptsDir = path.join(skillDir, "scripts");
    await fs.mkdir(scriptsDir, { recursive: true });
    const runScriptPath = path.join(scriptsDir, "run.sh");
    await fs.writeFile(
      runScriptPath,
      `#!/usr/bin/env bash\nset -euo pipefail\n\n# Deterministic helper script for ${name}\necho "${name}: replace with your command"\n`,
      "utf8",
    );
    if (process.platform !== "win32") {
      await fs.chmod(runScriptPath, 0o755);
    }
    createdExtras.push("scripts/run.sh");
  }
  if (includeReferences) {
    const refsDir = path.join(skillDir, "references");
    await fs.mkdir(refsDir, { recursive: true });
    await fs.writeFile(
      path.join(refsDir, "guide.md"),
      `# ${title} — Reference Guide\n\nPlace detailed documentation, schemas, or checklists here so SKILL.md stays concise.\n`,
      "utf8",
    );
    createdExtras.push("references/guide.md");
  }
  if (includeAssets) {
    const assetsDir = path.join(skillDir, "assets");
    await fs.mkdir(assetsDir, { recursive: true });
    await fs.writeFile(
      path.join(assetsDir, "template.txt"),
      `# Starter template asset for ${name}\n`,
      "utf8",
    );
    createdExtras.push("assets/template.txt");
  }

  const index = await loadLibraryIndex(config.libraryPath);
  const deps = options.deps
    ? options.deps
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
  const files = options.files
    ? options.files
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [];

  const existingEntry = index.skills[name] ?? {};
  index.skills[name] = {
    ...existingEntry,
    ...(parsedTags.length > 0 ? { tags: parsedTags } : {}),
    ...(deps.length > 0 || files.length > 0
      ? {
          match: {
            ...(deps.length > 0 ? { deps } : {}),
            ...(files.length > 0 ? { files } : {}),
          },
        }
      : {}),
  };

  if (options.global && !index.global.includes(name)) {
    index.global.push(name);
  }

  await saveLibraryIndex(config.libraryPath, index);
  if (options.global) {
    await syncGlobal(config, index);
  }

  console.log(pc.green(`Created skill "${name}" at ${skillMdPath}`));
  if (createdExtras.length > 0) {
    console.log(pc.dim(`  Scaffolded: ${createdExtras.join(", ")}`));
  }
  if (options.global) {
    console.log(pc.cyan(`Linked "${name}" globally.`));
  }
}

export async function runSearchCommand(
  query: string,
  options: {
    remote?: boolean;
    limit?: number;
    owner?: string;
    install?: boolean;
    try?: boolean;
    includeUntrusted?: boolean;
    trustedOnly?: boolean;
    offline?: boolean;
    tag?: string;
    dir?: string;
    json?: boolean;
  } = {},
): Promise<void> {
  if (options.remote) {
    if (options.tag) {
      console.error(
        pc.red("Cannot combine --tag with --remote (tags are local index.yaml metadata)."),
      );
      process.exitCode = 1;
      return;
    }
    await runFindCommand(query, {
      limit: options.limit,
      owner: options.owner,
      install: options.install,
      try: options.try,
      includeUntrusted: options.includeUntrusted,
      trustedOnly: options.trustedOnly,
      offline: options.offline,
      dir: options.dir,
      json: options.json,
    });
    return;
  }
  const tagFilter = options.tag !== undefined ? options.tag.trim() : undefined;
  if (tagFilter !== undefined && !isValidTag(tagFilter)) {
    console.error(
      pc.red(
        `Invalid --tag "${sanitizeTerminalText(tagFilter)}". Tags must be kebab-case (<= ${MAX_SKILL_NAME_LENGTH} chars).`,
      ),
    );
    process.exitCode = 1;
    return;
  }
  const config = await loadConfig();
  const index = await loadLibraryIndex(config.libraryPath);
  const skills = await listLibrarySkills(
    config.libraryPath,
    getPrivateLibraryPath(config),
    config.extraLibraries,
  );
  const needle = query.toLowerCase();
  const globalSet = new Set(index.global);

  const skillGroups = new Map<string, string[]>();
  for (const [groupName, members] of Object.entries(index.groups ?? {})) {
    for (const m of members) {
      const list = skillGroups.get(m) ?? [];
      list.push(`@${groupName}`);
      skillGroups.set(m, list);
    }
  }

  const matches = skills.filter((skill) => {
    const entry =
      !skill.isReadOnly && Object.hasOwn(index.skills, skill.name)
        ? index.skills[skill.name]
        : undefined;
    const tags = entry?.tags ?? [];
    if (tagFilter && !tags.includes(tagFilter)) {
      return false;
    }
    const groups = skill.isReadOnly ? [] : skillGroups.get(skill.name) ?? [];
    const haystack = [
      skill.name,
      skill.description ?? "",
      ...(entry?.match?.deps ?? []),
      ...(entry?.match?.files ?? []),
      ...groups,
      ...tags,
      ...tags.map((t) => `#${t}`),
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(needle);
  });

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          query,
          ...(tagFilter ? { tag: tagFilter } : {}),
          ...(isOfflineMode(options.offline) ? { offline: true } : {}),
          count: matches.length,
          results: matches.map((s) => ({
            name: s.name,
            description: s.description ?? null,
            private: Boolean(s.isPrivate),
            global: globalSet.has(s.name),
            groups: skillGroups.get(s.name) ?? [],
            tags: Object.hasOwn(index.skills, s.name)
              ? index.skills[s.name]?.tags ?? []
              : [],
          })),
        },
        null,
        2,
      ),
    );
    return;
  }

  if (matches.length === 0) {
    const tagSuffix = tagFilter ? ` with tag #${sanitizeTerminalText(tagFilter)}` : "";
    console.log(
      pc.yellow(`No skills matching "${sanitizeTerminalText(query)}"${tagSuffix}.`),
    );
    return;
  }

  console.log(
    sectionHeader(
      `Search: "${sanitizeTerminalText(query)}"${tagFilter ? ` (#${sanitizeTerminalText(tagFilter)})` : ""}`,
      `${matches.length} match(es)`,
    ),
  );
  const nameWidth = Math.min(
    30,
    Math.max(14, ...matches.map((s) => s.name.length)),
  );
  for (const skill of matches) {
    const badges: string[] = [];
    if (skill.isPrivate) badges.push(badge("private", "yellow"));
    if (globalSet.has(skill.name)) badges.push(badge("global", "cyan"));
    for (const g of skillGroups.get(skill.name) ?? []) {
      badges.push(badge(g, "magenta"));
    }
    const ownTags = Object.hasOwn(index.skills, skill.name)
      ? index.skills[skill.name]?.tags ?? []
      : [];
    for (const t of ownTags) {
      badges.push(badge(`#${t}`, "dim"));
    }
    console.log(
      formatSkillRow({
        name: skill.name,
        nameWidth,
        badges,
        description: skill.description,
      }),
    );
  }
  console.log("");
}

export async function runInfoCommand(
  skillName?: string,
  options: { json?: boolean } = {},
): Promise<void> {
  const config = await loadConfig();
  const index = await loadLibraryIndex(config.libraryPath);
  const skills = await listLibrarySkills(
    config.libraryPath,
    getPrivateLibraryPath(config),
    config.extraLibraries,
  );

  let targetName = skillName?.trim();
  if (!targetName) {
    if (options.json || !isInteractiveTty()) {
      console.error(pc.red("Specify a skill name: `skillctl info <skill>`"));
      process.exitCode = 1;
      return;
    }
    if (skills.length === 0) {
      console.log(pc.yellow("No skills found in library."));
      return;
    }
    const chosen = await p.select({
      message: "Select a skill to inspect:",
      options: skills.map((s) => ({
        value: s.name,
        label: sanitizeTerminalText(s.name),
        hint: s.description
          ? sanitizeTerminalText(s.description).slice(0, 60)
          : undefined,
      })),
    });
    if (p.isCancel(chosen)) {
      p.cancel("Cancelled.");
      return;
    }
    targetName = String(chosen);
  }

  const skill = skills.find((s) => s.name === targetName);

  if (!skill) {
    console.error(
      pc.red(`Skill "${sanitizeTerminalText(targetName)}" not found in library.`),
    );
    process.exitCode = 1;
    return;
  }

  const entry = Object.hasOwn(index.skills, targetName)
    ? index.skills[targetName]
    : undefined;
  const isGlobal = index.global.includes(targetName);
  const isRaycastPinned = config.raycast.pinned.includes(targetName);
  const groups = Object.entries(index.groups ?? {})
    .filter(([, members]) => members.includes(targetName))
    .map(([g]) => `@${g}`);

  const usedIn: Array<{ projectDir: string; scope: string }> = [];
  for (const projectDir of config.trackedProjects) {
    let existing;
    try {
      existing = await loadMergedProjectManifest(projectDir);
    } catch {
      continue;
    }
    if (existing.shared?.skills[targetName]) {
      usedIn.push({
        projectDir,
        scope: `repo:${existing.shared.skills[targetName].mode}`,
      });
    }
    if (existing.local?.skills[targetName]) {
      usedIn.push({
        projectDir,
        scope: `local:${existing.local.skills[targetName].mode}`,
      });
    }
  }

  const tags = entry?.tags ?? [];

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          name: skill.name,
          dirPath: skill.dirPath,
          skillMdPath: skill.skillMdPath,
          private: Boolean(skill.isPrivate),
          readOnly: Boolean(skill.isReadOnly),
          sourceLibrary: skill.sourceLibrary ?? null,
          description: skill.description ?? null,
          global: isGlobal,
          raycastPinned: isRaycastPinned,
          groups,
          tags,
          contextSize: {
            estimatedTokens: skill.estimatedTokens ?? 0,
            bodyLines: skill.bodyLines ?? 0,
            descriptionChars: skill.descriptionChars ?? 0,
            hasScripts: Boolean(skill.hasScripts),
            hasReferences: Boolean(skill.hasReferences),
            hasAssets: Boolean(skill.hasAssets),
            hasEvals: Boolean(skill.hasEvals),
          },
          license: skill.license ?? null,
          compatibility: skill.compatibility ?? null,
          allowedTools: skill.allowedTools ?? null,
          source: entry?.source ?? null,
          commit: entry?.commit ?? null,
          pinned: Boolean(entry?.pinned),
          ref: entry?.ref ?? null,
          match: entry?.match ?? null,
          auditIgnore: entry?.auditIgnore ?? [],
          doctorIgnore: entry?.doctorIgnore ?? [],
          usedIn,
          issues: skill.issues.map((i) => ({
            code: i.code,
            severity: VALIDATION_WARN_CODES.has(i.code) ? "warn" : "error",
            message: i.message,
            ...(i.relPath ? { relPath: i.relPath } : {}),
          })),
        },
        null,
        2,
      ),
    );
    return;
  }

  const rows: Array<[string, string]> = [
    ["Path", pc.dim(skill.skillMdPath)],
    ...(skill.isReadOnly && skill.sourceLibrary
      ? [
          [
            "Overlay",
            `${badge("read-only", "blue")} ${pc.dim(sanitizeTerminalText(skill.sourceLibrary))}`,
          ] as [string, string],
        ]
      : []),
    ...(skill.isPrivate
      ? [
          [
            "Visibility",
            `${badge("private", "yellow")} ${pc.dim("(local-only, never copied to repos)")}`,
          ] as [string, string],
        ]
      : []),
    [
      "Description",
      skill.description
        ? sanitizeTerminalText(skill.description)
        : pc.yellow("(missing)"),
    ],
    ["Global", isGlobal ? badge("global", "cyan") : pc.dim("no")],
  ];
  const sizeParts = [
    `~${skill.estimatedTokens ?? 0} tokens`,
    ...(skill.bodyLines !== undefined ? [`${skill.bodyLines} lines`] : []),
    `${skill.descriptionChars ?? 0}/1024 desc chars`,
  ];
  const extras: string[] = [];
  if (skill.hasScripts) extras.push(badge("scripts/", "blue"));
  if (skill.hasReferences) extras.push(badge("references/", "blue"));
  if (skill.hasAssets) extras.push(badge("assets/", "blue"));
  if (skill.hasEvals) extras.push(badge("evals.yaml", "cyan"));
  rows.push([
    "Context size",
    `${pc.dim(sizeParts.join(" · "))}${extras.length > 0 ? ` ${extras.join(" ")}` : ""}`,
  ]);

  if (skill.license) {
    rows.push(["License", sanitizeTerminalText(skill.license)]);
  }
  if (skill.compatibility) {
    rows.push(["Compatibility", sanitizeTerminalText(skill.compatibility)]);
  }
  if (skill.allowedTools) {
    rows.push(["Allowed tools", pc.dim(sanitizeTerminalText(skill.allowedTools))]);
  }
  if (isRaycastPinned) {
    rows.push(["Raycast", badge("pinned", "magenta")]);
  }
  if (groups.length > 0) {
    rows.push(["Groups", groups.map((g) => badge(g, "magenta")).join(" ")]);
  }
  if (tags.length > 0) {
    rows.push(["Tags", tags.map((t) => badge(`#${sanitizeTerminalText(t)}`, "dim")).join(" ")]);
  }
  if (entry?.source || entry?.pinned) {
    const commitSuffix = entry.commit
      ? ` ${pc.dim(`@${entry.commit.slice(0, 7)}`)}`
      : "";
    const pinSuffix = entry.pinned
      ? ` ${badge(entry.ref ? `pinned:${sanitizeTerminalText(entry.ref)}` : "pinned", "cyan")}`
      : "";
    rows.push([
      "Source",
      `${pc.dim(sanitizeTerminalText(entry.source ?? "(local)"))}${commitSuffix}${pinSuffix}`,
    ]);
  }
  if (entry?.match) {
    const parts: string[] = [];
    if (entry.match.deps?.length) {
      parts.push(`deps=[${entry.match.deps.join(", ")}]`);
    }
    if (entry.match.files?.length) {
      parts.push(`files=[${entry.match.files.join(", ")}]`);
    }
    if (parts.length > 0) {
      rows.push(["Match rules", pc.dim(parts.join(" "))]);
    }
  }
  if (usedIn.length > 0) {
    rows.push([
      "Used in",
      usedIn
        .map((u) => `${path.basename(u.projectDir)} ${pc.dim(`[${u.scope}]`)}`)
        .join(pc.dim(", ")),
    ]);
  } else {
    rows.push(["Used in", pc.dim("(no tracked projects)")]);
  }

  console.log("");
  console.log(renderCard(skill.name, rows));
  if (skill.issues.length > 0) {
    console.log("");
    for (const i of skill.issues) {
      const isWarn = VALIDATION_WARN_CODES.has(i.code);
      const icon = isWarn ? icons.warn : icons.err;
      const msg = sanitizeTerminalText(i.message);
      console.log(`  ${icon} ${isWarn ? pc.yellow(msg) : pc.red(msg)}`);
    }
  }
  console.log("");
}

function splitCommandArgs(cmd: string): string[] {
  const args: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === "\\" && quote === '"' && i + 1 < cmd.length) {
        current += cmd[++i]!;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current.length > 0) {
        args.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current.length > 0) args.push(current);
  return args;
}

export async function runEditCommand(skillName?: string): Promise<void> {
  const config = await loadConfig();
  const skills = await listLibrarySkills(
    config.libraryPath,
    getPrivateLibraryPath(config),
    config.extraLibraries,
  );

  if (skills.length === 0) {
    console.log(pc.yellow("No skills found in library."));
    return;
  }

  let targetName = skillName;
  if (!targetName) {
    if (!isInteractiveTty()) {
      console.error(
        pc.red(
          "Provide a skill name (`skillctl edit <skill>`) in non-interactive mode.",
        ),
      );
      process.exitCode = 1;
      return;
    }
    const chosen = await p.select({
      message: "Select a skill to edit:",
      options: skills.map((s) => ({
        value: s.name,
        label: s.name,
        hint: s.description ? sanitizeTerminalText(s.description) : undefined,
      })),
    });
    if (p.isCancel(chosen)) {
      p.cancel("Cancelled.");
      return;
    }
    targetName = String(chosen);
  }

  const skill = skills.find((s) => s.name === targetName);
  if (!skill) {
    console.error(
      pc.red(
        `Skill "${sanitizeTerminalText(targetName)}" not found in library.`,
      ),
    );
    process.exitCode = 1;
    return;
  }
  if (skill.isReadOnly) {
    console.error(
      pc.red(
        `Skill "${sanitizeTerminalText(targetName)}" comes from read-only extra library (${sanitizeTerminalText(skill.sourceLibrary ?? "")}) and cannot be edited.`,
      ),
    );
    process.exitCode = 1;
    return;
  }

  const defaultEditor = process.platform === "win32" ? "notepad" : "vi";
  const editorCmd = process.env.VISUAL || process.env.EDITOR || defaultEditor;
  const parts = splitCommandArgs(editorCmd);
  const bin = parts[0] || defaultEditor;
  const args = [...parts.slice(1), skill.skillMdPath];

  const exitCode = await new Promise<number>((resolve, reject) => {
    const useWinShell = process.platform === "win32" && !path.extname(bin);
    const quoteWinArg = (arg: string): string =>
      /[\s"&|<>^()]/.test(arg) ? `"${arg.replace(/"/g, '""')}"` : arg;
    const child = useWinShell
      ? spawn(quoteWinArg(bin), args.map(quoteWinArg), {
          stdio: "inherit",
          shell: true,
        })
      : spawn(bin, args, { stdio: "inherit" });
    child.on("error", reject);
    child.on("exit", (code) => resolve(code ?? 0));
  });
  if (exitCode !== 0) {
    console.error(
      pc.yellow(`Editor "${sanitizeTerminalText(bin)}" exited with code ${exitCode}.`),
    );
    process.exitCode = 1;
  }

  // Post-edit validation so Raycast never silently drops a broken edit
  await refreshRecordedSkillHash(config.libraryPath, skill.name, skill.dirPath, {
    onlyIfTracked: true,
  });
  const updated = await inspectSkillDir(skill.dirPath);
  if (updated.issues.length === 0) {
    console.log(
      `${icons.ok} ${pc.green(`${updated.name}/SKILL.md is valid.`)}`,
    );
  } else {
    const hasErrors = updated.issues.some(
      (i) => !VALIDATION_WARN_CODES.has(i.code),
    );
    console.log(
      `${icons.warn} ${pc.yellow(`Validation issues in ${updated.name}/SKILL.md:`)}`,
    );
    for (const issue of updated.issues) {
      const isWarn = VALIDATION_WARN_CODES.has(issue.code);
      const icon = isWarn ? icons.warn : icons.err;
      const msg = sanitizeTerminalText(issue.message);
      console.log(`  ${icon} ${isWarn ? pc.yellow(msg) : pc.red(msg)}`);
    }
    if (hasErrors) {
      process.exitCode = 1;
    }
  }
}

export async function runLibrarySyncCommand(options: {
  push?: boolean;
  offline?: boolean;
} = {}): Promise<void> {
  if (isOfflineMode(options.offline)) {
    console.error(
      pc.red(
        "Cannot run `skillctl library sync` in --offline mode (git pull/push requires network). Re-run without --offline when online, or run `skillctl global sync` locally.",
      ),
    );
    process.exitCode = 1;
    return;
  }
  const config = await loadConfig();
  const gitInfo = await resolveGitInfo(config.libraryPath);

  if (!gitInfo) {
    console.error(
      pc.red(
        `Library at ${config.libraryPath} is not a git repository. Initialize git there first to use \`skillctl library sync\`.`,
      ),
    );
    process.exitCode = 1;
    return;
  }

  console.log(pc.dim(`Pulling latest changes in ${config.libraryPath}...`));
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["pull", "--rebase", "--autostash"],
      { cwd: config.libraryPath },
    );
    if (stdout.trim()) {
      console.log(pc.dim(stdout.trim()));
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(pc.red(`git pull failed: ${msg}`));
    process.exitCode = 1;
    return;
  }

  if (options.push) {
    console.log(pc.dim(`Pushing changes in ${config.libraryPath}...`));
    try {
      await execFileAsync("git", ["push"], { cwd: config.libraryPath });
      console.log(`${icons.ok} ${pc.green("Pushed library commits.")}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(pc.red(`git push failed: ${msg}`));
      process.exitCode = 1;
      return;
    }
  }

  const index = await loadLibraryIndex(config.libraryPath);
  const globalRes = await syncGlobal(config, index);
  await syncRaycast(config, index);

  console.log(
    `${icons.ok} ${pc.green(`Library synced (${globalRes.linked.length} global skill(s) linked, ${globalRes.removed.length} removed).`)}`,
  );
}

export interface ExportPluginOptions {
  name?: string;
  owner?: string;
  description?: string;
  version?: string;
  dryRun?: boolean;
  json?: boolean;
}

function toKebabFallback(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "agent-skills";
}

export async function runLibraryExportPluginCommand(
  options: ExportPluginOptions = {},
): Promise<void> {
  const config = await loadConfig();
  const libraryDir = config.libraryPath;
  const index = await loadLibraryIndex(libraryDir);
  const allSkills = await listLibrarySkills(
    libraryDir,
    getPrivateLibraryPath(config),
  );
  const skills = allSkills.filter((s) => !s.isPrivate);
  const skippedPrivateCount = allSkills.length - skills.length;

  // Warn if any skill marked private still sits physically inside public skills/ (which plugin.json exposes)
  const publicSkillsDir = getLibrarySkillsDir(libraryDir);
  const privateInPublicDir: string[] = [];
  for (const s of allSkills) {
    if (!s.isPrivate) continue;
    if (await pathExists(path.join(publicSkillsDir, s.name))) {
      privateInPublicDir.push(s.name);
    }
  }
  if (privateInPublicDir.length > 0 && !options.json) {
    console.warn(
      pc.yellow(
        `Warning: private skill(s) physically exist inside ${publicSkillsDir} (${privateInPublicDir.join(", ")}) which plugin.json exposes via "./skills". Run \`skillctl private add <skill>\` or \`skillctl doctor --fix\` first.`,
      ),
    );
  }

  if (skills.length === 0) {
    console.error(
      pc.red(
        skippedPrivateCount > 0
          ? `No public skills found in ${libraryDir} (${skippedPrivateCount} private skill(s) are always excluded from plugin exports).`
          : `No skills found in library at ${libraryDir}.`,
      ),
    );
    process.exitCode = 1;
    return;
  }

  const pluginName = options.name
    ? toKebabFallback(options.name)
    : toKebabFallback(path.basename(libraryDir));

  let ownerName = options.owner?.trim();
  if (!ownerName) {
    try {
      const { stdout } = await execFileAsync("git", ["config", "user.name"], {
        cwd: libraryDir,
      });
      ownerName = stdout.trim();
    } catch {
      // ignore
    }
  }
  if (!ownerName) {
    ownerName = process.env.USER || process.env.USERNAME || "maintainer";
  }

  const version = options.version?.trim() || "1.0.0";
  const description =
    options.description?.trim() ||
    `AI agent skills library (${skills.length} skills) managed by skillctl.`;

  const availableNames = new Set(skills.map((s) => s.name));
  const allSkillPaths = skills.map((s) => `./skills/${s.name}`).sort();

  const marketplacePlugins: Array<{
    name: string;
    description: string;
    source: string;
    strict: boolean;
    skills: string[];
  }> = [
    {
      name: pluginName,
      description,
      source: "./",
      strict: false,
      skills: allSkillPaths,
    },
  ];

  for (const [groupName, members] of Object.entries(index.groups ?? {}).sort(
    ([a], [b]) => a.localeCompare(b),
  )) {
    const validMembers = members.filter((m) => availableNames.has(m)).sort();
    if (validMembers.length === 0) continue;
    if (groupName === pluginName) continue;
    marketplacePlugins.push({
      name: groupName,
      description: `Skill bundle @${groupName} (${validMembers.length} skills)`,
      source: "./",
      strict: false,
      skills: validMembers.map((m) => `./skills/${m}`),
    });
  }

  const marketplaceJson = {
    name: pluginName,
    owner: { name: ownerName },
    metadata: { description, version },
    plugins: marketplacePlugins,
  };

  const pluginJson = {
    $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
    name: pluginName,
    version,
    description,
    author: { name: ownerName },
    skills: "./skills",
  };

  const marketplacePath = path.join(
    libraryDir,
    ".claude-plugin",
    "marketplace.json",
  );
  const pluginPath = path.join(libraryDir, "plugin.json");

  if (!options.dryRun) {
    await fs.mkdir(path.dirname(marketplacePath), { recursive: true });
    await fs.writeFile(
      marketplacePath,
      JSON.stringify(marketplaceJson, null, 2) + "\n",
      "utf8",
    );
    await fs.writeFile(
      pluginPath,
      JSON.stringify(pluginJson, null, 2) + "\n",
      "utf8",
    );
  }

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          dryRun: Boolean(options.dryRun),
          files: [marketplacePath, pluginPath],
          marketplace: marketplaceJson,
          plugin: pluginJson,
        },
        null,
        2,
      ),
    );
    return;
  }

  const verb = options.dryRun ? "Would write" : "Exported";
  console.log(
    `${icons.ok} ${pc.green(`${verb} Claude & Cursor plugin manifests (${marketplacePlugins.length} plugin collection(s), ${skills.length} skill(s)):`)}`,
  );
  console.log(`  ${pc.dim("•")} ${marketplacePath}`);
  console.log(`  ${pc.dim("•")} ${pluginPath}`);
}
