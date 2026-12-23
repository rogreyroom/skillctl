import path from "node:path";
import pc from "picocolors";
import { loadConfig } from "../config.js";
import {
  listLibrarySkills,
  loadLibraryIndex,
  saveLibraryIndex,
} from "../library.js";
import { getPrivateLibraryPath, resolveProjectDir } from "../paths.js";
import {
  analyzeProjectSuggestions,
  buildAgentSkillPrompt,
} from "../suggest.js";
import { badge, icons, sanitizeTerminalText, sectionHeader } from "../ui.js";

export interface SuggestCommandOptions {
  dir?: string;
  prompt?: boolean;
  applyRules?: boolean;
  json?: boolean;
}

export async function runSuggestCommand(
  options: SuggestCommandOptions = {},
): Promise<void> {
  if (options.prompt && options.json) {
    console.error(pc.red("Cannot combine --prompt with --json on `skillctl suggest`."));
    process.exitCode = 1;
    return;
  }
  const projectDir = await resolveProjectDir(options.dir);
  const config = await loadConfig();
  const librarySkills = await listLibrarySkills(
    config.libraryPath,
    getPrivateLibraryPath(config),
    config.extraLibraries,
  );

  const suggestions = await analyzeProjectSuggestions(
    projectDir,
    config,
    librarySkills,
  );

  let appliedRuleSkills: string[] = [];
  if (options.applyRules && suggestions.inferredMatchRules.length > 0) {
    const index = await loadLibraryIndex(config.libraryPath);
    for (const item of suggestions.inferredMatchRules) {
      index.skills[item.skill] = {
        ...(index.skills[item.skill] ?? {}),
        match: item.rule,
      };
      appliedRuleSkills.push(item.skill);
    }
    await saveLibraryIndex(config.libraryPath, index);
  }

  if (options.prompt) {
    console.log(buildAgentSkillPrompt(suggestions));
    return;
  }

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          ...suggestions,
          ...(options.applyRules ? { appliedRuleSkills } : {}),
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log(sectionHeader("skillctl suggest", path.basename(projectDir)));

  const totalCount =
    suggestions.groupsToEnable.length +
    suggestions.libraryToEnable.length +
    suggestions.stackGaps.length +
    suggestions.contextExtractions.length +
    suggestions.mcpSuggestions.length +
    suggestions.workflowCandidates.length +
    suggestions.inferredMatchRules.length;

  if (totalCount === 0) {
    console.log(
      `  ${icons.ok} ${pc.green("Your project stack, instruction files, and library rules look well covered!")}\n`,
    );
    return;
  }

  if (suggestions.groupsToEnable.length > 0) {
    console.log(`\n  ${pc.bold("Matching @group bundles in your library (ready to add)")}`);
    for (const grp of suggestions.groupsToEnable) {
      console.log(
        `    ${icons.ok} ${pc.cyan(`@${sanitizeTerminalText(grp.group)}`)} ${pc.dim(`[${grp.skills.map(sanitizeTerminalText).join(", ")}]`)} ${pc.dim(`(${grp.reasons.map(sanitizeTerminalText).join(", ")})`)}  ${icons.arrow} ${pc.dim(`skillctl add @${sanitizeTerminalText(grp.group)}`)}`,
      );
    }
  }

  if (suggestions.libraryToEnable.length > 0) {
    console.log(`\n  ${pc.bold("Already in your library (ready to add)")}`);
    for (const item of suggestions.libraryToEnable) {
      console.log(
        `    ${icons.ok} ${pc.cyan(sanitizeTerminalText(item.skill))} ${pc.dim(`(${item.reasons.map(sanitizeTerminalText).join(", ")})`)}  ${icons.arrow} ${pc.dim(`skillctl add ${sanitizeTerminalText(item.skill)}`)}`,
      );
    }
  }

  if (suggestions.stackGaps.length > 0) {
    console.log(`\n  ${pc.bold("Uncovered stack areas (create or install a skill)")}`);
    for (const gap of suggestions.stackGaps) {
      const ruleFlags: string[] = [];
      if (gap.matchRule.deps?.length) {
        ruleFlags.push(`--deps '${gap.matchRule.deps.join(",")}'`);
      }
      if (gap.matchRule.files?.length) {
        ruleFlags.push(`--files '${gap.matchRule.files.join(",")}'`);
      }
      console.log(
        `    ${icons.bullet} ${pc.bold(gap.label)} ${pc.dim(`(${gap.matchedSignals.map(sanitizeTerminalText).join(", ")})`)}`,
      );
      console.log(`      ${pc.dim(gap.reason)}`);
      console.log(
        `      ${icons.arrow} ${pc.cyan(`skillctl new ${gap.suggestedSkillName} --template workflow${ruleFlags.length ? " " + ruleFlags.join(" ") : ""}`)}`,
      );
    }
  }

  if (suggestions.contextExtractions.length > 0) {
    console.log(
      `\n  ${pc.bold("Always-on docs with sections to extract into skills")}`,
    );
    for (const ext of suggestions.contextExtractions) {
      const safeHeading = sanitizeTerminalText(ext.heading).replace(/"/g, '\\"');
      console.log(
        `    ${icons.warn} ${pc.yellow(ext.file)} ${pc.dim(`(## ${sanitizeTerminalText(ext.heading)} · ~${ext.sectionTokens} tokens)`)}`,
      );
      console.log(`      ${pc.dim(ext.reason)}`);
      console.log(
        `      ${icons.arrow} ${pc.cyan(`skillctl extract ${ext.file} --section "${safeHeading}" --name ${ext.suggestedSkillName}`)}`,
      );
    }
  }

  if (suggestions.mcpSuggestions.length > 0) {
    console.log(
      `\n  ${pc.bold("MCP servers without a companion recipe skill")}`,
    );
    for (const mcp of suggestions.mcpSuggestions) {
      console.log(
        `    ${icons.bullet} ${badge("MCP", "magenta")} ${pc.bold(sanitizeTerminalText(mcp.server))} ${pc.dim(`(${mcp.configFile})`)}  ${icons.arrow} ${pc.cyan(`skillctl new ${mcp.suggestedSkillName}`)}`,
      );
    }
  }

  if (suggestions.workflowCandidates.length > 0) {
    console.log(`\n  ${pc.bold("Repo scripts / workflows suitable as skills")}`);
    for (const wf of suggestions.workflowCandidates) {
      console.log(
        `    ${icons.bullet} ${pc.bold(sanitizeTerminalText(wf.label))} ${pc.dim(`(${sanitizeTerminalText(wf.source)})`)} — ${pc.dim(sanitizeTerminalText(wf.reason))}`,
      );
      console.log(
        `      ${icons.arrow} ${pc.cyan(`skillctl new ${wf.suggestedSkillName} --template workflow`)}`,
      );
    }
  }

  if (suggestions.inferredMatchRules.length > 0) {
    console.log(
      `\n  ${pc.bold("Library skills missing auto-match rules in index.yaml")}`,
    );
    for (const inf of suggestions.inferredMatchRules) {
      const parts: string[] = [];
      if (inf.rule.deps?.length) parts.push(`deps=[${inf.rule.deps.join(", ")}]`);
      if (inf.rule.files?.length) parts.push(`files=[${inf.rule.files.join(", ")}]`);
      console.log(
        `    ${icons.bullet} ${pc.cyan(inf.skill)} ${pc.dim(`(${inf.matchedLabel})`)}  ${icons.arrow} ${pc.dim(parts.join(" "))}`,
      );
    }
    if (appliedRuleSkills.length > 0) {
      console.log(
        `    ${icons.ok} ${pc.green(`Applied ${appliedRuleSkills.length} match rule(s) to index.yaml.`)}`,
      );
    } else {
      console.log(
        `    ${pc.dim("Tip: run `skillctl suggest --apply-rules` to save these match rules into index.yaml.")}`,
      );
    }
  }

  console.log(
    `\n  ${pc.dim("Tip: run `skillctl suggest --prompt` to generate a ready-to-paste prompt for your AI coding agent.")}\n`,
  );
}
