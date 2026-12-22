import * as p from "@clack/prompts";
import pc from "picocolors";
import {
  listAllBackedUpSkills,
  listSkillBackups,
  restoreSkillBackup,
} from "../backups.js";
import { isSafeSkillSegment } from "../paths.js";
import {
  badge,
  icons,
  isInteractiveTty,
  sanitizeTerminalText,
  sectionHeader,
} from "../ui.js";

export interface RollbackCommandOptions {
  list?: boolean;
  to?: string;
  json?: boolean;
}

export async function runRollbackCommand(
  skillArg?: string,
  options: RollbackCommandOptions = {},
): Promise<void> {
  let skillName = skillArg?.trim();

  if (options.list) {
    if (!skillName) {
      const all = await listAllBackedUpSkills();
      if (options.json) {
        console.log(
          JSON.stringify(
            {
              skills: all.map((entry) => ({
                skill: entry.skill,
                count: entry.count,
                latest: {
                  id: entry.latest.id,
                  reason: entry.latest.reason,
                  createdAt: entry.latest.createdAt,
                  hash: entry.latest.hash,
                  isPrivate: entry.latest.isPrivate,
                  ...(entry.latest.commit ? { commit: entry.latest.commit } : {}),
                },
              })),
            },
            null,
            2,
          ),
        );
        return;
      }

      if (all.length === 0) {
        console.log(
          pc.dim(
            "No skill snapshots found yet. Snapshots are created automatically before update, promote, extract, split, and rename.",
          ),
        );
        return;
      }

      console.log(sectionHeader("Skill Snapshots"));
      for (const entry of all) {
        console.log(
          `  ${pc.bold(sanitizeTerminalText(entry.skill))} ${pc.dim(`(${entry.count} snapshot${entry.count === 1 ? "" : "s"}, latest: ${sanitizeTerminalText(entry.latest.id)} · ${sanitizeTerminalText(entry.latest.reason)})`)}`,
        );
      }
      console.log(
        pc.dim(
          "\nRun `skillctl rollback <skill> --list` to inspect snapshots or `skillctl rollback <skill>` to restore the latest.",
        ),
      );
      return;
    }

    if (!isSafeSkillSegment(skillName)) {
      const msg = `Invalid skill name "${sanitizeTerminalText(skillName)}".`;
      if (options.json) {
        console.log(JSON.stringify({ error: msg, skill: skillName, backups: [] }, null, 2));
      } else {
        console.error(pc.red(msg));
      }
      process.exitCode = 1;
      return;
    }

    const backups = await listSkillBackups(skillName);
    if (options.json) {
      console.log(
        JSON.stringify(
          {
            skill: skillName,
            backups: backups.map(({ backupDir: _b, skillDir: _s, ...meta }) => meta),
          },
          null,
          2,
        ),
      );
      return;
    }

    if (backups.length === 0) {
      console.log(
        pc.yellow(`No snapshots found for "${sanitizeTerminalText(skillName)}".`),
      );
      return;
    }

    console.log(sectionHeader(`Snapshots for ${sanitizeTerminalText(skillName)}`));
    for (let i = 0; i < backups.length; i++) {
      const b = backups[i]!;
      const latestTag = i === 0 ? ` ${badge("latest", "cyan")}` : "";
      const commitTag = b.commit
        ? ` @ ${sanitizeTerminalText(b.commit.slice(0, 7))}`
        : "";
      const privTag = b.isPrivate ? ` ${badge("private", "yellow")}` : "";
      console.log(
        `  ${pc.bold(sanitizeTerminalText(b.id))}${latestTag}${privTag} ${pc.dim(`${sanitizeTerminalText(b.reason)} · ${sanitizeTerminalText(b.hash)}${commitTag}`)}`,
      );
    }
    return;
  }

  if (options.to !== undefined && !options.to.trim()) {
    const msg = "Invalid empty snapshot ID for --to.";
    if (options.json) {
      console.log(JSON.stringify({ restored: false, error: msg }, null, 2));
    } else {
      console.error(pc.red(msg));
    }
    process.exitCode = 1;
    return;
  }

  let targetId = options.to?.trim();

  // Interactive picker when <skill> is omitted in TTY
  if (!skillName) {
    if (!options.json && isInteractiveTty()) {
      const all = await listAllBackedUpSkills();
      if (all.length === 0) {
        console.log(pc.dim("No skill snapshots available to restore."));
        return;
      }
      const chosenSkill = await p.select({
        message: "Select a skill to roll back:",
        options: all.map((entry) => ({
          value: entry.skill,
          label: sanitizeTerminalText(entry.skill),
          hint: `${entry.count} snapshot${entry.count === 1 ? "" : "s"}, latest ${sanitizeTerminalText(entry.latest.id)} (${sanitizeTerminalText(entry.latest.reason)})`,
        })),
      });
      if (p.isCancel(chosenSkill)) {
        p.cancel("Cancelled.");
        return;
      }
      skillName = String(chosenSkill);

      if (!targetId) {
        const backups = await listSkillBackups(skillName);
        if (backups.length > 1) {
          const chosenId = await p.select({
            message: `Select snapshot to restore for "${sanitizeTerminalText(skillName)}":`,
            options: backups.map((b, idx) => ({
              value: b.id,
              label: `${sanitizeTerminalText(b.id)}${idx === 0 ? " (latest)" : ""}`,
              hint: `${sanitizeTerminalText(b.reason)} · ${sanitizeTerminalText(b.hash)}${b.commit ? ` @ ${sanitizeTerminalText(b.commit.slice(0, 7))}` : ""}`,
            })),
          });
          if (p.isCancel(chosenId)) {
            p.cancel("Cancelled.");
            return;
          }
          targetId = String(chosenId);
        }
      }
    } else {
      const msg =
        "Specify a skill name (`skillctl rollback <skill>`), or pass `--list` to view available snapshots.";
      if (options.json) {
        console.log(JSON.stringify({ error: msg, restored: false }, null, 2));
      } else {
        console.error(pc.red(msg));
      }
      process.exitCode = 1;
      return;
    }
  }

  try {
    const result = await restoreSkillBackup(skillName, targetId);
    if (options.json) {
      console.log(
        JSON.stringify(
          {
            restored: true,
            ...result,
          },
          null,
          2,
        ),
      );
      return;
    }

    console.log(
      `${icons.ok} Restored ${pc.bold(sanitizeTerminalText(result.skill))} from snapshot ${pc.cyan(sanitizeTerminalText(result.backup.id))} ${pc.dim(`(${sanitizeTerminalText(result.backup.reason)}, hash ${sanitizeTerminalText(result.hash)})`)}`,
    );
    console.log(pc.dim(`  Location: ${sanitizeTerminalText(result.destDir)}`));
    if (result.shadowedPublicDir) {
      console.log(
        pc.yellow(
          `  Note: a public copy also exists at ${sanitizeTerminalText(result.shadowedPublicDir)}. The private version takes precedence — run \`skillctl doctor --fix\` or remove the public copy to avoid duplicates.`,
        ),
      );
    }
    if (result.backup.renamedTo) {
      console.log(
        pc.dim(
          `  Note: this snapshot was taken before renaming to "${sanitizeTerminalText(result.backup.renamedTo)}".`,
        ),
      );
    }
    if (result.preRollbackBackupId) {
      console.log(
        pc.dim(
          `  Previous state saved as snapshot ${sanitizeTerminalText(result.preRollbackBackupId)} (undo with \`skillctl rollback ${sanitizeTerminalText(result.skill)} --to ${sanitizeTerminalText(result.preRollbackBackupId)}\`).`,
        ),
      );
    }
    console.log(
      pc.dim(
        "  Tip: run `skillctl sync` in projects using --copy to propagate the restored version.",
      ),
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (options.json) {
      console.log(
        JSON.stringify(
          {
            restored: false,
            skill: skillName,
            error: msg,
          },
          null,
          2,
        ),
      );
    } else {
      console.error(pc.red(msg));
    }
    process.exitCode = 1;
  }
}
