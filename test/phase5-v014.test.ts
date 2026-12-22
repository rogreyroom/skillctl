import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createSkillBackup,
  listAllBackedUpSkills,
  listSkillBackups,
  MAX_BACKUPS_PER_SKILL,
} from "../src/backups.js";
import { createDefaultConfig, loadMergedProjectManifest, saveConfig } from "../src/config.js";
import { detectProjectGroups, detectProjectSkills } from "../src/detect.js";
import {
  ensureLibraryScaffold,
  loadLibraryIndex,
  saveLibraryIndex,
} from "../src/library.js";
import {
  getLibraryIndexPath,
  getLibrarySkillsDir,
  getPrivateLibraryPath,
  getProjectAgentsSkillsDir,
} from "../src/paths.js";
import { runExtractCommand } from "../src/commands/extract.js";
import { runFindCommand } from "../src/commands/find.js";
import { runGroupRmCommand } from "../src/commands/group.js";
import { runInitCommand } from "../src/commands/init.js";
import { runInstallCommand } from "../src/commands/install.js";
import { runRenameSkillCommand } from "../src/commands/lifecycle.js";
import { defaultLsRemote, runOutdatedCommand } from "../src/commands/outdated.js";
import { runProjectAddCommand } from "../src/commands/project.js";
import { runRollbackCommand } from "../src/commands/rollback.js";
import { runSplitCommand } from "../src/commands/split.js";
import { runSuggestCommand } from "../src/commands/suggest.js";
import { runPromoteCommand } from "../src/commands/sync-loop.js";
import { runUpdateCommand } from "../src/commands/update.js";

const execFileAsync = promisify(execFile);

async function writeSkill(
  baseDir: string,
  name: string,
  description = "Helps with testing skillctl workflows. Use when testing.",
  body = "# Skill\n\nInstructions.\n",
): Promise<string> {
  const dir = path.join(baseDir, name);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}`,
    "utf8",
  );
  return dir;
}

function captureJsonLogs(): { logs: string[]; restore: () => void } {
  const logs: string[] = [];
  const spy = vi.spyOn(console, "log").mockImplementation((...args) => {
    logs.push(args.map(String).join(" "));
  });
  return {
    logs,
    restore: () => spy.mockRestore(),
  };
}

describe("Phase 5 (v0.14.0): Snapshots & Rollback, Outdated, Split, Group Match, Similarity", () => {
  let tmpHome: string;
  let libraryPath: string;
  let projectDir: string;
  let prevHome: string | undefined;
  let prevConfigDir: string | undefined;

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "skillctl-p5-"));
    prevHome = process.env.SKILLCTL_HOME;
    prevConfigDir = process.env.SKILLCTL_CONFIG_DIR;
    process.env.SKILLCTL_HOME = tmpHome;
    process.env.SKILLCTL_CONFIG_DIR = path.join(tmpHome, ".config", "skillctl");

    libraryPath = path.join(tmpHome, "dotfiles", "agent-skills");
    projectDir = path.join(tmpHome, "projects", "demo-app");
    await ensureLibraryScaffold(libraryPath);
    await fs.mkdir(path.join(projectDir, ".git", "info"), { recursive: true });

    const config = createDefaultConfig();
    config.libraryPath = libraryPath;
    await saveConfig(config);
  });

  afterEach(async () => {
    process.exitCode = 0;
    vi.restoreAllMocks();
    if (prevHome === undefined) delete process.env.SKILLCTL_HOME;
    else process.env.SKILLCTL_HOME = prevHome;
    if (prevConfigDir === undefined) delete process.env.SKILLCTL_CONFIG_DIR;
    else process.env.SKILLCTL_CONFIG_DIR = prevConfigDir;
    await fs.rm(tmpHome, { recursive: true, force: true });
  });

  it("enforces last-5 retention per skill and restores specific or latest snapshots via rollback", async () => {
    const pubSkillsDir = getLibrarySkillsDir(libraryPath);
    const skillDir = await writeSkill(
      pubSkillsDir,
      "alpha-skill",
      "Version 0 description for testing snapshots.",
      "# Alpha\n\nVersion 0.\n",
    );

    const createdIds: string[] = [];
    for (let i = 1; i <= 7; i++) {
      await fs.writeFile(
        path.join(skillDir, "SKILL.md"),
        `---\nname: alpha-skill\ndescription: Version ${i} description for testing snapshots.\n---\n\n# Alpha\n\nVersion ${i}.\n`,
        "utf8",
      );
      const meta = await createSkillBackup(skillDir, {
        skill: "alpha-skill",
        reason: "update",
      });
      expect(meta).not.toBeNull();
      createdIds.push(meta!.id);
    }

    const backups = await listSkillBackups("alpha-skill");
    expect(backups).toHaveLength(MAX_BACKUPS_PER_SKILL);
    // Oldest two should have been pruned; newest five kept
    expect(backups.map((b) => b.id)).toEqual(createdIds.slice(-5).reverse());

    // Mutate current skill to Version 99
    await fs.writeFile(
      path.join(skillDir, "SKILL.md"),
      `---\nname: alpha-skill\ndescription: Version 99 broken.\n---\n\n# Alpha\n\nBroken.\n`,
      "utf8",
    );

    // List via CLI --list --json
    const listCap = captureJsonLogs();
    await runRollbackCommand("alpha-skill", { list: true, json: true });
    listCap.restore();
    const listPayload = JSON.parse(listCap.logs.join("\n"));
    expect(listPayload.skill).toBe("alpha-skill");
    expect(listPayload.backups).toHaveLength(5);

    // Restore specific older snapshot (Version 3 = createdIds[2])
    const restoreOldCap = captureJsonLogs();
    await runRollbackCommand("alpha-skill", {
      to: createdIds[2],
      json: true,
    });
    restoreOldCap.restore();
    const restoreOldPayload = JSON.parse(restoreOldCap.logs.join("\n"));
    expect(restoreOldPayload.restored).toBe(true);
    expect(restoreOldPayload.backup.id).toBe(createdIds[2]);
    expect(restoreOldPayload.preRollbackBackupId).toBeTruthy();

    const restoredContent = await fs.readFile(
      path.join(skillDir, "SKILL.md"),
      "utf8",
    );
    expect(restoredContent).toContain("Version 3.");

    // Undo rollback by restoring the pre-rollback snapshot
    const undoCap = captureJsonLogs();
    await runRollbackCommand("alpha-skill", {
      to: restoreOldPayload.preRollbackBackupId,
      json: true,
    });
    undoCap.restore();
    const undoPayload = JSON.parse(undoCap.logs.join("\n"));
    expect(undoPayload.restored).toBe(true);
    const afterUndo = await fs.readFile(path.join(skillDir, "SKILL.md"), "utf8");
    expect(afterUndo).toContain("Version 99 broken.");

    // Reject unsafe snapshot IDs
    const errCap = captureJsonLogs();
    await runRollbackCommand("alpha-skill", { to: "../evil", json: true });
    errCap.restore();
    const errPayload = JSON.parse(errCap.logs.join("\n"));
    expect(errPayload.restored).toBe(false);
    expect(process.exitCode).toBe(1);
  });

  it("creates automatic pre-mutation snapshots before update, promote, extract --overwrite, and rename", async () => {
    const pubSkillsDir = getLibrarySkillsDir(libraryPath);

    // 1. Update snapshot
    const upstreamRoot = path.join(tmpHome, "upstream");
    await writeSkill(
      upstreamRoot,
      "synced-skill",
      "Upstream v2 description for testing updates.",
      "# Synced\n\nUpstream v2.\n",
    );
    await writeSkill(
      pubSkillsDir,
      "synced-skill",
      "Local v1 description for testing updates.",
      "# Synced\n\nLocal v1.\n",
    );
    const index = await loadLibraryIndex(libraryPath);
    index.skills["synced-skill"] = { source: upstreamRoot };
    await saveLibraryIndex(libraryPath, index);

    await runUpdateCommand(["synced-skill"], { json: true });
    const updateBackups = await listSkillBackups("synced-skill");
    expect(updateBackups.length).toBe(1);
    expect(updateBackups[0]!.reason).toBe("update");

    // Rollback brings back Local v1
    await runRollbackCommand("synced-skill", { json: true });
    const syncedMd = await fs.readFile(
      path.join(pubSkillsDir, "synced-skill", "SKILL.md"),
      "utf8",
    );
    expect(syncedMd).toContain("Local v1.");

    // 2. Promote snapshot
    await writeSkill(
      pubSkillsDir,
      "promo-skill",
      "Original library version for promote test.",
      "# Promo\n\nOriginal library.\n",
    );
    await runProjectAddCommand(["promo-skill"], {
      dir: projectDir,
      copy: true,
      quiet: true,
    });
    const projCopyMd = path.join(
      getProjectAgentsSkillsDir(projectDir),
      "promo-skill",
      "SKILL.md",
    );
    await fs.writeFile(
      projCopyMd,
      `---\nname: promo-skill\ndescription: Edited in project for promote test.\n---\n\n# Promo\n\nProject edit.\n`,
      "utf8",
    );
    await runPromoteCommand("promo-skill", { dir: projectDir, yes: true });
    const promoBackups = await listSkillBackups("promo-skill");
    expect(promoBackups.length).toBe(1);
    expect(promoBackups[0]!.reason).toBe("promote");

    // 3. Extract --overwrite snapshot
    await writeSkill(
      pubSkillsDir,
      "deploy-flow",
      "Old deploy flow before extract overwrite.",
      "# Deploy Flow\n\nOld deploy instructions.\n",
    );
    const claudeMd = path.join(projectDir, "CLAUDE.md");
    await fs.writeFile(
      claudeMd,
      `# Project\n\n## Deploy Flow\n\nRun pnpm build and deploy to staging.\n`,
      "utf8",
    );
    await runExtractCommand("CLAUDE.md", {
      dir: projectDir,
      section: "Deploy Flow",
      name: "deploy-flow",
      overwrite: true,
      json: true,
    });
    const extractBackups = await listSkillBackups("deploy-flow");
    expect(extractBackups.length).toBe(1);
    expect(extractBackups[0]!.reason).toBe("extract");

    // 4. Rename snapshot
    await writeSkill(
      pubSkillsDir,
      "old-helper",
      "Helper before rename snapshot test.",
      "# Old Helper\n\nOriginal content.\n",
    );
    await runRenameSkillCommand("old-helper", "new-helper", { json: true });
    const renameBackups = await listSkillBackups("old-helper");
    expect(renameBackups.length).toBe(1);
    expect(renameBackups[0]!.reason).toBe("rename");
    expect(renameBackups[0]!.renamedTo).toBe("new-helper");

    // Global --list shows all backed up skills
    const allBackedUp = await listAllBackedUpSkills();
    expect(allBackedUp.map((e) => e.skill)).toEqual([
      "deploy-flow",
      "old-helper",
      "promo-skill",
      "synced-skill",
    ]);
  });

  it("checks upstream commits via outdated (git ls-remote) and updates a specific --group @name", async () => {
    const pubSkillsDir = getLibrarySkillsDir(libraryPath);

    // Create two local upstream directories for update --group testing
    const upstreamA = path.join(tmpHome, "upstream-a");
    const upstreamB = path.join(tmpHome, "upstream-b");
    await writeSkill(
      upstreamA,
      "web-one",
      "Web One v2 upstream description.",
      "# Web One\n\nUpstream v2.\n",
    );
    await writeSkill(
      upstreamB,
      "other-one",
      "Other One v2 upstream description.",
      "# Other One\n\nUpstream v2.\n",
    );

    // Local library has v1 for both
    await writeSkill(
      pubSkillsDir,
      "web-one",
      "Web One v1 local description.",
      "# Web One\n\nLocal v1.\n",
    );
    await writeSkill(
      pubSkillsDir,
      "other-one",
      "Other One v1 local description.",
      "# Other One\n\nLocal v1.\n",
    );

    const index = await loadLibraryIndex(libraryPath);
    index.groups = { web: ["web-one"] };
    index.skills["web-one"] = { source: upstreamA };
    index.skills["other-one"] = { source: upstreamB };
    index.skills["remote-outdated"] = {
      source: "acme/skills",
      commit: "1111111111111111111111111111111111111111",
    };
    index.skills["remote-current"] = {
      source: "acme/skills",
      commit: "2222222222222222222222222222222222222222",
    };
    index.skills["remote-pinned"] = {
      source: "acme/skills",
      commit: "1111111111111111111111111111111111111111",
      pinned: true,
      ref: "v1.0.0",
    };
    await saveLibraryIndex(libraryPath, index);

    // 1. Test `outdated --json` with mocked lsRemoteRunner (verifies single query per repo, outdated/up-to-date/pinned classification)
    let lsRemoteCalls = 0;
    const outdatedCap = captureJsonLogs();
    await runOutdatedCommand({
      json: true,
      lsRemoteRunner: async () => {
        lsRemoteCalls++;
        return "2222222222222222222222222222222222222222";
      },
    });
    outdatedCap.restore();
    const outdatedPayload = JSON.parse(outdatedCap.logs.join("\n"));
    expect(lsRemoteCalls).toBe(1);
    expect(outdatedPayload.outdated).toEqual(["remote-outdated"]);
    expect(outdatedPayload.upToDate).toEqual(["remote-current"]);
    expect(outdatedPayload.pinned).toEqual(["remote-pinned"]);

    // 2. Test `update --group @web` updates ONLY web-one and leaves other-one untouched
    const updateCap = captureJsonLogs();
    await runUpdateCommand([], { group: "@web", json: true });
    updateCap.restore();
    const updatePayload = JSON.parse(updateCap.logs.join("\n"));
    expect(updatePayload.updated).toEqual(["web-one"]);

    const webMd = await fs.readFile(
      path.join(pubSkillsDir, "web-one", "SKILL.md"),
      "utf8",
    );
    const otherMd = await fs.readFile(
      path.join(pubSkillsDir, "other-one", "SKILL.md"),
      "utf8",
    );
    expect(webMd).toContain("Upstream v2.");
    expect(otherMd).toContain("Local v1.");

    // 3. Missing group sets exitCode = 1
    const badGroupCap = captureJsonLogs();
    await runUpdateCommand([], { group: "@nonexistent", json: true });
    badGroupCap.restore();
    expect(process.exitCode).toBe(1);
  });

  it("splits ## sections from heavy SKILL.md into references/<slug>.md with relative links, snapshot, and validation", async () => {
    const pubSkillsDir = getLibrarySkillsDir(libraryPath);
    const heavyBody = [
      "# Heavy Skill",
      "",
      "Intro paragraph.",
      "",
      "## API Reference",
      "",
      "### Endpoints",
      "",
      ...Array.from({ length: 20 }, (_, i) => `- Endpoint ${i + 1}: GET /v1/item-${i + 1}`),
      "",
      "## Troubleshooting",
      "",
      "Check logs and retry with --verbose.",
      "",
    ].join("\n");

    const skillDir = await writeSkill(
      pubSkillsDir,
      "heavy-skill",
      "Provides API workflows and troubleshooting steps. Use when working with the API.",
      heavyBody,
    );

    // 1. Dry run previews without modifying disk
    const dryCap = captureJsonLogs();
    await runSplitCommand("heavy-skill", {
      section: ["API Reference"],
      dryRun: true,
      json: true,
    });
    dryCap.restore();
    const dryPayload = JSON.parse(dryCap.logs.join("\n"));
    expect(dryPayload.dryRun).toBe(true);
    expect(dryPayload.split).toBe(false);
    expect(dryPayload.sections[0].relPath).toBe("references/api-reference.md");
    await expect(
      fs.access(path.join(skillDir, "references", "api-reference.md")),
    ).rejects.toThrow();

    // 2. Real split moves section, inserts link, validates cleanly, and creates pre-split snapshot
    const splitCap = captureJsonLogs();
    await runSplitCommand("heavy-skill", {
      section: ["API Reference"],
      json: true,
    });
    splitCap.restore();
    const splitPayload = JSON.parse(splitCap.logs.join("\n"));
    expect(splitPayload.split).toBe(true);
    expect(splitPayload.backupId).toBeTruthy();
    expect(splitPayload.afterBodyLines).toBeLessThan(splitPayload.beforeBodyLines);
    expect(splitPayload.validationIssues).toEqual([]);

    const refContent = await fs.readFile(
      path.join(skillDir, "references", "api-reference.md"),
      "utf8",
    );
    expect(refContent).toContain("# API Reference");
    expect(refContent).toContain("Endpoint 20");

    const updatedMd = await fs.readFile(path.join(skillDir, "SKILL.md"), "utf8");
    expect(updatedMd).toContain("See [references/api-reference.md](references/api-reference.md).");
    expect(updatedMd).toContain("## Troubleshooting");
    expect(updatedMd).not.toContain("Endpoint 20");

    // 3. Rollback restores original unsplit SKILL.md
    const backups = await listSkillBackups("heavy-skill");
    expect(backups[0]!.reason).toBe("split");
    await runRollbackCommand("heavy-skill", { json: true });
    const rolledBackMd = await fs.readFile(path.join(skillDir, "SKILL.md"), "utf8");
    expect(rolledBackMd).toContain("Endpoint 20");
  });

  it("supports group-level match rules in index.yaml across load/save, detect, init --yes, and suggest", async () => {
    const pubSkillsDir = getLibrarySkillsDir(libraryPath);
    await writeSkill(
      pubSkillsDir,
      "nuxt-core",
      "Provides Nuxt 3 core conventions and routing patterns. Use in Nuxt projects.",
    );
    await writeSkill(
      pubSkillsDir,
      "vue-patterns",
      "Provides Vue Composition API conventions. Use in Vue or Nuxt projects.",
    );
    await writeSkill(
      pubSkillsDir,
      "plain-helper",
      "General helper skill for testing plain array groups.",
    );

    // Save index with both object-form (matched) group and plain array group
    const index = await loadLibraryIndex(libraryPath);
    index.groups = {
      "nuxt-stack": ["nuxt-core", "vue-patterns"],
      plain: ["plain-helper"],
    };
    index.groupMatch = {
      "nuxt-stack": {
        deps: ["nuxt"],
        files: ["nuxt.config.*"],
      },
    };
    await saveLibraryIndex(libraryPath, index);

    // Verify YAML format and clean round-trip load
    const rawYaml = await fs.readFile(getLibraryIndexPath(libraryPath), "utf8");
    expect(rawYaml).toContain("nuxt-stack:");
    expect(rawYaml).toContain("skills:");
    expect(rawYaml).toContain("match:");

    const reloaded = await loadLibraryIndex(libraryPath);
    expect(reloaded.groups?.["nuxt-stack"]).toEqual(["nuxt-core", "vue-patterns"]);
    expect(reloaded.groups?.plain).toEqual(["plain-helper"]);
    expect(reloaded.groupMatch?.["nuxt-stack"]).toEqual({
      deps: ["nuxt"],
      files: ["nuxt.config.*"],
    });

    // Create a Nuxt project with package.json + nuxt.config.ts
    await fs.writeFile(
      path.join(projectDir, "package.json"),
      JSON.stringify({ name: "my-nuxt-app", dependencies: { nuxt: "^3.12.0" } }),
      "utf8",
    );
    await fs.writeFile(path.join(projectDir, "nuxt.config.ts"), "export default {};\n", "utf8");

    const available = new Set(["nuxt-core", "vue-patterns", "plain-helper"]);
    const groupMatches = await detectProjectGroups(projectDir, reloaded, available);
    expect(groupMatches).toHaveLength(1);
    expect(groupMatches[0]!.group).toBe("nuxt-stack");
    expect(groupMatches[0]!.skills).toEqual(["nuxt-core", "vue-patterns"]);
    expect(groupMatches[0]!.reasons).toEqual(['dep "nuxt"', 'file "nuxt.config.ts"']);

    const skillMatches = await detectProjectSkills(projectDir, reloaded, available);
    expect(skillMatches.map((m) => m.skill)).toEqual(["nuxt-core", "vue-patterns"]);

    // `suggest --json` recommends @nuxt-stack bundle directly
    const suggestCap = captureJsonLogs();
    await runSuggestCommand({ dir: projectDir, json: true });
    suggestCap.restore();
    const suggestPayload = JSON.parse(suggestCap.logs.join("\n"));
    expect(suggestPayload.groupsToEnable).toEqual([
      {
        group: "nuxt-stack",
        skills: ["nuxt-core", "vue-patterns"],
        reasons: ['dep "nuxt"', 'file "nuxt.config.ts"'],
      },
    ]);

    // `init --yes --link` installs both skills from the matched @nuxt-stack bundle
    await runInitCommand({ dir: projectDir, yes: true, link: true });
    const merged = await loadMergedProjectManifest(projectDir);
    expect(Object.keys(merged.merged?.skills ?? {}).sort()).toEqual([
      "nuxt-core",
      "vue-patterns",
    ]);
  });

  it("warns about similar existing library skills during find and install", async () => {
    const pubSkillsDir = getLibrarySkillsDir(libraryPath);
    await writeSkill(
      pubSkillsDir,
      "postgres-migrations",
      "Guides PostgreSQL schema migrations, rollback safety, index locking, and zero-downtime database deployments.",
    );

    // 1. `find --json` flags exact name and keyword-overlapping remote skills
    const fakeFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          skills: [
            {
              id: "acme/db/postgres-migrations",
              name: "postgres-migrations",
              source: "acme/db",
              installs: 500,
            },
            {
              id: "acme/db/postgres-schema-migrations",
              name: "postgres-schema-migrations",
              source: "acme/db",
              installs: 200,
            },
            {
              id: "acme/ui/tailwind-animations",
              name: "tailwind-animations",
              source: "acme/ui",
              installs: 100,
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    const findCap = captureJsonLogs();
    await runFindCommand("postgres", { json: true, fetchImpl: fakeFetch });
    findCap.restore();
    const findPayload = JSON.parse(findCap.logs.join("\n"));
    const exactRes = findPayload.results.find(
      (r: { name: string }) => r.name === "postgres-migrations",
    );
    const similarRes = findPayload.results.find(
      (r: { name: string }) => r.name === "postgres-schema-migrations",
    );
    const unrelatedRes = findPayload.results.find(
      (r: { name: string }) => r.name === "tailwind-animations",
    );
    expect(exactRes.similarInLibrary?.[0]).toMatchObject({
      skill: "postgres-migrations",
      reason: "same-name",
    });
    expect(similarRes.similarInLibrary?.[0]).toMatchObject({
      skill: "postgres-migrations",
      reason: "keyword-overlap",
    });
    expect(unrelatedRes.similarInLibrary).toBeUndefined();

    // 2. `install --json` surfaces similarWarnings when installing a skill with heavy description overlap
    const incomingSource = path.join(tmpHome, "incoming-db-skills");
    await writeSkill(
      incomingSource,
      "pg-zero-downtime",
      "Guides PostgreSQL schema migrations, index locking, rollback safety, and zero-downtime database deployments.",
    );

    const installCap = captureJsonLogs();
    await runInstallCommand(incomingSource, { all: true, yes: true, json: true });
    installCap.restore();
    const installPayload = JSON.parse(installCap.logs.join("\n"));
    expect(installPayload.installed).toEqual(["pg-zero-downtime"]);
    expect(installPayload.similarWarnings).toHaveLength(1);
    expect(installPayload.similarWarnings[0]).toMatchObject({
      candidate: "pg-zero-downtime",
      existingSkill: "postgres-migrations",
      reason: "keyword-overlap",
    });
  });

  it("clears stale commit on rollback, warns on shadowed public copy, and preserves commit/source on extract backup", async () => {
    const pubSkillsDir = getLibrarySkillsDir(libraryPath);
    const skillDir = await writeSkill(
      pubSkillsDir,
      "commit-skill",
      "Local v1 without commit.",
      "# Commit Skill\n\nLocal v1.\n",
    );

    // Snapshot v1 with NO commit
    const v1Snap = await createSkillBackup(skillDir, {
      skill: "commit-skill",
      reason: "update",
    });
    expect(v1Snap?.commit).toBeUndefined();

    // Simulate update recording a newer commit
    await fs.writeFile(
      path.join(skillDir, "SKILL.md"),
      "---\nname: commit-skill\ndescription: Upstream v2.\n---\n\n# Commit Skill\n\nUpstream v2.\n",
      "utf8",
    );
    const index = await loadLibraryIndex(libraryPath);
    index.skills["commit-skill"] = {
      source: "acme/skills",
      commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    };
    await saveLibraryIndex(libraryPath, index);

    // Roll back to v1 -> stale commit must be cleared so outdated won't falsely report up-to-date
    const rbCap = captureJsonLogs();
    await runRollbackCommand("commit-skill", { to: v1Snap!.id, json: true });
    rbCap.restore();
    const rbPayload = JSON.parse(rbCap.logs.join("\n"));
    expect(rbPayload.restored).toBe(true);
    const afterIndex = await loadLibraryIndex(libraryPath);
    expect(afterIndex.skills["commit-skill"]?.commit).toBeUndefined();

    // Private snapshot restored when only public copy currently exists: keeps private guardrail + reports shadowedPublicDir + takes pre-rollback backup
    const config = createDefaultConfig();
    config.libraryPath = libraryPath;
    const privDir = getPrivateLibraryPath(config);
    const privSkillDir = await writeSkill(
      privDir,
      "secret-skill",
      "Private licensed skill v1.",
      "# Secret\n\nPrivate v1.\n",
    );
    const privSnap = await createSkillBackup(privSkillDir, {
      skill: "secret-skill",
      reason: "update",
      isPrivate: true,
    });
    // Move to public copy (simulating private rm) and mutate public copy
    await fs.rm(privSkillDir, { recursive: true, force: true });
    await writeSkill(
      pubSkillsDir,
      "secret-skill",
      "Public mutated copy v2.",
      "# Secret\n\nPublic v2.\n",
    );

    const privRbCap = captureJsonLogs();
    await runRollbackCommand("secret-skill", { to: privSnap!.id, json: true });
    privRbCap.restore();
    const privRbPayload = JSON.parse(privRbCap.logs.join("\n"));
    expect(privRbPayload.restored).toBe(true);
    expect(privRbPayload.isPrivate).toBe(true);
    expect(privRbPayload.shadowedPublicDir).toBe(path.join(pubSkillsDir, "secret-skill"));
    expect(privRbPayload.preRollbackBackupId).toBeTruthy();
  });

  it("rewrites relative markdown links, preserves CRLF, and rejects ambiguous --section in split", async () => {
    const pubSkillsDir = getLibrarySkillsDir(libraryPath);
    const skillDir = path.join(pubSkillsDir, "links-skill");
    await fs.mkdir(path.join(skillDir, "references"), { recursive: true });
    await fs.mkdir(path.join(skillDir, "scripts"), { recursive: true });
    await fs.mkdir(path.join(skillDir, "assets"), { recursive: true });
    await fs.writeFile(path.join(skillDir, "references", "other.md"), "# Other\n", "utf8");
    await fs.writeFile(path.join(skillDir, "scripts", "check.sh"), "#!/bin/sh\necho ok\n", { mode: 0o755 });
    await fs.writeFile(path.join(skillDir, "assets", "diagram.png"), "PNG", "utf8");

    const crlfSkillMd = [
      "---",
      "name: links-skill",
      "description: Tests split link rewriting and CRLF handling.",
      "---",
      "",
      "# Links Skill",
      "",
      "## Setup Local",
      "",
      "Read [other doc](references/other.md#top), run [check](scripts/check.sh), and view ![arch](assets/diagram.png \"Arch\").",
      "External [site](https://example.com/docs) and [anchor](#local) stay unchanged.",
      "Inline code `[keep](scripts/check.sh)` stays unchanged.",
      "",
      "```md",
      "Fenced [keep](references/other.md) stays unchanged.",
      "```",
      "",
      "## Setup CI",
      "",
      "CI steps.",
      "",
    ].join("\r\n");
    await fs.writeFile(path.join(skillDir, "SKILL.md"), crlfSkillMd, "utf8");

    // 1. Ambiguous substring `--section Setup` must fail with exitCode 1
    const ambCap = captureJsonLogs();
    await runSplitCommand("links-skill", { section: ["Setup"], json: true });
    ambCap.restore();
    const ambPayload = JSON.parse(ambCap.logs.join("\n"));
    expect(ambPayload.split).toBe(false);
    expect(ambPayload.error).toContain("ambiguous");
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;

    // 2. Exact `--section "Setup Local"` splits, preserves CRLF, and rewrites relative links
    const splitCap = captureJsonLogs();
    await runSplitCommand("links-skill", { section: ["Setup Local"], json: true });
    splitCap.restore();
    const splitPayload = JSON.parse(splitCap.logs.join("\n"));
    expect(splitPayload.split).toBe(true);
    expect(splitPayload.validationIssues).toEqual([]);

    const refContent = await fs.readFile(
      path.join(skillDir, "references", "setup-local.md"),
      "utf8",
    );
    expect(refContent).toContain("\r\n");
    expect(refContent).toContain("[other doc](other.md#top)");
    expect(refContent).toContain("[check](../scripts/check.sh)");
    expect(refContent).toContain('![arch](../assets/diagram.png "Arch")');
    expect(refContent).toContain("[site](https://example.com/docs)");
    expect(refContent).toContain("[anchor](#local)");
    expect(refContent).toContain("`[keep](scripts/check.sh)`");
    expect(refContent).toContain("Fenced [keep](references/other.md) stays unchanged.");

    const updatedMd = await fs.readFile(path.join(skillDir, "SKILL.md"), "utf8");
    expect(updatedMd).toContain("\r\n");
    expect(updatedMd).toContain("See [references/setup-local.md](references/setup-local.md).");
  });

  it("resolves peeled annotated tags in defaultLsRemote, sets exitCode on outdated errors, cleans groupMatch, and renders @groups in suggest --prompt", async () => {
    // 1. Real git repo with branch + annotated tag to verify peeled commit SHA resolution
    const gitRepo = path.join(tmpHome, "real-git-upstream");
    await fs.mkdir(gitRepo, { recursive: true });
    await execFileAsync("git", ["init", "-b", "main"], { cwd: gitRepo });
    await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: gitRepo });
    await execFileAsync("git", ["config", "user.name", "Test User"], { cwd: gitRepo });
    await fs.writeFile(path.join(gitRepo, "README.md"), "hello\n", "utf8");
    await execFileAsync("git", ["add", "."], { cwd: gitRepo });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: gitRepo });
    const { stdout: headOut } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: gitRepo });
    const commitSha = headOut.trim();
    await execFileAsync("git", ["tag", "-a", "v1.0.0", "-m", "Annotated v1.0.0"], { cwd: gitRepo });
    await execFileAsync("git", ["tag", "v1.0.0-light"], { cwd: gitRepo });

    expect(await defaultLsRemote(gitRepo)).toBe(commitSha);
    expect(await defaultLsRemote(gitRepo, "main")).toBe(commitSha);
    expect(await defaultLsRemote(gitRepo, "v1.0.0")).toBe(commitSha);
    expect(await defaultLsRemote(gitRepo, "v1.0.0-light")).toBe(commitSha);

    // 2. `outdated` sets exitCode = 1 when remote queries fail
    const index = await loadLibraryIndex(libraryPath);
    index.skills["broken-remote"] = {
      source: "acme/unreachable",
      commit: commitSha,
    };
    await saveLibraryIndex(libraryPath, index);

    const errOutCap = captureJsonLogs();
    await runOutdatedCommand({
      json: true,
      lsRemoteRunner: async () => {
        throw new Error("network unreachable");
      },
    });
    errOutCap.restore();
    const errOutPayload = JSON.parse(errOutCap.logs.join("\n"));
    expect(errOutPayload.errors).toEqual(["broken-remote"]);
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;

    // 3. `suggest --prompt` includes matching @group bundles and `group rm` cleans groupMatch
    const pubSkillsDir = getLibrarySkillsDir(libraryPath);
    await writeSkill(pubSkillsDir, "nuxt-core", "Nuxt 3 core conventions.");
    const idx2 = await loadLibraryIndex(libraryPath);
    idx2.groups = { "nuxt-stack": ["nuxt-core"] };
    idx2.groupMatch = { "nuxt-stack": { deps: ["nuxt"] } };
    await saveLibraryIndex(libraryPath, idx2);

    await fs.writeFile(
      path.join(projectDir, "package.json"),
      JSON.stringify({ name: "demo", dependencies: { nuxt: "^3.12.0" } }),
      "utf8",
    );

    const promptCap = captureJsonLogs();
    await runSuggestCommand({ dir: projectDir, prompt: true });
    promptCap.restore();
    const promptText = promptCap.logs.join("\n");
    expect(promptText).toContain("## Matching @group Bundles Already in Your Library");
    expect(promptText).toContain("@nuxt-stack");

    await runGroupRmCommand("@nuxt-stack", []);
    const afterRm = await loadLibraryIndex(libraryPath);
    expect(afterRm.groups?.["nuxt-stack"]).toBeUndefined();
    expect(afterRm.groupMatch?.["nuxt-stack"]).toBeUndefined();
  });
});
