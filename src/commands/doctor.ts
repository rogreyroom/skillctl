import pc from "picocolors";
import { loadConfig } from "../config.js";
import { runDoctor, runDoctorAll } from "../doctor.js";
import { resolveProjectDir } from "../paths.js";
import type { DoctorIssue } from "../types.js";
import { badge, icons, sanitizeTerminalText, sectionHeader } from "../ui.js";

export async function runDoctorCommand(options: {
  fix?: boolean;
  all?: boolean;
  strict?: boolean;
  ci?: boolean;
  allowlist?: boolean;
  noAllowlist?: boolean;
  offline?: boolean;
  dir?: string;
  json?: boolean;
}): Promise<void> {
  const isOffline = Boolean(
    options.offline || process.env.SKILLCTL_OFFLINE === "1",
  );
  const config = await loadConfig();
  const projectDir = options.all ? undefined : await resolveProjectDir(options.dir);
  const noAllowlist = options.allowlist === false || Boolean(options.noAllowlist);
  const ignoredIssues: DoctorIssue[] = [];
  const issues = options.all
    ? await runDoctorAll(config, { noAllowlist, ignoredOut: ignoredIssues })
    : await runDoctor(config, projectDir, { noAllowlist, ignoredOut: ignoredIssues });
  const isStrict = Boolean(options.strict || options.ci);

  if (options.json) {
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
