#!/usr/bin/env node
/**
 * Lightweight local performance benchmark (Section 5.3 budget):
 *   - 200 skills `audit`:       target < 3000 ms
 *   - 200 skills `lock verify`: target < 1000 ms
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { auditSkillDir } from "../dist/audit.js";
import { generateLockfile, verifyLockfile, writeLockfileAtomic } from "../dist/lockfile.js";

const SKILL_COUNT = 200;
const AUDIT_BUDGET_MS = 3000;
const LOCK_VERIFY_BUDGET_MS = 1000;

async function main() {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "skillctl-bench-"));
  try {
    const skillsBase = path.join(tmpRoot, ".agents", "skills");
    await fs.mkdir(skillsBase, { recursive: true });

    for (let i = 0; i < SKILL_COUNT; i++) {
      const name = `bench-skill-${String(i).padStart(3, "0")}`;
      const dir = path.join(skillsBase, name);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(
        path.join(dir, "SKILL.md"),
        [
          "---",
          `name: ${name}`,
          `description: Benchmark skill ${i} used to verify audit and lockfile verification budgets.`,
          "---",
          "",
          `# Benchmark Skill ${i}`,
          "Follow deterministic local-first coding guidelines.",
        ].join("\n"),
        "utf8",
      );
    }

    // 1. Audit 200 skills
    const tAudit0 = performance.now();
    for (let i = 0; i < SKILL_COUNT; i++) {
      const name = `bench-skill-${String(i).padStart(3, "0")}`;
      await auditSkillDir(path.join(skillsBase, name), name);
    }
    const auditMs = Math.round(performance.now() - tAudit0);

    // 2. Generate + Verify lockfile for 200 skills
    const lock = await generateLockfile(tmpRoot);
    await writeLockfileAtomic(path.join(tmpRoot, "skillctl.lock"), lock);

    const tLock0 = performance.now();
    const res = await verifyLockfile(tmpRoot);
    const lockMs = Math.round(performance.now() - tLock0);

    if (!res.ok || res.skillCount !== SKILL_COUNT) {
      throw new Error(
        `Lockfile verify failed on benchmark fixture (ok=${res.ok}, count=${res.skillCount})`,
      );
    }

    console.log(
      `Benchmark (${SKILL_COUNT} skills): audit=${auditMs}ms (budget <${AUDIT_BUDGET_MS}ms), lock verify=${lockMs}ms (budget <${LOCK_VERIFY_BUDGET_MS}ms)`,
    );

    if (auditMs > AUDIT_BUDGET_MS || lockMs > LOCK_VERIFY_BUDGET_MS) {
      console.error("Performance budget exceeded!");
      process.exitCode = 1;
    }
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
}

void main();
