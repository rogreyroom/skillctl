import fs from "node:fs/promises";
import path from "node:path";
import * as p from "@clack/prompts";
import pc from "picocolors";
import { listSkillBackups } from "../backups.js";
import { loadConfig, loadMergedProjectManifest } from "../config.js";
import {
  buildEvalComparison,
  buildStarterEvalsYaml,
  EVAL_AGENTS,
  evaluateTriggersHeuristic,
  findEvalsFile,
  formatEvalJunitXml,
  formatEvalMarkdown,
  isValidEvalAgent,
  loadSkillEvals,
  MAX_EVAL_CONCURRENCY,
  runLiveEvalCases,
  runLiveTriggerChecks,
  type EvalAgent,
  type EvalAgentRunner,
  type EvalComparisonReport,
  type LiveTriggerCheck,
  type SkillEvalReport,
} from "../evals.js";
import { discoverProjectUnmanagedSkills, inspectSkillDir, listLibrarySkills } from "../library.js";
import { pathExists } from "../linker.js";
import {
  getPrivateLibraryPath,
  getProjectAgentsSkillsDir,
  getProjectTempSkillsDir,
  isSafeSkillSegment,
  resolveProjectDir,
  resolveSafeChildPath,
  writeFileAtomic,
} from "../paths.js";
import { badge, icons, isInteractiveTty, sanitizeTerminalText, sectionHeader } from "../ui.js";

export type EvalOutputFormat = "text" | "json" | "junit" | "markdown";

export interface EvalCommandOptions {
  project?: boolean;
  dir?: string;
  agent?: string;
  judgeAgent?: string;
  allowCommands?: boolean;
  compare?: string;
  liveTriggers?: boolean;
  timeout?: number;
  concurrency?: number;
  format?: EvalOutputFormat | (string & {});
  strict?: boolean;
  ci?: boolean;
  json?: boolean;
  agentRunner?: EvalAgentRunner;
  judgeRunner?: EvalAgentRunner;
}

export async function runEvalInitCommand(
  skillName?: string,
  options: { overwrite?: boolean; json?: boolean } = {},
): Promise<void> {
  const config = await loadConfig();
  const skills = await listLibrarySkills(config.libraryPath, getPrivateLibraryPath(config));

  let targetName = skillName?.trim();
  if (!targetName) {
    if (options.json || !isInteractiveTty()) {
      console.error(pc.red("Specify a skill name: `skillctl eval init <skill>`"));
      process.exitCode = 1;
      return;
    }
    const candidates = options.overwrite ? skills : skills.filter((s) => !s.hasEvals);
    if (candidates.length === 0) {
      console.log(
        skills.length === 0
          ? pc.yellow("No skills found in library.")
          : pc.green(
              "All library skills already have evals.yaml (pass --overwrite to replace one).",
            ),
      );
      return;
    }
    const chosen = await p.select({
      message: "Select a skill to scaffold evals.yaml:",
      options: candidates.map((s) => ({
        value: s.name,
        label: sanitizeTerminalText(s.name),
        hint: s.hasEvals
          ? "existing evals.yaml (will overwrite)"
          : s.description
            ? sanitizeTerminalText(s.description).slice(0, 55)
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
    console.error(pc.red(`Skill "${sanitizeTerminalText(targetName)}" not found in library.`));
    process.exitCode = 1;
    return;
  }

  // Reject symlinked skill directory or symlinked evals.yaml/evals.yml (including dangling symlinks)
  try {
    const dirStat = await fs.lstat(skill.dirPath);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      console.error(pc.red(`Refusing to write evals.yaml into symlinked skill directory.`));
      process.exitCode = 1;
      return;
    }
  } catch {
    console.error(pc.red(`Skill directory "${skill.dirPath}" is not accessible.`));
    process.exitCode = 1;
    return;
  }
  for (const candidateName of ["evals.yaml", "evals.yml"]) {
    const candidatePath = path.join(skill.dirPath, candidateName);
    try {
      const st = await fs.lstat(candidatePath);
      if (st.isSymbolicLink()) {
        console.error(pc.red(`Refusing to overwrite symlinked "${candidatePath}".`));
        process.exitCode = 1;
        return;
      }
    } catch {
      // does not exist
    }
  }

  const existing = await findEvalsFile(skill.dirPath);
  if (existing && !options.overwrite) {
    console.error(pc.red(`${existing} already exists (pass --overwrite to replace).`));
    process.exitCode = 1;
    return;
  }

  const targetPath = existing ?? path.join(skill.dirPath, "evals.yaml");
  await writeFileAtomic(targetPath, buildStarterEvalsYaml(skill));

  if (options.json) {
    console.log(JSON.stringify({ created: targetPath, skill: skill.name }, null, 2));
    return;
  }
  console.log(`${icons.ok} ${pc.green(`Created starter evals at ${targetPath}`)}`);
  console.log(
    pc.dim(
      `  Validate with \`skillctl eval ${sanitizeTerminalText(skill.name)}\` or run live with \`--agent claude|codex|gemini|opencode\`.`,
    ),
  );
}

export async function runEvalCommand(
  skillNames: string[],
  options: EvalCommandOptions = {},
): Promise<void> {
  let agent: EvalAgent | undefined;
  if (options.agent) {
    const norm = options.agent.trim().toLowerCase();
    if (!isValidEvalAgent(norm)) {
      console.error(
        pc.red(
          `Unsupported --agent "${sanitizeTerminalText(options.agent)}". Supported agents: ${EVAL_AGENTS.join(", ")}.`,
        ),
      );
      process.exitCode = 1;
      return;
    }
    agent = norm;
  }

  let judgeAgent: EvalAgent | undefined;
  if (options.judgeAgent) {
    const normJudge = options.judgeAgent.trim().toLowerCase();
    if (!isValidEvalAgent(normJudge)) {
      console.error(
        pc.red(
          `Unsupported --judge-agent "${sanitizeTerminalText(options.judgeAgent)}". Supported agents: ${EVAL_AGENTS.join(", ")}.`,
        ),
      );
      process.exitCode = 1;
      return;
    }
    if (!agent) {
      console.error(
        pc.red("--judge-agent requires --agent <claude|codex|gemini|opencode> to run live cases."),
      );
      process.exitCode = 1;
      return;
    }
    judgeAgent = normJudge;
  }

  let compareSpec: { mode: "baseline" } | { mode: "snapshot"; snapshotId: string } | undefined;
  if (options.compare !== undefined) {
    const rawCompare = options.compare.trim();
    if (!agent) {
      console.error(
        pc.red("--compare requires --agent <claude|codex|gemini|opencode> to run live cases."),
      );
      process.exitCode = 1;
      return;
    }
    if (rawCompare.toLowerCase() === "baseline") {
      compareSpec = { mode: "baseline" };
    } else if (rawCompare.toLowerCase().startsWith("snapshot:")) {
      const snapshotId = rawCompare.slice("snapshot:".length).trim();
      if (!snapshotId || (snapshotId !== "latest" && !isSafeSkillSegment(snapshotId))) {
        console.error(
          pc.red(
            `Invalid --compare snapshot specifier "${sanitizeTerminalText(rawCompare)}". Expected "baseline", "snapshot:latest", or "snapshot:<id>".`,
          ),
        );
        process.exitCode = 1;
        return;
      }
      compareSpec = { mode: "snapshot", snapshotId };
    } else {
      console.error(
        pc.red(
          `Invalid --compare value "${sanitizeTerminalText(rawCompare)}". Expected "baseline" or "snapshot:<id>".`,
        ),
      );
      process.exitCode = 1;
      return;
    }
  }

  if (options.liveTriggers && !agent) {
    console.error(pc.red("--live-triggers requires --agent <claude|codex|gemini|opencode>."));
    process.exitCode = 1;
    return;
  }

  let outputFormat: EvalOutputFormat = options.json ? "json" : "text";
  if (options.format !== undefined) {
    const normFmt = String(options.format).trim().toLowerCase();
    if (normFmt !== "text" && normFmt !== "json" && normFmt !== "junit" && normFmt !== "markdown") {
      console.error(
        pc.red(
          `Invalid --format "${sanitizeTerminalText(String(options.format))}". Expected: text, json, junit, markdown.`,
        ),
      );
      process.exitCode = 1;
      return;
    }
    if (options.json && normFmt !== "json") {
      console.error(pc.red(`Cannot combine --json with --format ${normFmt}.`));
      process.exitCode = 1;
      return;
    }
    outputFormat = normFmt;
  }

  if (
    options.concurrency !== undefined &&
    (!Number.isInteger(options.concurrency) ||
      options.concurrency < 1 ||
      options.concurrency > MAX_EVAL_CONCURRENCY)
  ) {
    console.error(
      pc.red(
        `Invalid --concurrency value (${options.concurrency}). Must be an integer between 1 and ${MAX_EVAL_CONCURRENCY}.`,
      ),
    );
    process.exitCode = 1;
    return;
  }
  const concurrency = options.concurrency ?? 1;

  const MAX_TIMEOUT_SECONDS = 3600;
  if (
    options.timeout !== undefined &&
    (!Number.isFinite(options.timeout) ||
      options.timeout <= 0 ||
      options.timeout > MAX_TIMEOUT_SECONDS)
  ) {
    console.error(
      pc.red(
        `Invalid --timeout value (${options.timeout}). Must be a positive number <= ${MAX_TIMEOUT_SECONDS} seconds.`,
      ),
    );
    process.exitCode = 1;
    return;
  }
  const timeoutMs = options.timeout !== undefined ? Math.round(options.timeout * 1000) : 60_000;
  const isStrict = Boolean(options.strict || options.ci);

  const config = await loadConfig();
  const allowCommands = Boolean(options.allowCommands || config.eval?.allowCommands);
  const privateLibraryPath = getPrivateLibraryPath(config);
  const librarySkills = await listLibrarySkills(
    config.libraryPath,
    privateLibraryPath,
    config.extraLibraries,
  );
  const byName = new Map(librarySkills.map((s) => [s.name, s]));

  let candidateSkills = librarySkills;
  if (options.project) {
    if (skillNames.length > 0) {
      console.error(
        pc.red("Cannot combine explicit skill names with --project on `skillctl eval`."),
      );
      process.exitCode = 1;
      return;
    }
    const projectDir = await resolveProjectDir(options.dir);
    const existing = await loadMergedProjectManifest(projectDir);
    const unmanaged = await discoverProjectUnmanagedSkills(
      projectDir,
      config.libraryPath,
      privateLibraryPath,
      config.extraLibraries,
    );
    const projectAgentsDir = getProjectAgentsSkillsDir(projectDir);
    const projectTempDir = getProjectTempSkillsDir(projectDir);
    const projectMap = new Map<string, (typeof librarySkills)[number]>();

    // Local/temp overrides take precedence over shared manifest entries
    for (const [name, entry] of Object.entries(existing.local?.skills ?? {})) {
      if (!isSafeSkillSegment(name)) continue;
      if (entry.temp) {
        const tempDir = resolveSafeChildPath(projectTempDir, name);
        if (await pathExists(tempDir)) {
          projectMap.set(name, await inspectSkillDir(tempDir));
          continue;
        }
      }
      if (entry.mode === "copy") {
        const diskDir = resolveSafeChildPath(projectAgentsDir, name);
        if (await pathExists(diskDir)) {
          projectMap.set(name, await inspectSkillDir(diskDir));
          continue;
        }
      }
      const libSkill = byName.get(name);
      if (libSkill) projectMap.set(name, libSkill);
    }
    for (const [name, entry] of Object.entries(existing.shared?.skills ?? {})) {
      if (projectMap.has(name) || !isSafeSkillSegment(name)) continue;
      const diskDir = resolveSafeChildPath(projectAgentsDir, name);
      if (entry.mode === "copy" && (await pathExists(diskDir))) {
        projectMap.set(name, await inspectSkillDir(diskDir));
      } else {
        const libSkill = byName.get(name);
        if (libSkill) projectMap.set(name, libSkill);
      }
    }
    for (const u of unmanaged) {
      if (!projectMap.has(u.name)) {
        projectMap.set(u.name, u.info);
      }
    }
    candidateSkills = [...projectMap.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  const missing: string[] = [];
  const targets =
    skillNames.length > 0
      ? skillNames
          .map((n) => {
            const s = byName.get(n);
            if (!s) missing.push(n);
            return s;
          })
          .filter((s): s is NonNullable<typeof s> => Boolean(s))
      : candidateSkills.filter((s) => s.hasEvals);

  if (targets.length === 0 && missing.length === 0) {
    if (outputFormat === "json") {
      console.log(
        JSON.stringify({ passed: true, evaluated: 0, missing: [], results: [] }, null, 2),
      );
      return;
    }
    if (outputFormat === "junit") {
      console.log(formatEvalJunitXml({ results: [], missing: [], strict: isStrict }));
      return;
    }
    if (outputFormat === "markdown") {
      console.log(
        formatEvalMarkdown({
          passed: true,
          agent: agent ?? null,
          strict: isStrict,
          results: [],
          missing: [],
        }),
      );
      return;
    }
    console.log(
      pc.yellow(
        options.project
          ? "No project skills with evals.yaml found."
          : "No skills with evals.yaml found in your library. Create one with `skillctl eval init <skill>`.",
      ),
    );
    return;
  }

  const results: SkillEvalReport[] = [];

  for (const skill of targets) {
    const loaded = await loadSkillEvals(skill.dirPath);
    if (!loaded.filePath) {
      results.push({
        skill: skill.name,
        filePath: null,
        schemaErrors: [
          `No evals.yaml found for "${skill.name}". Run \`skillctl eval init ${skill.name}\`.`,
        ],
        triggerChecks: [],
        caseResults: [],
        passed: false,
      });
      continue;
    }

    const triggerChecks = loaded.evals ? evaluateTriggersHeuristic(skill, loaded.evals) : [];
    const liveTriggerChecks: LiveTriggerCheck[] | undefined =
      loaded.evals && loaded.errors.length === 0 && agent && options.liveTriggers
        ? await runLiveTriggerChecks(skill, loaded.evals, {
            agent,
            timeoutMs,
            concurrency,
            agentRunner: options.agentRunner,
          })
        : undefined;

    const caseResults =
      loaded.evals && loaded.errors.length === 0 && agent
        ? await runLiveEvalCases(skill, loaded.evals, {
            agent,
            timeoutMs,
            concurrency,
            agentRunner: options.agentRunner,
            allowCommands,
            judgeAgent,
            judgeRunner: options.judgeRunner,
          })
        : [];

    let comparison: EvalComparisonReport | undefined;
    const compareErrors: string[] = [];
    if (loaded.evals && loaded.errors.length === 0 && agent && compareSpec) {
      if (loaded.evals.cases.length === 0) {
        compareErrors.push(
          `Cannot run --compare on "${skill.name}": evals.yaml defines no task cases.`,
        );
      } else if (compareSpec.mode === "baseline") {
        const baselineResults = await runLiveEvalCases(skill, loaded.evals, {
          agent,
          timeoutMs,
          concurrency,
          agentRunner: options.agentRunner,
          allowCommands,
          judgeAgent,
          judgeRunner: options.judgeRunner,
          emptyWorkspace: true,
        });
        comparison = buildEvalComparison({
          mode: "baseline",
          targetLabel: "no-skill baseline",
          currentCases: caseResults,
          baselineCases: baselineResults,
        });
      } else {
        const backups = await listSkillBackups(skill.name);
        const snap =
          compareSpec.snapshotId === "latest"
            ? backups[0]
            : backups.find((b) => b.id === compareSpec.snapshotId);
        if (!snap) {
          compareErrors.push(
            `Snapshot "${compareSpec.snapshotId}" not found for skill "${skill.name}". Run \`skillctl rollback ${skill.name} --list\` to view available snapshots.`,
          );
        } else {
          try {
            const snapshotResults = await runLiveEvalCases(skill, loaded.evals, {
              agent,
              timeoutMs,
              concurrency,
              agentRunner: options.agentRunner,
              allowCommands,
              judgeAgent,
              judgeRunner: options.judgeRunner,
              skillDirOverride: snap.skillDir,
            });
            comparison = buildEvalComparison({
              mode: "snapshot",
              targetLabel: `snapshot:${snap.id}`,
              currentCases: caseResults,
              baselineCases: snapshotResults,
            });
          } catch (err) {
            compareErrors.push(
              `Failed to evaluate snapshot "${snap.id}": ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      }
    }

    const triggerFails = triggerChecks.filter((t) => !t.passed).length;
    const liveTriggerFails = (liveTriggerChecks ?? []).filter((t) => !t.passed).length;
    const caseFails = caseResults.filter((c) => !c.passed).length;
    const passed =
      loaded.errors.length === 0 &&
      compareErrors.length === 0 &&
      caseFails === 0 &&
      liveTriggerFails === 0 &&
      (!isStrict || triggerFails === 0);

    results.push({
      skill: skill.name,
      filePath: loaded.filePath,
      schemaErrors: loaded.errors,
      ...(compareErrors.length > 0 ? { compareErrors } : {}),
      triggerChecks,
      ...(liveTriggerChecks ? { liveTriggerChecks } : {}),
      caseResults,
      ...(comparison ? { comparison } : {}),
      passed,
    });
  }

  const overallPassed = missing.length === 0 && results.every((r) => r.passed);

  if (outputFormat === "junit") {
    console.log(formatEvalJunitXml({ results, missing, strict: isStrict }));
    if (!overallPassed) process.exitCode = 1;
    return;
  }

  if (outputFormat === "markdown") {
    console.log(
      formatEvalMarkdown({
        passed: overallPassed,
        agent: agent ?? null,
        strict: isStrict,
        results,
        missing,
      }),
    );
    if (!overallPassed) process.exitCode = 1;
    return;
  }

  if (outputFormat === "json") {
    console.log(
      JSON.stringify(
        {
          passed: overallPassed,
          agent: agent ?? null,
          strict: isStrict,
          evaluated: results.length,
          missing,
          results,
        },
        null,
        2,
      ),
    );
    if (!overallPassed) process.exitCode = 1;
    return;
  }

  console.log(
    sectionHeader(
      "skillctl eval",
      `${results.length} skill(s)${agent ? ` · live agent: ${agent}` : " · static schema + trigger heuristic"}`,
    ),
  );

  if (missing.length > 0) {
    console.log(
      `  ${icons.err} ${pc.red(`Skill(s) not found in library: ${missing.map(sanitizeTerminalText).join(", ")}`)}`,
    );
  }

  for (const r of results) {
    const statusBadge = r.passed ? badge("PASS", "green") : badge("FAIL", "red");
    console.log(`\n  ${statusBadge} ${pc.bold(sanitizeTerminalText(r.skill))}`);
    for (const err of r.schemaErrors) {
      console.log(`    ${icons.err} ${pc.red(sanitizeTerminalText(err))}`);
    }
    for (const err of r.compareErrors ?? []) {
      console.log(`    ${icons.err} ${pc.red(sanitizeTerminalText(err))}`);
    }
    if (r.triggerChecks.length > 0) {
      const trigPassed = r.triggerChecks.filter((t) => t.passed).length;
      console.log(
        `    ${pc.dim(`Trigger heuristic: ${trigPassed}/${r.triggerChecks.length} passed`)}`,
      );
      for (const t of r.triggerChecks) {
        if (t.passed) continue;
        const label =
          t.expected === "trigger"
            ? "No description keyword match for should_trigger prompt"
            : `High keyword overlap (${t.matchedKeywords.join(", ")}) on should_not_trigger prompt`;
        console.log(
          `      ${icons.warn} ${pc.yellow(label)}: ${pc.dim(`"${sanitizeTerminalText(t.prompt)}"`)}`,
        );
      }
    }
    if (r.liveTriggerChecks && r.liveTriggerChecks.length > 0) {
      const livePassed = r.liveTriggerChecks.filter((t) => t.passed).length;
      console.log(
        `    ${pc.dim(`Live triggers (${agent}): ${livePassed}/${r.liveTriggerChecks.length} passed`)}`,
      );
      for (const lt of r.liveTriggerChecks) {
        if (lt.passed) continue;
        const msg =
          lt.error ??
          `Expected ${lt.expected}, agent returned triggered=${String(lt.triggered)}${lt.reason ? ` (${lt.reason})` : ""}`;
        console.log(
          `      ${icons.err} ${pc.red(sanitizeTerminalText(msg))}: ${pc.dim(`"${sanitizeTerminalText(lt.prompt)}"`)}`,
        );
      }
    }
    for (const c of r.caseResults) {
      const cIcon = c.passed ? icons.ok : icons.err;
      console.log(`    ${cIcon} case ${pc.bold(sanitizeTerminalText(c.name))}`);
      if (c.rubricEvaluation) {
        const rTag = c.rubricEvaluation.skipped
          ? pc.dim("rubric skipped")
          : c.rubricEvaluation.passed
            ? pc.green("rubric pass")
            : pc.red("rubric fail");
        console.log(`      ${rTag}: ${pc.dim(sanitizeTerminalText(c.rubricEvaluation.rationale))}`);
      }
      for (const fail of c.failures) {
        console.log(`      ${pc.red("•")} ${sanitizeTerminalText(fail)}`);
      }
    }
    if (r.comparison) {
      const cmp = r.comparison;
      console.log(
        `    ${pc.bold("Compare")} vs ${pc.cyan(sanitizeTerminalText(cmp.targetLabel))}: ${cmp.currentPassed}/${cmp.totalCases} vs ${cmp.baselinePassed}/${cmp.totalCases} ${pc.green(`+${cmp.improved} improved`)} · ${cmp.regressed > 0 ? pc.red(`-${cmp.regressed} regressed`) : pc.dim("0 regressed")}`,
      );
      for (const item of cmp.cases) {
        const deltaColor =
          item.status === "improved"
            ? pc.green("+improved")
            : item.status === "regressed"
              ? pc.red("-regressed")
              : pc.dim(item.status);
        console.log(
          `      ${pc.dim("•")} ${sanitizeTerminalText(item.name)}: ${item.currentPassed ? "PASS" : "FAIL"} vs ${item.baselinePassed ? "PASS" : "FAIL"} (${deltaColor})`,
        );
      }
    }
  }

  console.log("");
  if (!overallPassed) {
    process.exitCode = 1;
  }
}
