import path from "node:path";
import * as p from "@clack/prompts";
import pc from "picocolors";
import { loadConfig } from "../config.js";
import { runDoctor, runDoctorAll, runDoctorWorkspaces } from "../doctor.js";
import {
  DOCTOR_IGNORE_CODES,
  isOfflineMode,
  isValidDoctorIgnoreCode,
  listLibrarySkills,
  loadLibraryIndex,
  saveLibraryIndex,
} from "../library.js";
import { findEnclosingGitRepo, resolveGitInfo } from "../linker.js";
import {
  getPrivateLibraryPath,
  isPathInside,
  resolvePathThroughExistingAncestor,
  resolveProjectDir,
} from "../paths.js";
import type { DoctorIssue } from "../types.js";
import {
  badge,
  formatGitHubAnnotation,
  icons,
  isInteractiveTty,
  sanitizeTerminalText,
  sectionHeader,
} from "../ui.js";

export type DoctorOutputFormat = "text" | "json" | "github";

export interface DoctorCommandOptions {
  fix?: boolean;
  all?: boolean;
  workspaces?: boolean;
  strict?: boolean;
  ci?: boolean;
  allowlist?: boolean;
  noAllowlist?: boolean;
  offline?: boolean;
  ignore?: boolean | string;
  unignore?: boolean | string;
  format?: DoctorOutputFormat | string;
  dir?: string;
  json?: boolean;
}

function parseExplicitDoctorCodes(raw: string): {
  valid: string[];
  invalid: string[];
} {
  const parts = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const valid: string[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  for (const code of parts) {
    if (seen.has(code)) continue;
    seen.add(code);
    if (isValidDoctorIgnoreCode(code)) {
      valid.push(code);
    } else {
      invalid.push(code);
    }
  }
  return { valid, invalid };
}

async function toAnnotationFilePath(
  absOrRelFile: string | undefined,
  baseDir: string,
): Promise<string | undefined> {
  if (!absOrRelFile) return undefined;
  const [resolved, canonicalBase] = await Promise.all([
    resolvePathThroughExistingAncestor(path.resolve(absOrRelFile)),
    resolvePathThroughExistingAncestor(path.resolve(baseDir)),
  ]);
  if (isPathInside(resolved, canonicalBase)) {
    return path.relative(canonicalBase, resolved).replace(/\\/g, "/");
  }
  // Never leak host or private-library absolute paths into CI annotations
  return undefined;
}

function getOwnSkillEntry(
  index: Awaited<ReturnType<typeof loadLibraryIndex>>,
  name: string,
) {
  return Object.hasOwn(index.skills, name) ? index.skills[name] : undefined;
}

export async function runDoctorCommand(
  skillNamesOrOptions?: string[] | DoctorCommandOptions,
  maybeOptions?: DoctorCommandOptions,
): Promise<void> {
  const skillNames: string[] = Array.isArray(skillNamesOrOptions)
    ? skillNamesOrOptions
    : [];
  const options: DoctorCommandOptions = Array.isArray(skillNamesOrOptions)
    ? maybeOptions ?? {}
    : skillNamesOrOptions ?? {};

  if (options.ignore !== undefined && options.unignore !== undefined) {
    console.error(
      pc.red("Cannot combine --ignore and --unignore in the same command."),
    );
    process.exitCode = 1;
    return;
  }

  let outputFormat: DoctorOutputFormat = options.json ? "json" : "text";
  if (options.format !== undefined) {
    const normalized = String(options.format).trim().toLowerCase();
    if (
      normalized !== "text" &&
      normalized !== "json" &&
      normalized !== "github"
    ) {
      console.error(
        pc.red(
          `Invalid --format "${sanitizeTerminalText(String(options.format))}". Expected: text, json, github.`,
        ),
      );
      process.exitCode = 1;
      return;
    }
    if (options.json && normalized !== "json") {
      console.error(
        pc.red(`Cannot combine --json with --format ${normalized}.`),
      );
      process.exitCode = 1;
      return;
    }
    outputFormat = normalized;
  }

  if (options.fix && outputFormat === "github") {
    console.error(
      pc.red("Cannot combine --fix with --format github (CI annotation mode is read-only)."),
    );
    process.exitCode = 1;
    return;
  }

  if (
    (options.ignore !== undefined || options.unignore !== undefined) &&
    (options.fix || outputFormat === "github")
  ) {
    console.error(
      pc.red(
        "Cannot combine --ignore or --unignore with --fix or --format github.",
      ),
    );
    process.exitCode = 1;
    return;
  }

  const isOffline = isOfflineMode(options.offline);
  const config = await loadConfig();
  const privateLibraryPath = getPrivateLibraryPath(config);
  const index = await loadLibraryIndex(config.libraryPath);
  const librarySkills = await listLibrarySkills(
    config.libraryPath,
    privateLibraryPath,
    config.extraLibraries,
  );
  const skillByName = new Map(librarySkills.map((s) => [s.name, s]));

  // Handle ergonomic invocation `skillctl doctor --ignore skill-a [skill-b]` where
  // Commander consumes the first skill name as the optional argument to --ignore / --unignore.
  let effectiveSkillNames = [...skillNames];
  let ignoreOpt = options.ignore;
  let unignoreOpt = options.unignore;

  if (
    typeof ignoreOpt === "string" &&
    !ignoreOpt.includes(",") &&
    !isValidDoctorIgnoreCode(ignoreOpt) &&
    skillByName.has(ignoreOpt)
  ) {
    effectiveSkillNames = [ignoreOpt, ...effectiveSkillNames];
    ignoreOpt = true;
  }
  if (
    typeof unignoreOpt === "string" &&
    !unignoreOpt.includes(",") &&
    !isValidDoctorIgnoreCode(unignoreOpt) &&
    (skillByName.has(unignoreOpt) ||
      Boolean(getOwnSkillEntry(index, unignoreOpt)?.doctorIgnore?.length))
  ) {
    effectiveSkillNames = [unignoreOpt, ...effectiveSkillNames];
    unignoreOpt = true;
  }

  if (outputFormat === "json" && (ignoreOpt === true || unignoreOpt === true)) {
    console.error(
      pc.red(
        "Interactive --ignore / --unignore cannot be combined with --json. Pass explicit warning codes (e.g. `skillctl doctor <skill> --ignore skill-body-too-large --json`).",
      ),
    );
    process.exitCode = 1;
    return;
  }

  // Non-interactive `--ignore <code1,code2>`
  if (typeof ignoreOpt === "string") {
    const { valid, invalid } = parseExplicitDoctorCodes(ignoreOpt);
    if (invalid.length > 0 || valid.length === 0) {
      console.error(
        pc.red(
          `Invalid doctor warning code(s): ${invalid.map(sanitizeTerminalText).join(", ") || "(empty)"}. Wildcards and error codes are not allowed.`,
        ),
      );
      console.error(
        pc.dim(`Valid doctorIgnore codes: ${DOCTOR_IGNORE_CODES.join(", ")}`),
      );
      process.exitCode = 1;
      return;
    }
    if (effectiveSkillNames.length === 0) {
      console.error(
        pc.red(
          "Specify target skill name(s) when passing explicit warning codes (e.g. `skillctl doctor <skill> --ignore skill-body-too-large`), or run `skillctl doctor --ignore` interactively.",
        ),
      );
      process.exitCode = 1;
      return;
    }

    const unknownSkills = effectiveSkillNames.filter((n) => !skillByName.has(n));
    if (unknownSkills.length > 0) {
      console.error(
        pc.red(
          `Skill(s) not found in library: ${unknownSkills.map(sanitizeTerminalText).join(", ")}`,
        ),
      );
      process.exitCode = 1;
      return;
    }

    const readOnlySkills = effectiveSkillNames.filter(
      (n) => skillByName.get(n)?.isReadOnly,
    );
    if (readOnlySkills.length > 0) {
      console.error(
        pc.red(
          `Cannot save doctorIgnore for read-only overlay skill(s): ${readOnlySkills.map(sanitizeTerminalText).join(", ")}.`,
        ),
      );
      process.exitCode = 1;
      return;
    }

    const updated: Array<{ skill: string; added: string[] }> = [];
    for (const name of effectiveSkillNames) {
      const prevEntry = getOwnSkillEntry(index, name);
      const existing = prevEntry?.doctorIgnore ?? [];
      const existingSet = new Set(existing);
      const added = valid.filter((c) => !existingSet.has(c));
      const merged = [...new Set([...existing, ...valid])].sort();
      index.skills[name] = {
        ...(prevEntry ?? {}),
        doctorIgnore: merged,
      };
      updated.push({ skill: name, added });
    }
    await saveLibraryIndex(config.libraryPath, index);

    if (outputFormat === "json") {
      console.log(JSON.stringify({ action: "ignore", updated }, null, 2));
      return;
    }
    for (const item of updated) {
      console.log(
        `${icons.ok} ${pc.green(`Updated doctorIgnore for "${sanitizeTerminalText(item.skill)}" in index.yaml`)} ${pc.dim(`(${(index.skills[item.skill]?.doctorIgnore ?? []).join(", ")})`)}`,
      );
    }
    return;
  }

  // `--unignore` (explicit or interactive)
  if (unignoreOpt !== undefined) {
    if (typeof unignoreOpt === "string") {
      const { valid, invalid } = parseExplicitDoctorCodes(unignoreOpt);
      if (invalid.length > 0 || valid.length === 0) {
        console.error(
          pc.red(
            `Invalid doctor warning code(s): ${invalid.map(sanitizeTerminalText).join(", ") || "(empty)"}.`,
          ),
        );
        console.error(
          pc.dim(`Valid doctorIgnore codes: ${DOCTOR_IGNORE_CODES.join(", ")}`),
        );
        process.exitCode = 1;
        return;
      }
      if (effectiveSkillNames.length === 0) {
        console.error(
          pc.red(
            "Specify target skill name(s) when passing explicit warning codes (e.g. `skillctl doctor <skill> --unignore skill-body-too-large`), or run `skillctl doctor --unignore` interactively.",
          ),
        );
        process.exitCode = 1;
        return;
      }

      const removeSet = new Set(valid);
      const updated: Array<{ skill: string; removed: string[] }> = [];
      for (const name of effectiveSkillNames) {
        const entry = getOwnSkillEntry(index, name);
        const existing = entry?.doctorIgnore ?? [];
        const removed = existing.filter((c) => removeSet.has(c));
        const remaining = existing.filter((c) => !removeSet.has(c));
        if (entry) {
          if (remaining.length > 0) {
            entry.doctorIgnore = remaining;
          } else {
            delete entry.doctorIgnore;
          }
        }
        updated.push({ skill: name, removed });
      }
      await saveLibraryIndex(config.libraryPath, index);

      if (outputFormat === "json") {
        console.log(JSON.stringify({ action: "unignore", updated }, null, 2));
        return;
      }
      for (const item of updated) {
        if (item.removed.length > 0) {
          console.log(
            `${icons.ok} ${pc.green(`Removed ${item.removed.join(", ")} from doctorIgnore for "${sanitizeTerminalText(item.skill)}".`)}`,
          );
        } else {
          console.log(
            pc.dim(
              `No matching doctorIgnore codes found for "${sanitizeTerminalText(item.skill)}".`,
            ),
          );
        }
      }
      return;
    }

    // Interactive `--unignore`
    const filterSet =
      effectiveSkillNames.length > 0 ? new Set(effectiveSkillNames) : null;
    const configuredPairs: Array<{ skill: string; code: string }> = [];
    for (const [skillName, entry] of Object.entries(index.skills).sort(
      ([a], [b]) => a.localeCompare(b),
    )) {
      if (filterSet && !filterSet.has(skillName)) continue;
      for (const code of entry.doctorIgnore ?? []) {
        configuredPairs.push({ skill: skillName, code });
      }
    }

    if (configuredPairs.length === 0) {
      console.log(pc.dim("No doctorIgnore codes configured in index.yaml."));
      return;
    }

    if (!isInteractiveTty()) {
      console.error(
        pc.red(
          "Interactive --unignore requires a TTY. Pass explicit warning codes: `skillctl doctor <skill> --unignore <code>`.",
        ),
      );
      process.exitCode = 1;
      return;
    }

    const chosen = await p.multiselect({
      message: "Select doctorIgnore codes to remove from index.yaml:",
      options: configuredPairs.map((pair) => ({
        value: `${pair.skill}\0${pair.code}`,
        label: `${sanitizeTerminalText(pair.skill)} · [${pair.code}]`,
      })),
      required: false,
    });

    if (p.isCancel(chosen)) {
      p.cancel("Cancelled.");
      return;
    }

    const selectedKeys = chosen as string[];
    if (selectedKeys.length === 0) {
      console.log(pc.dim("No codes removed."));
      return;
    }

    for (const key of selectedKeys) {
      const [skillName, code] = key.split("\0") as [string, string];
      const entry = getOwnSkillEntry(index, skillName);
      if (!entry?.doctorIgnore) continue;
      const remaining = entry.doctorIgnore.filter((c) => c !== code);
      if (remaining.length > 0) {
        entry.doctorIgnore = remaining;
      } else {
        delete entry.doctorIgnore;
      }
    }
    await saveLibraryIndex(config.libraryPath, index);
    console.log(
      `${icons.ok} ${pc.green(`Removed ${selectedKeys.length} doctorIgnore code(s) from index.yaml.`)}`,
    );
    return;
  }

  if (effectiveSkillNames.length > 0 && options.all) {
    console.error(
      pc.red("Cannot combine explicit skill names with --all on `skillctl doctor`."),
    );
    process.exitCode = 1;
    return;
  }

  if (effectiveSkillNames.length > 0) {
    const unknownSkills = effectiveSkillNames.filter((n) => !skillByName.has(n));
    if (unknownSkills.length > 0) {
      console.error(
        pc.red(
          `Skill(s) not found in library: ${unknownSkills.map(sanitizeTerminalText).join(", ")}`,
        ),
      );
      process.exitCode = 1;
      return;
    }

    const readOnlySkills = effectiveSkillNames.filter(
      (n) => skillByName.get(n)?.isReadOnly,
    );
    if (readOnlySkills.length > 0) {
      console.error(
        pc.red(
          `Cannot save doctorIgnore for read-only overlay skill(s): ${readOnlySkills.map(sanitizeTerminalText).join(", ")}.`,
        ),
      );
      process.exitCode = 1;
      return;
    }
  }

  if (options.all && options.workspaces) {
    console.error(pc.red("Cannot combine --all with --workspaces on `skillctl doctor`."));
    process.exitCode = 1;
    return;
  }
  const projectDir = options.all ? undefined : await resolveProjectDir(options.dir);
  const noAllowlist = options.allowlist === false || Boolean(options.noAllowlist);
  let ignoredIssues: DoctorIssue[] = [];
  let issues = options.all
    ? await runDoctorAll(config, { noAllowlist, ignoredOut: ignoredIssues })
    : options.workspaces && projectDir
      ? await runDoctorWorkspaces(config, projectDir, {
          noAllowlist,
          ignoredOut: ignoredIssues,
        })
      : await runDoctor(config, projectDir, {
          noAllowlist,
          ignoredOut: ignoredIssues,
        });

  if (effectiveSkillNames.length > 0) {
    const selectedSet = new Set(effectiveSkillNames);
    issues = issues.filter((i) => i.skill && selectedSet.has(i.skill));
    ignoredIssues = ignoredIssues.filter((i) => i.skill && selectedSet.has(i.skill));
  }

  const isStrict = Boolean(options.strict || options.ci);

  if (outputFormat === "github") {
    let baseDir = projectDir ?? config.libraryPath;
    if (projectDir) {
      const directGit = await resolveGitInfo(projectDir);
      if (directGit) {
        baseDir = projectDir;
      } else {
        const enclosing = await findEnclosingGitRepo(projectDir);
        baseDir = enclosing ? enclosing.repoRoot : projectDir;
      }
    }

    let remainingErrors = 0;
    let remainingWarns = 0;
    for (const issue of issues) {
      if (issue.severity === "error") remainingErrors++;
      else remainingWarns++;
      const file = await toAnnotationFilePath(issue.file, baseDir);
      console.log(
        formatGitHubAnnotation({
          level: issue.severity === "error" ? "error" : "warning",
          title: `skillctl doctor [${issue.code}]`,
          file,
          line: issue.line,
          message: issue.message,
        }),
      );
    }

    const failed = remainingErrors > 0 || (isStrict && remainingWarns > 0);
    if (failed) {
      process.exitCode = 1;
    }
    return;
  }

  if (outputFormat === "json") {
    let fixedCount = 0;
    let fixFailureCount = 0;
    const serialized = [];
    for (const issue of issues) {
      let fixed = false;
      let fixError: string | undefined;
      if (options.fix && issue.fixable && issue.fix) {
        try {
          await issue.fix();
          fixed = true;
          fixedCount++;
        } catch (err) {
          fixFailureCount++;
          fixError = err instanceof Error ? err.message : String(err);
        }
      }
      serialized.push({
        severity: issue.severity,
        scope: issue.scope,
        code: issue.code,
        message: issue.message,
        ...(issue.skill ? { skill: issue.skill } : {}),
        ...(issue.file ? { file: issue.file } : {}),
        ...(issue.projectDir ? { projectDir: issue.projectDir } : {}),
        fixable: issue.fixable,
        fixed,
        ...(fixError ? { fixError } : {}),
      });
    }
    const errorCount = serialized.filter(
      (i) => i.severity === "error" && !i.fixed,
    ).length;
    const warnCount = serialized.filter(
      (i) => i.severity === "warn" && !i.fixed,
    ).length;
    const failed =
      fixFailureCount > 0 || errorCount > 0 || (isStrict && warnCount > 0);
    console.log(
      JSON.stringify(
        {
          healthy: errorCount === 0 && warnCount === 0 && fixFailureCount === 0,
          strict: isStrict,
          allowlistApplied: !noAllowlist,
          ...(isOffline ? { offline: true } : {}),
          passed: !failed,
          ...(options.all
            ? { checkedProjects: config.trackedProjects.length }
            : {}),
          fixedCount,
          ...(fixFailureCount > 0 ? { fixFailureCount } : {}),
          errorCount,
          warnCount,
          ignoredCount: ignoredIssues.length,
          issues: serialized,
        },
        null,
        2,
      ),
    );
    if (failed) {
      process.exitCode = 1;
    }
    return;
  }

  const baseSubtitle = options.all
    ? `all tracked projects (${config.trackedProjects.length})`
    : effectiveSkillNames.length > 0
      ? `${effectiveSkillNames.length} selected skill(s)`
      : projectDir;
  const headerSubtitle = isOffline
    ? baseSubtitle
      ? `offline · ${baseSubtitle}`
      : "offline"
    : baseSubtitle;
  console.log(sectionHeader("skillctl doctor", headerSubtitle));

  if (issues.length === 0) {
    const ignoredNote =
      ignoredIssues.length > 0
        ? ` ${pc.dim(`(${ignoredIssues.length} ignored via doctorIgnore — use --no-allowlist to show all)`)}`
        : "";
    console.log(
      `  ${icons.ok} ${pc.green("No issues found. Everything looks healthy!")}${ignoredNote}\n`,
    );
    return;
  }

  let fixedCount = 0;
  let fixFailureCount = 0;
  let remainingErrors = 0;
  let remainingWarns = 0;

  for (const issue of issues) {
    const scopeTag = pc.dim(`[${issue.scope}]`);
    const safeMessage = sanitizeTerminalText(issue.message);

    if (options.fix && issue.fixable && issue.fix) {
      try {
        await issue.fix();
        fixedCount++;
        console.log(
          `  ${badge("FIXED", "green")} ${scopeTag} ${safeMessage}`,
        );
      } catch (err) {
        fixFailureCount++;
        if (issue.severity === "error") remainingErrors++;
        else remainingWarns++;
        const errMsg = sanitizeTerminalText(
          err instanceof Error ? err.message : String(err),
        );
        console.log(
          `  ${badge("FIX FAILED", "red")} ${scopeTag} ${safeMessage} ${pc.red(`(${errMsg})`)}`,
        );
      }
    } else {
      if (issue.severity === "error") remainingErrors++;
      else remainingWarns++;
      const icon = issue.severity === "error" ? icons.err : icons.warn;
      const hint = issue.fixable ? pc.dim(" (fixable with --fix)") : "";
      console.log(`  ${icon} ${scopeTag} ${safeMessage}${hint}`);
    }
  }

  if (ignoredIssues.length > 0) {
    console.log(
      `  ${pc.dim(`${ignoredIssues.length} ignored via doctorIgnore (use --no-allowlist to show all)`)}`,
    );
  }
  console.log("");

  // Interactive `--ignore` picker (adds verified doctor warnings to doctorIgnore in index.yaml)
  if (ignoreOpt === true) {
    const pairMap = new Map<
      string,
      { skill: string; code: string; message: string }
    >();
    for (const issue of issues) {
      const skillMeta = issue.skill ? skillByName.get(issue.skill) : undefined;
      if (
        issue.scope !== "library" ||
        !issue.skill ||
        !skillMeta ||
        skillMeta.isReadOnly ||
        !isValidDoctorIgnoreCode(issue.code)
      ) {
        continue;
      }
      const alreadyIgnored = new Set(
        getOwnSkillEntry(index, issue.skill)?.doctorIgnore ?? [],
      );
      if (alreadyIgnored.has(issue.code)) continue;
      const key = `${issue.skill}\0${issue.code}`;
      if (!pairMap.has(key)) {
        pairMap.set(key, {
          skill: issue.skill,
          code: issue.code,
          message: issue.message,
        });
      }
    }

    const candidates = [...pairMap.values()].sort(
      (a, b) =>
        a.skill.localeCompare(b.skill) || a.code.localeCompare(b.code),
    );

    const failedBeforeIgnore =
      fixFailureCount > 0 ||
      remainingErrors > 0 ||
      (isStrict && remainingWarns > 0);

    if (candidates.length === 0) {
      console.log(
        `  ${pc.dim("No suppressible library warnings to add to doctorIgnore.")}\n`,
      );
      if (failedBeforeIgnore) process.exitCode = 1;
      return;
    }

    if (!isInteractiveTty()) {
      console.error(
        pc.red(
          "Interactive --ignore requires a TTY. Pass explicit warning codes: `skillctl doctor <skill> --ignore <code>`.",
        ),
      );
      process.exitCode = 1;
      return;
    }

    const chosen = await p.multiselect({
      message:
        "Select doctor warnings to suppress in index.yaml (doctorIgnore):",
      options: candidates.map((c) => ({
        value: `${c.skill}\0${c.code}`,
        label: `[WARN] ${sanitizeTerminalText(c.skill)} · ${c.code}`,
        hint: sanitizeTerminalText(c.message),
      })),
      required: false,
    });

    if (p.isCancel(chosen)) {
      p.cancel("Cancelled.");
      if (failedBeforeIgnore) process.exitCode = 1;
      return;
    }

    const selectedKeys = chosen as string[];
    if (selectedKeys.length === 0) {
      console.log(pc.dim("No doctorIgnore codes added.\n"));
      if (failedBeforeIgnore) process.exitCode = 1;
      return;
    }

    for (const key of selectedKeys) {
      const [skillName, code] = key.split("\0") as [string, string];
      const prevEntry = getOwnSkillEntry(index, skillName);
      const existing = prevEntry?.doctorIgnore ?? [];
      index.skills[skillName] = {
        ...(prevEntry ?? {}),
        doctorIgnore: [...new Set([...existing, code])].sort(),
      };
    }
    await saveLibraryIndex(config.libraryPath, index);
    console.log(
      `${icons.ok} ${pc.green(`Saved ${selectedKeys.length} code(s) to doctorIgnore in index.yaml.`)}\n`,
    );

    const newlyIgnored = new Set(selectedKeys);
    let postErrors = 0;
    let postWarns = 0;
    for (const issue of issues) {
      if (
        issue.scope === "library" &&
        issue.skill &&
        newlyIgnored.has(`${issue.skill}\0${issue.code}`)
      ) {
        continue;
      }
      if (issue.severity === "error") postErrors++;
      else postWarns++;
    }
    if (postErrors > 0 || (isStrict && postWarns > 0)) {
      process.exitCode = 1;
    }
    return;
  }

  const failed =
    fixFailureCount > 0 || remainingErrors > 0 || (isStrict && remainingWarns > 0);
  if (options.fix) {
    const remaining = remainingErrors + remainingWarns;
    const summaryIcon = failed ? icons.err : remaining > 0 ? icons.warn : icons.ok;
    const summaryColor = failed ? pc.red : pc.cyan;
    console.log(
      `  ${summaryIcon} ${summaryColor(`Doctor finished: ${fixedCount} fixed, ${remaining} remaining${fixFailureCount > 0 ? `, ${fixFailureCount} fix failure(s)` : ""}.`)}\n`,
    );
  } else {
    const summary = [
      remainingErrors > 0
        ? pc.red(`${remainingErrors} error(s)`)
        : pc.dim("0 errors"),
      remainingWarns > 0
        ? pc.yellow(`${remainingWarns} warning(s)`)
        : pc.dim("0 warnings"),
    ].join(pc.dim(" · "));
    const fixHint = issues.some((i) => i.fixable)
      ? `  Run ${pc.cyan(options.all ? "skillctl doctor --all --fix" : "skillctl doctor --fix")} to auto-repair.`
      : "";
    console.log(`  ${summary}${fixHint}\n`);
  }

  if (failed) {
    process.exitCode = 1;
  }
}
