import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import pc from "picocolors";
import { resolveGitInfo } from "../linker.js";
import { resolveProjectDir } from "../paths.js";
import { badge, icons, sectionHeader } from "../ui.js";

const execFileAsync = promisify(execFile);

export const HOOK_START = "# >>> skillctl hook >>>";
export const HOOK_END = "# <<< skillctl hook <<<";
export const MANAGED_HOOKS = ["post-checkout", "post-merge"] as const;

function buildHookBlock(): string {
  return [
    HOOK_START,
    "if command -v skillctl >/dev/null 2>&1; then",
    '  if [ -f ".skillctl.json" ] || [ -f ".skillctl.local.json" ]; then',
    "    skillctl sync >/dev/null 2>&1 || true",
    "  fi",
    "fi",
    HOOK_END,
  ].join("\n");
}

function stripHookBlock(content: string): {
  stripped: string;
  hadBlock: boolean;
} {
  const startIdx = content.indexOf(HOOK_START);
  const endIdx = content.indexOf(HOOK_END);
  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) {
    return { stripped: content, hadBlock: false };
  }
  const before = content.slice(0, startIdx).trimEnd();
  const after = content
    .slice(endIdx + HOOK_END.length)
    .replace(/^\r?\n/, "")
    .trimEnd();
  const joined = [before, after].filter(Boolean).join("\n");
  return { stripped: joined, hadBlock: true };
}

function isOnlyShebangOrEmpty(content: string): boolean {
  const lines = content
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return true;
  if (lines.length === 1 && lines[0].startsWith("#!")) return true;
  return false;
}

export async function resolveGitHooksDir(
  projectDir: string,
): Promise<string | null> {
  const gitInfo = await resolveGitInfo(projectDir);
  if (!gitInfo) return null;

  try {
    const { stdout } = await execFileAsync(
      "git",
      ["config", "--get", "core.hooksPath"],
      { cwd: projectDir },
    );
    const customPath = stdout.trim();
    if (customPath) {
      return path.resolve(projectDir, customPath);
    }
  } catch {
    // core.hooksPath not set — use default commonGitDir/hooks
  }

  return path.join(gitInfo.commonGitDir, "hooks");
}

export async function runHookInstallCommand(options: {
  dir?: string;
}): Promise<void> {
  const projectDir = await resolveProjectDir(options.dir);
  const hooksDir = await resolveGitHooksDir(projectDir);
  if (!hooksDir) {
    console.error(
      pc.red(
        `No git repository found at ${projectDir}. Run inside a git repository.`,
      ),
    );
    process.exitCode = 1;
    return;
  }

  await fs.mkdir(hooksDir, { recursive: true });
  const block = buildHookBlock();
  const installed: string[] = [];

  for (const hookName of MANAGED_HOOKS) {
    const hookPath = path.join(hooksDir, hookName);
    let existing = "";
    try {
      existing = await fs.readFile(hookPath, "utf8");
    } catch {
      existing = "";
    }

    const { stripped } = stripHookBlock(existing);
    let nextContent: string;
    if (stripped.trim()) {
      const base = stripped.startsWith("#!")
        ? stripped.trimEnd()
        : `#!/bin/sh\n${stripped.trimEnd()}`;
      nextContent = `${base}\n\n${block}\n`;
    } else {
      nextContent = `#!/bin/sh\n\n${block}\n`;
    }

    await fs.writeFile(hookPath, nextContent, "utf8");
    try {
      await fs.chmod(hookPath, 0o755);
    } catch {
      // chmod may be a no-op on Windows
    }
    installed.push(hookName);
  }

  console.log(
    `${icons.ok} ${pc.green(`Installed git hook(s) in ${hooksDir}:`)} ${installed.join(", ")}`,
  );
  console.log(
    pc.dim(
      "  `skillctl sync` will now run automatically after `git checkout` and `git merge`.",
    ),
  );
}

export async function runHookUninstallCommand(options: {
  dir?: string;
}): Promise<void> {
  const projectDir = await resolveProjectDir(options.dir);
  const hooksDir = await resolveGitHooksDir(projectDir);
  if (!hooksDir) {
    console.error(
      pc.red(
        `No git repository found at ${projectDir}. Run inside a git repository.`,
      ),
    );
    process.exitCode = 1;
    return;
  }

  const removed: string[] = [];

  for (const hookName of MANAGED_HOOKS) {
    const hookPath = path.join(hooksDir, hookName);
    let existing: string;
    try {
      existing = await fs.readFile(hookPath, "utf8");
    } catch {
      continue;
    }

    const { stripped, hadBlock } = stripHookBlock(existing);
    if (!hadBlock) continue;

    if (isOnlyShebangOrEmpty(stripped)) {
      await fs.rm(hookPath, { force: true });
    } else {
      await fs.writeFile(hookPath, stripped.trimEnd() + "\n", "utf8");
    }
    removed.push(hookName);
  }

  if (removed.length > 0) {
    console.log(
      `${icons.ok} ${pc.green(`Removed skillctl git hook(s) from ${hooksDir}:`)} ${removed.join(", ")}`,
    );
  } else {
    console.log(pc.dim(`No skillctl git hooks found in ${hooksDir}.`));
  }
}

export async function runHookStatusCommand(options: {
  dir?: string;
  json?: boolean;
}): Promise<void> {
  const projectDir = await resolveProjectDir(options.dir);
  const hooksDir = await resolveGitHooksDir(projectDir);
  if (!hooksDir) {
    if (options.json) {
      console.log(
        JSON.stringify(
          { isGitRepo: false, projectDir, hooksDir: null, hooks: {} },
          null,
          2,
        ),
      );
      return;
    }
    console.error(pc.red(`No git repository found at ${projectDir}.`));
    process.exitCode = 1;
    return;
  }

  const statuses: Record<string, boolean> = {};
  for (const hookName of MANAGED_HOOKS) {
    const hookPath = path.join(hooksDir, hookName);
    try {
      const content = await fs.readFile(hookPath, "utf8");
      statuses[hookName] =
        content.includes(HOOK_START) && content.includes(HOOK_END);
    } catch {
      statuses[hookName] = false;
    }
  }

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          isGitRepo: true,
          projectDir,
          hooksDir,
          hooks: statuses,
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log(sectionHeader("skillctl git hooks", hooksDir));
  for (const hookName of MANAGED_HOOKS) {
    const active = statuses[hookName];
    console.log(
      `  ${active ? icons.ok : pc.dim("○")} ${pc.bold(hookName)} ${active ? badge("installed", "green") : badge("not installed", "dim")}`,
    );
  }
  console.log("");
}
