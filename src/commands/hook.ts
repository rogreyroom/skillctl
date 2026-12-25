import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import pc from "picocolors";
import { resolveGitInfo } from "../linker.js";
import { expandHome, isPathInside, pathsEqual, resolveProjectDir } from "../paths.js";
import { badge, icons, sectionHeader } from "../ui.js";

const execFileAsync = promisify(execFile);

export const HOOK_START = "# >>> skillctl hook >>>";
export const HOOK_END = "# <<< skillctl hook <<<";
export const MANAGED_HOOKS = ["post-checkout", "post-merge"] as const;

const POSIX_SHEBANG_RE =
  /^#!\s*(?:\/usr\/bin\/env\s+(?:-S\s+)?(?:ba|da|z|k)?sh\b|\/\S*\/(?:ba|da|z|k)?sh\b)/;

function isPosixShellHook(content: string): boolean {
  const firstLine = content.split(/\r?\n/, 1)[0]?.trim() ?? "";
  if (!firstLine.startsWith("#!")) return true;
  return POSIX_SHEBANG_RE.test(firstLine);
}

function buildHookBlock(
  hookName: (typeof MANAGED_HOOKS)[number],
  preservePriorExitCode: boolean,
): string {
  const lines = [HOOK_START];
  if (preservePriorExitCode) {
    lines.push("_skillctl_prev_rc=$?");
  }
  if (hookName === "post-checkout") {
    lines.push('if [ "${3:-1}" = "1" ] && command -v skillctl >/dev/null 2>&1; then');
  } else {
    lines.push("if command -v skillctl >/dev/null 2>&1; then");
  }
  lines.push(
    '  if [ -f ".skillctl.json" ] || [ -f ".skillctl.local.json" ]; then',
    "    skillctl sync >/dev/null 2>&1 || true",
    "  fi",
    "fi",
  );
  if (preservePriorExitCode) {
    lines.push("if [ $_skillctl_prev_rc -ne 0 ]; then exit $_skillctl_prev_rc; fi");
  }
  lines.push(HOOK_END);
  return lines.join("\n");
}

function stripHookBlock(content: string): {
  stripped: string;
  hadBlock: boolean;
} {
  const lines = content.split(/\r?\n/);
  const startLineIdx = lines.findIndex((l) => l.trim() === HOOK_START);
  const endLineIdx =
    startLineIdx === -1
      ? -1
      : lines.findIndex((l, idx) => idx > startLineIdx && l.trim() === HOOK_END);
  if (startLineIdx === -1 || endLineIdx === -1) {
    return { stripped: content, hadBlock: false };
  }
  const before = lines.slice(0, startLineIdx).join("\n").trimEnd();
  const after = lines
    .slice(endLineIdx + 1)
    .join("\n")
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

export async function resolveGitHooksDir(projectDir: string): Promise<string | null> {
  const gitInfo = await resolveGitInfo(projectDir);
  if (!gitInfo) return null;

  try {
    const { stdout } = await execFileAsync("git", ["config", "--get", "core.hooksPath"], {
      cwd: projectDir,
    });
    const customPath = stdout.trim();
    if (customPath) {
      if (customPath === "~" || customPath.startsWith("~/") || customPath.startsWith("~\\")) {
        return expandHome(customPath);
      }
      return path.resolve(projectDir, customPath);
    }
  } catch {
    // core.hooksPath not set — use default commonGitDir/hooks
  }

  return path.join(gitInfo.commonGitDir, "hooks");
}

async function assertSafeHooksDir(projectDir: string, hooksDir: string): Promise<void> {
  const absHooks = path.resolve(hooksDir);
  const absProject = path.resolve(projectDir);
  try {
    const st = await fs.lstat(absHooks);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to operate on symlinked git hooks directory "${absHooks}".`);
    }
    if (!st.isDirectory()) {
      throw new Error(`Git hooks path "${absHooks}" is not a directory.`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw err;
    }
  }
  if (isPathInside(absHooks, absProject)) {
    const rel = path.relative(absProject, absHooks);
    let cur = absProject;
    for (const seg of rel.split(path.sep).filter(Boolean)) {
      cur = path.join(cur, seg);
      try {
        const st = await fs.lstat(cur);
        if (st.isSymbolicLink()) {
          throw new Error(`Refusing to traverse symlinked hooks path component "${cur}".`);
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") break;
        throw err;
      }
    }
    const realProject = await fs.realpath(absProject).catch(() => absProject);
    const realHooks = await fs.realpath(absHooks).catch(() => null);
    if (realHooks && !pathsEqual(realHooks, realProject) && !isPathInside(realHooks, realProject)) {
      throw new Error(`Git hooks directory "${absHooks}" resolves outside project directory.`);
    }
  }
}

export async function runHookInstallCommand(options: { dir?: string }): Promise<void> {
  const projectDir = await resolveProjectDir(options.dir);
  const hooksDir = await resolveGitHooksDir(projectDir);
  if (!hooksDir) {
    console.error(pc.red(`No git repository found at ${projectDir}. Run inside a git repository.`));
    process.exitCode = 1;
    return;
  }
  try {
    await assertSafeHooksDir(projectDir, hooksDir);
  } catch (err) {
    console.error(pc.red(err instanceof Error ? err.message : String(err)));
    process.exitCode = 1;
    return;
  }

  await fs.mkdir(hooksDir, { recursive: true });
  const installed: string[] = [];

  for (const hookName of MANAGED_HOOKS) {
    const hookPath = path.join(hooksDir, hookName);
    let existing = "";
    let existingMode: number | null = null;
    try {
      const lstat = await fs.lstat(hookPath);
      if (lstat.isSymbolicLink()) {
        console.error(pc.red(`Refusing to modify symlinked git hook "${hookPath}".`));
        process.exitCode = 1;
        continue;
      }
      existingMode = lstat.mode & 0o777;
      existing = await fs.readFile(hookPath, "utf8");
    } catch {
      existing = "";
    }

    if (existing.trim() && !isPosixShellHook(existing)) {
      console.error(
        pc.red(
          `Existing "${hookName}" hook uses a non-POSIX shell interpreter; refusing to append POSIX sh commands.`,
        ),
      );
      process.exitCode = 1;
      continue;
    }

    const { stripped } = stripHookBlock(existing);
    const hasExistingBody = !isOnlyShebangOrEmpty(stripped);
    const block = buildHookBlock(hookName, hasExistingBody);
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
      const targetMode = existingMode !== null ? existingMode | 0o100 : 0o755;
      await fs.chmod(hookPath, targetMode);
    } catch {
      // chmod may be a no-op on Windows
    }
    installed.push(hookName);
  }

  if (installed.length > 0) {
    console.log(
      `${icons.ok} ${pc.green(`Installed git hook(s) in ${hooksDir}:`)} ${installed.join(", ")}`,
    );
    console.log(
      pc.dim("  `skillctl sync` will now run automatically after `git checkout` and `git merge`."),
    );
  }
}

export async function runHookUninstallCommand(options: { dir?: string }): Promise<void> {
  const projectDir = await resolveProjectDir(options.dir);
  const hooksDir = await resolveGitHooksDir(projectDir);
  if (!hooksDir) {
    console.error(pc.red(`No git repository found at ${projectDir}. Run inside a git repository.`));
    process.exitCode = 1;
    return;
  }
  try {
    await assertSafeHooksDir(projectDir, hooksDir);
  } catch (err) {
    console.error(pc.red(err instanceof Error ? err.message : String(err)));
    process.exitCode = 1;
    return;
  }

  const removed: string[] = [];

  for (const hookName of MANAGED_HOOKS) {
    const hookPath = path.join(hooksDir, hookName);
    let existing: string;
    try {
      const lstat = await fs.lstat(hookPath);
      if (lstat.isSymbolicLink()) continue;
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
    process.exitCode = 1;
    if (options.json) {
      console.log(
        JSON.stringify({ isGitRepo: false, projectDir, hooksDir: null, hooks: {} }, null, 2),
      );
      return;
    }
    console.error(pc.red(`No git repository found at ${projectDir}.`));
    return;
  }

  const statuses: Record<string, boolean> = {};
  for (const hookName of MANAGED_HOOKS) {
    const hookPath = path.join(hooksDir, hookName);
    try {
      const lstat = await fs.lstat(hookPath);
      if (lstat.isSymbolicLink() || !lstat.isFile()) {
        statuses[hookName] = false;
        continue;
      }
      const content = await fs.readFile(hookPath, "utf8");
      const { hadBlock } = stripHookBlock(content);
      statuses[hookName] = hadBlock;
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
