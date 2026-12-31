import path from "node:path";
import pc from "picocolors";
import {
  generateLockfile,
  LockfileSecurityError,
  LockfileUsageError,
  resolveLockfilePath,
  verifyLockfile,
  writeLockfileAtomic,
} from "../lockfile.js";
import { icons, sanitizeTerminalText, sectionHeader } from "../ui.js";

export interface LockGenerateOptions {
  dir?: string;
  file?: string;
  dryRun?: boolean;
  json?: boolean;
}

export interface LockVerifyOptions {
  dir?: string;
  file?: string;
  json?: boolean;
}

export async function runLockGenerateCommand(options: LockGenerateOptions = {}): Promise<void> {
  try {
    const lockfilePath = await resolveLockfilePath(options.dir, options.file);
    const lockfile = await generateLockfile(options.dir);
    const skillNames = Object.keys(lockfile.skills);

    if (!options.dryRun) {
      await writeLockfileAtomic(lockfilePath, lockfile);
    }

    if (options.json) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            dryRun: Boolean(options.dryRun),
            lockfile: path.basename(lockfilePath),
            lockfileVersion: lockfile.lockfileVersion,
            skillCount: skillNames.length,
            skills: lockfile.skills,
          },
          null,
          2,
        ),
      );
      return;
    }

    console.log(
      sectionHeader(
        "skillctl lock",
        options.dryRun ? "dry-run" : sanitizeTerminalText(path.basename(lockfilePath)),
      ),
    );
    if (skillNames.length === 0) {
      console.log(
        pc.dim(
          `  ${options.dryRun ? "Would write" : "Wrote"} empty ${sanitizeTerminalText(path.basename(lockfilePath))} (0 skills detected in project).\n`,
        ),
      );
      return;
    }
    for (const name of skillNames) {
      const entry = lockfile.skills[name]!;
      const fileCount = Object.keys(entry.files).length;
      console.log(
        `  ${icons.ok} ${pc.bold(sanitizeTerminalText(name))} ${pc.dim(`${entry.integrity.slice(0, 19)}… (${fileCount} file${fileCount === 1 ? "" : "s"}, ${sanitizeTerminalText(entry.source)})`)}`,
      );
    }
    console.log(
      `\n  ${options.dryRun ? pc.yellow("Dry run:") : pc.green("Locked")} ${skillNames.length} skill(s) → ${pc.bold(sanitizeTerminalText(path.basename(lockfilePath)))}\n`,
    );
  } catch (err) {
    if (err instanceof LockfileSecurityError) {
      if (options.json) {
        console.log(
          JSON.stringify(
            {
              ok: false,
              error: err.message,
              violations: err.violations,
            },
            null,
            2,
          ),
        );
      } else {
        console.error(pc.red(`${icons.err} ${sanitizeTerminalText(err.message)}`));
        for (const v of err.violations) {
          console.error(
            `  ${icons.bullet} ${pc.bold(sanitizeTerminalText(v.skill))}/${sanitizeTerminalText(v.path)}: ${sanitizeTerminalText(v.reason)}`,
          );
        }
      }
      process.exitCode = 1;
      return;
    }
    if (err instanceof LockfileUsageError) {
      if (options.json) {
        console.log(JSON.stringify({ ok: false, error: err.message }, null, 2));
      } else {
        console.error(pc.red(`${icons.err} ${sanitizeTerminalText(err.message)}`));
      }
      process.exitCode = 2;
      return;
    }
    throw err;
  }
}

export async function runLockVerifyCommand(options: LockVerifyOptions = {}): Promise<void> {
  try {
    const result = await verifyLockfile(options.dir, options.file);

    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
      if (!result.ok) process.exitCode = 1;
      return;
    }

    console.log(sectionHeader("skillctl lock verify", sanitizeTerminalText(result.lockfile)));

    if (result.ok) {
      console.log(
        `  ${icons.ok} ${pc.green(`All ${result.skillCount} skill(s) match ${sanitizeTerminalText(result.lockfile)}.`)}\n`,
      );
      return;
    }

    for (const v of result.violations) {
      console.log(
        `  ${icons.err} ${pc.red("SECURITY")} ${pc.bold(sanitizeTerminalText(v.skill))}/${sanitizeTerminalText(v.path)}: ${sanitizeTerminalText(v.reason)}`,
      );
    }
    for (const a of result.added) {
      console.log(
        `  ${icons.warn} ${pc.yellow("ADDED")}    ${pc.bold(sanitizeTerminalText(a.skill))} ${pc.dim(`(${a.integrity.slice(0, 19)}…)`)}`,
      );
    }
    for (const r of result.removed) {
      console.log(
        `  ${icons.err} ${pc.red("REMOVED")}  ${pc.bold(sanitizeTerminalText(r.skill))} ${pc.dim(`(${r.integrity.slice(0, 19)}…)`)}`,
      );
    }
    for (const m of result.modified) {
      console.log(
        `  ${icons.err} ${pc.red("MODIFIED")} ${pc.bold(sanitizeTerminalText(m.skill))} ${pc.dim(`expected ${m.expectedIntegrity.slice(0, 19)}… · actual ${m.actualIntegrity.slice(0, 19)}…`)}`,
      );
      for (const f of m.files.added) {
        console.log(`      ${pc.yellow("+")} ${sanitizeTerminalText(f)}`);
      }
      for (const f of m.files.removed) {
        console.log(`      ${pc.red("-")} ${sanitizeTerminalText(f)}`);
      }
      for (const f of m.files.modified) {
        console.log(`      ${pc.red("~")} ${sanitizeTerminalText(f.file)}`);
      }
    }

    console.log(
      `\n  ${pc.red("Lockfile verification failed.")} Review changes and run ${pc.cyan("skillctl lock")} after auditing.\n`,
    );
    process.exitCode = 1;
  } catch (err) {
    if (err instanceof LockfileUsageError) {
      if (options.json) {
        console.log(JSON.stringify({ ok: false, error: err.message }, null, 2));
      } else {
        console.error(pc.red(`${icons.err} ${sanitizeTerminalText(err.message)}`));
      }
      process.exitCode = 2;
      return;
    }
    throw err;
  }
}
