import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildMcpClientConfig, isValidMcpClient, MCP_CLIENTS } from "../src/commands/mcp.js";
import { generateCompletionScript } from "../src/commands/completion.js";
import { saveConfig, saveProjectLocalManifest, saveProjectManifest } from "../src/config.js";
import { saveLibraryIndex } from "../src/library.js";
import {
  handleMcpMessage,
  MAX_MCP_PROMPT_TASK_CHARS,
  MCP_RESOURCE_TEMPLATES,
  MCP_TOOLS,
  READ_ONLY_TOOL_ANNOTATIONS,
} from "../src/mcp/server.js";

async function createSkill(
  libraryRoot: string,
  name: string,
  description: string,
  body = "# Instructions\n\nFollow best practices.\n",
): Promise<string> {
  const dir = path.join(libraryRoot, "skills", name);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n${body}`,
    "utf8",
  );
  return dir;
}

describe("Phase 15 (v1.2.0): MCP 2.0 — Annotations, Prompts, Resource Templates, Diagnostics & Presets", () => {
  let tmpRoot: string;
  let fakeHome: string;
  let libraryPath: string;
  let privateLibraryPath: string;
  let projectDir: string;
  let outsideDir: string;
  let origHome: string | undefined;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "skillctl-p15-"));
    fakeHome = path.join(tmpRoot, "home");
    libraryPath = path.join(fakeHome, "dotfiles", "agent-skills");
    privateLibraryPath = path.join(fakeHome, "dotfiles", "private-skills");
    projectDir = path.join(tmpRoot, "projects", "app");
    outsideDir = path.join(tmpRoot, "outside");

    await fs.mkdir(path.join(libraryPath, "skills"), { recursive: true });
    await fs.mkdir(privateLibraryPath, { recursive: true });
    await fs.mkdir(projectDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });

    origHome = process.env.SKILLCTL_HOME;
    process.env.SKILLCTL_HOME = fakeHome;
    process.exitCode = undefined;

    await saveConfig({
      libraryPath,
      agents: { claude: false, antigravity: false },
      raycast: { pinned: [] },
      trackedProjects: [projectDir],
    });
    await saveLibraryIndex(libraryPath, {
      global: [],
      groups: {},
      skills: {},
    });
  });

  afterEach(async () => {
    if (origHome === undefined) {
      delete process.env.SKILLCTL_HOME;
    } else {
      process.env.SKILLCTL_HOME = origHome;
    }
    process.exitCode = undefined;
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it("advertises prompts capability and readOnlyHint annotations on all MCP tools", async () => {
    const initResp = await handleMcpMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26" },
    });
    expect(initResp?.error).toBeUndefined();
    const caps = (initResp?.result as { capabilities?: Record<string, unknown> } | undefined)
      ?.capabilities;
    expect(caps).toEqual({
      tools: {},
      resources: {},
      prompts: {},
    });

    const toolsResp = await handleMcpMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
    });
    const tools = (toolsResp?.result as { tools: typeof MCP_TOOLS } | undefined)?.tools ?? [];
    expect(tools.length).toBe(9);
    for (const tool of tools) {
      expect(tool.annotations).toEqual(READ_ONLY_TOOL_ANNOTATIONS);
      expect(tool.annotations.readOnlyHint).toBe(true);
      expect(tool.annotations.destructiveHint).toBe(false);
      expect(tool.annotations.idempotentHint).toBe(true);
      expect(tool.annotations.openWorldHint).toBe(false);
    }
  });

  it("serves resource templates via resources/templates/list", async () => {
    const resp = await handleMcpMessage({
      jsonrpc: "2.0",
      id: 10,
      method: "resources/templates/list",
    });
    expect(resp?.error).toBeUndefined();
    const templates = (
      resp?.result as { resourceTemplates: typeof MCP_RESOURCE_TEMPLATES } | undefined
    )?.resourceTemplates;
    expect(templates).toEqual(MCP_RESOURCE_TEMPLATES);
    expect(templates?.map((t) => t.uriTemplate)).toEqual([
      "skill://{name}/SKILL.md",
      "skill://{name}/references/{path}",
    ]);
  });

  it("lists and renders skills via prompts/list and prompts/get with strict --no-private isolation", async () => {
    const pubDir = await createSkill(
      libraryPath,
      "vitest-helper",
      "Guides writing fast unit tests with Vitest.",
      "# Vitest Guide\n\nUse describe/it blocks.\n",
    );
    await fs.mkdir(path.join(pubDir, "references"), { recursive: true });
    await fs.writeFile(
      path.join(pubDir, "references", "mocking.md"),
      "# Mocking\n\nUse vi.spyOn.\n",
      "utf8",
    );

    // Private skill in private-skills/
    const privDir = path.join(privateLibraryPath, "paid-ui");
    await fs.mkdir(privDir, { recursive: true });
    await fs.writeFile(
      path.join(privDir, "SKILL.md"),
      '---\nname: paid-ui\ndescription: "Secret paid UI kit"\n---\n\n# Paid UI\n',
      "utf8",
    );

    // Default mode: both visible
    const listAll = await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "prompts/list" });
    const promptsAll =
      (listAll?.result as { prompts: Array<{ name: string }> } | undefined)?.prompts ?? [];
    expect(promptsAll.map((p) => p.name)).toEqual(["paid-ui", "vitest-helper"]);

    // --no-private mode: private skill completely hidden from list AND get
    const listNoPriv = await handleMcpMessage(
      { jsonrpc: "2.0", id: 2, method: "prompts/list" },
      { noPrivate: true },
    );
    const promptsNoPriv =
      (listNoPriv?.result as { prompts: Array<{ name: string }> } | undefined)?.prompts ?? [];
    expect(promptsNoPriv.map((p) => p.name)).toEqual(["vitest-helper"]);

    const getPrivBlocked = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "prompts/get",
        params: { name: "paid-ui" },
      },
      { noPrivate: true },
    );
    expect(getPrivBlocked?.error?.code).toBe(-32602);

    // prompts/get with task argument includes SKILL.md, availableReferences, and task section
    const getPub = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "prompts/get",
        params: {
          name: "vitest-helper",
          arguments: { task: "Add tests for auth middleware" },
        },
      },
      { noPrivate: true },
    );
    expect(getPub?.error).toBeUndefined();
    const res = getPub?.result as {
      description: string;
      messages: Array<{ role: string; content: { type: string; text: string } }>;
    };
    expect(res.messages).toHaveLength(1);
    expect(res.messages[0]!.role).toBe("user");
    expect(res.messages[0]!.content.text).toContain("# Skill: vitest-helper");
    expect(res.messages[0]!.content.text).toContain("Use describe/it blocks.");
    expect(res.messages[0]!.content.text).toContain("references/mocking.md");
    expect(res.messages[0]!.content.text).toContain("## Task");
    expect(res.messages[0]!.content.text).toContain("Add tests for auth middleware");

    // Validation: rejects path traversal, unknown args, non-string task, oversized task
    const traversal = await handleMcpMessage({
      jsonrpc: "2.0",
      id: 5,
      method: "prompts/get",
      params: { name: "../etc/passwd" },
    });
    expect(traversal?.error?.code).toBe(-32602);

    const unknownArg = await handleMcpMessage({
      jsonrpc: "2.0",
      id: 6,
      method: "prompts/get",
      params: { name: "vitest-helper", arguments: { extra: "nope" } },
    });
    expect(unknownArg?.error?.code).toBe(-32602);

    const nonStringTask = await handleMcpMessage({
      jsonrpc: "2.0",
      id: 7,
      method: "prompts/get",
      params: { name: "vitest-helper", arguments: { task: 123 } },
    });
    expect(nonStringTask?.error?.code).toBe(-32602);

    const hugeTask = await handleMcpMessage({
      jsonrpc: "2.0",
      id: 8,
      method: "prompts/get",
      params: {
        name: "vitest-helper",
        arguments: { task: "x".repeat(MAX_MCP_PROMPT_TASK_CHARS + 1) },
      },
    });
    expect(hugeTask?.error?.code).toBe(-32602);
  });

  it("computes token budgets via get_budget with --dir pinning and --no-private isolation", async () => {
    const heavyBody = Array.from({ length: 520 }, (_, i) => `Line ${i + 1}: guidance.`).join("\n");
    await createSkill(
      libraryPath,
      "heavy-skill",
      "Comprehensive backend architecture guide for Node and Postgres services.",
      heavyBody,
    );
    const privDir = path.join(privateLibraryPath, "secret-skill");
    await fs.mkdir(privDir, { recursive: true });
    await fs.writeFile(
      path.join(privDir, "SKILL.md"),
      '---\nname: secret-skill\ndescription: "Private licensed skill description"\n---\n\n# Secret\n',
      "utf8",
    );

    await saveLibraryIndex(libraryPath, {
      global: ["heavy-skill", "secret-skill"],
      groups: {},
      skills: {
        "heavy-skill": { match: { deps: ["pg"] } },
      },
    });
    await saveProjectLocalManifest(projectDir, {
      skills: { "secret-skill": { mode: "link", private: true } },
    });

    // With --no-private, secret-skill is completely excluded from budget summary & skills
    const resp = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 20,
        method: "tools/call",
        params: {
          name: "get_budget",
          arguments: { scope: "combined" },
        },
      },
      { defaultProjectDir: projectDir, noPrivate: true },
    );
    expect(resp?.error).toBeUndefined();
    const payload = JSON.parse(
      (resp?.result as { content: Array<{ text: string }> } | undefined)?.content[0]?.text ?? "{}",
    );
    expect(payload.summary.skillCount).toBe(1);
    expect(payload.skills.map((s: { name: string }) => s.name)).toEqual(["heavy-skill"]);
    expect(payload.recommendations.splitCandidates.map((s: { name: string }) => s.name)).toEqual([
      "heavy-skill",
    ]);
    expect(payload.recommendations.demoteFromGlobal.map((s: { name: string }) => s.name)).toEqual([
      "heavy-skill",
    ]);

    // Pinned --dir blocks escaping to outsideDir
    const escapeResp = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 21,
        method: "tools/call",
        params: {
          name: "get_budget",
          arguments: { scope: "project", dir: outsideDir },
        },
      },
      { defaultProjectDir: projectDir },
    );
    expect((escapeResp?.result as { isError?: boolean } | undefined)?.isError).toBe(true);
  });

  it("runs read-only doctor_check on single skills and projects, including offline eval heuristics", async () => {
    const skillDir = await createSkill(
      libraryPath,
      "deploy-helper",
      "Use when deploying Docker containers to production Kubernetes clusters.",
      "# Deploy\n\nSee [missing](references/missing.md).\n",
    );
    await fs.writeFile(
      path.join(skillDir, "evals.yaml"),
      [
        "version: 1",
        "should_trigger:",
        '  - "Help me deploy Docker containers to Kubernetes"',
        '  - "Make a pancake recipe"',
        "should_not_trigger:",
        '  - "Format CSS styles"',
        "cases: []",
        "",
      ].join("\n"),
      "utf8",
    );

    // Private skill with an issue to verify --no-private hides it
    const privDir = path.join(privateLibraryPath, "priv-broken");
    await fs.mkdir(privDir, { recursive: true });
    await fs.writeFile(
      path.join(privDir, "SKILL.md"),
      "---\nname: wrong-name\ndescription: short\n---\n",
      "utf8",
    );

    await saveLibraryIndex(libraryPath, {
      global: ["deploy-helper", "priv-broken"],
      groups: {},
      skills: {},
    });
    await saveProjectManifest(projectDir, {
      skills: { "deploy-helper": { mode: "copy" } },
    });

    // Single-skill mode
    const skillResp = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 30,
        method: "tools/call",
        params: {
          name: "doctor_check",
          arguments: { name: "deploy-helper", includeEvals: true },
        },
      },
      { defaultProjectDir: projectDir, noPrivate: true },
    );
    const skillResult = JSON.parse(
      (skillResp?.result as { content: Array<{ text: string }> } | undefined)?.content[0]?.text ??
        "{}",
    );
    expect(skillResult.mode).toBe("skill");
    expect(skillResult.skill).toBe("deploy-helper");
    expect(
      skillResult.issues.some((i: { code: string }) => i.code === "broken-reference-link"),
    ).toBe(true);
    expect(skillResult.evals).toEqual({
      skill: "deploy-helper",
      hasEvals: true,
      errors: [],
      triggerPassed: 2,
      triggerTotal: 3,
      failedTriggers: [{ prompt: "Make a pancake recipe", expected: "trigger" }],
    });

    // Single-skill mode blocks private skill under --no-private
    const privSkillResp = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 31,
        method: "tools/call",
        params: {
          name: "doctor_check",
          arguments: { name: "priv-broken" },
        },
      },
      { defaultProjectDir: projectDir, noPrivate: true },
    );
    expect((privSkillResp?.result as { isError?: boolean } | undefined)?.isError).toBe(true);

    // Project mode under --no-private filters out priv-broken & private-skills mentions
    const projResp = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 32,
        method: "tools/call",
        params: {
          name: "doctor_check",
          arguments: { includeEvals: true },
        },
      },
      { defaultProjectDir: projectDir, noPrivate: true },
    );
    const projResult = JSON.parse(
      (projResp?.result as { content: Array<{ text: string }> } | undefined)?.content[0]?.text ??
        "{}",
    );
    expect(projResult.mode).toBe("project");
    expect(
      projResult.issues.some(
        (i: { skill?: string; message: string }) =>
          i.skill === "priv-broken" || i.message.includes("priv-broken"),
      ),
    ).toBe(false);
    expect(projResult.evals).toHaveLength(1);
    expect(projResult.evals[0].skill).toBe("deploy-helper");
  });

  it("honors additive .skillctl-audit.yaml policies in audit_skill and fails closed on invalid policies", async () => {
    await createSkill(
      libraryPath,
      "policy-target",
      "Fetches release notes from an external endpoint.",
      "# Notes\n\nDownload from https://blocked.corp.example/notes.txt\n",
    );

    await fs.writeFile(
      path.join(projectDir, ".skillctl-audit.yaml"),
      ["version: 1", "blockedDomains:", '  - "blocked.corp.example"', ""].join("\n"),
      "utf8",
    );

    const auditResp = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 40,
        method: "tools/call",
        params: {
          name: "audit_skill",
          arguments: { name: "policy-target" },
        },
      },
      { defaultProjectDir: projectDir },
    );
    expect(auditResp?.error).toBeUndefined();
    const auditResult = JSON.parse(
      (auditResp?.result as { content: Array<{ text: string }> } | undefined)?.content[0]?.text ??
        "{}",
    );
    expect(auditResult.policyApplied).toBe(".skillctl-audit.yaml");
    expect(auditResult.criticalCount).toBeGreaterThanOrEqual(1);
    expect(
      auditResult.findings.some((f: { code: string }) => f.code === "policy:blocked-domain"),
    ).toBe(true);

    // Malformed / weakening policy fails closed
    await fs.writeFile(
      path.join(projectDir, ".skillctl-audit.yaml"),
      "version: 1\ndisableRules:\n  - pipe-to-shell\n",
      "utf8",
    );
    const badPolicyResp = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 41,
        method: "tools/call",
        params: {
          name: "audit_skill",
          arguments: { name: "policy-target" },
        },
      },
      { defaultProjectDir: projectDir },
    );
    expect((badPolicyResp?.result as { isError?: boolean } | undefined)?.isError).toBe(true);
  });

  it("generates valid MCP configs for vscode, opencode, and cline and includes them in completions", () => {
    expect(MCP_CLIENTS).toEqual([
      "claude",
      "cursor",
      "codex",
      "windsurf",
      "gemini",
      "vscode",
      "opencode",
      "cline",
    ]);
    expect(isValidMcpClient("vscode")).toBe(true);
    expect(isValidMcpClient("opencode")).toBe(true);
    expect(isValidMcpClient("cline")).toBe(true);

    const vscode = buildMcpClientConfig({ client: "vscode", offline: true, noPrivate: true });
    expect(vscode.format).toBe("json");
    expect(vscode.targetHint).toBe(".vscode/mcp.json");
    const vscodeParsed = JSON.parse(vscode.content);
    expect(vscodeParsed.servers.skillctl).toEqual({
      type: "stdio",
      command: "skillctl",
      args: ["mcp", "--offline", "--no-private"],
    });

    const opencode = buildMcpClientConfig({ client: "opencode", offline: true });
    expect(opencode.format).toBe("json");
    const opencodeParsed = JSON.parse(opencode.content);
    expect(opencodeParsed.mcp.skillctl).toEqual({
      type: "local",
      command: ["skillctl", "mcp", "--offline"],
      enabled: true,
    });

    const cline = buildMcpClientConfig({ client: "cline" });
    expect(cline.format).toBe("json");
    const clineParsed = JSON.parse(cline.content);
    expect(clineParsed.mcpServers.skillctl).toEqual({
      command: "skillctl",
      args: ["mcp"],
    });

    for (const shell of ["zsh", "bash", "fish", "powershell"]) {
      const script = generateCompletionScript(shell);
      expect(script, `${shell} completion missing vscode`).toContain("vscode");
      expect(script, `${shell} completion missing opencode`).toContain("opencode");
      expect(script, `${shell} completion missing cline`).toContain("cline");
    }
  });

  it("enforces security hardening: unknown tool -32602, symlinked evals.yaml rejection, symlinked copy escape block, and manifest-private isolation", async () => {
    // 1. Unknown tool returns JSON-RPC -32602
    const unknownToolResp = await handleMcpMessage({
      jsonrpc: "2.0",
      id: 50,
      method: "tools/call",
      params: { name: "does_not_exist", arguments: {} },
    });
    expect(unknownToolResp?.error?.code).toBe(-32602);

    // 2. Symlinked evals.yaml inside skill dir is rejected cleanly (never reads outside file)
    const skillDir = await createSkill(
      libraryPath,
      "symlink-eval-test",
      "Skill with symlinked evals file.",
    );
    const externalSecret = path.join(outsideDir, "secret.yaml");
    await fs.writeFile(
      externalSecret,
      'version: 1\nshould_trigger:\n  - "TOP_SECRET_MARKER_XYZ"\nshould_not_trigger: []\ncases: []\n',
      "utf8",
    );
    await fs.symlink(externalSecret, path.join(skillDir, "evals.yaml"));

    const docResp = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 51,
        method: "tools/call",
        params: { name: "doctor_check", arguments: { name: "symlink-eval-test" } },
      },
      { defaultProjectDir: projectDir },
    );
    const docPayload = JSON.parse(
      (docResp?.result as { content: Array<{ text: string }> } | undefined)?.content[0]?.text ??
        "{}",
    );
    expect(JSON.stringify(docPayload)).not.toContain("TOP_SECRET_MARKER_XYZ");
    expect(docPayload.evals?.errors?.length).toBeGreaterThanOrEqual(1);

    // 3. Symlinked copy skill in .agents/skills/ pointing outside projectDir is not read by get_budget
    const outsideSkill = path.join(outsideDir, "escaped-skill");
    await fs.mkdir(outsideSkill, { recursive: true });
    await fs.writeFile(
      path.join(outsideSkill, "SKILL.md"),
      `---\nname: escaped-skill\ndescription: "Escaped"\n---\n\n${"word ".repeat(2000)}\n`,
      "utf8",
    );
    await fs.mkdir(path.join(projectDir, ".agents", "skills"), { recursive: true });
    await fs.symlink(outsideSkill, path.join(projectDir, ".agents", "skills", "escaped-skill"));
    await saveProjectManifest(projectDir, {
      skills: { "escaped-skill": { mode: "copy" } },
    });

    const budgetResp = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 52,
        method: "tools/call",
        params: { name: "get_budget", arguments: { scope: "project" } },
      },
      { defaultProjectDir: projectDir },
    );
    const budgetPayload = JSON.parse(
      (budgetResp?.result as { content: Array<{ text: string }> } | undefined)?.content[0]?.text ??
        "{}",
    );
    expect(budgetPayload.skills.some((s: { name: string }) => s.name === "escaped-skill")).toBe(
      false,
    );

    // 4. Manifest-private skill hidden across prompts/list, prompts/get, read_skill, and get_budget
    await createSkill(libraryPath, "manifest-priv", "Marked private only in local manifest.");
    await saveLibraryIndex(libraryPath, { global: ["manifest-priv"], groups: {}, skills: {} });
    await saveProjectLocalManifest(projectDir, {
      skills: { "manifest-priv": { mode: "link", private: true } },
    });

    const promptsResp = await handleMcpMessage(
      { jsonrpc: "2.0", id: 53, method: "prompts/list" },
      { defaultProjectDir: projectDir, noPrivate: true },
    );
    const promptNames = (
      (promptsResp?.result as { prompts: Array<{ name: string }> } | undefined)?.prompts ?? []
    ).map((p) => p.name);
    expect(promptNames).not.toContain("manifest-priv");

    const promptGetResp = await handleMcpMessage(
      { jsonrpc: "2.0", id: 54, method: "prompts/get", params: { name: "manifest-priv" } },
      { defaultProjectDir: projectDir, noPrivate: true },
    );
    expect(promptGetResp?.error?.code).toBe(-32602);

    const budgetNoPriv = await handleMcpMessage(
      { jsonrpc: "2.0", id: 55, method: "tools/call", params: { name: "get_budget" } },
      { defaultProjectDir: projectDir, noPrivate: true },
    );
    const budgetNoPrivPayload = JSON.parse(
      (budgetNoPriv?.result as { content: Array<{ text: string }> } | undefined)?.content[0]
        ?.text ?? "{}",
    );
    expect(
      budgetNoPrivPayload.skills.some((s: { name: string }) => s.name === "manifest-priv"),
    ).toBe(false);

    const budgetNoPrivGlobal = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 56,
        method: "tools/call",
        params: { name: "get_budget", arguments: { scope: "global" } },
      },
      { defaultProjectDir: projectDir, noPrivate: true },
    );
    const budgetNoPrivGlobalPayload = JSON.parse(
      (budgetNoPrivGlobal?.result as { content: Array<{ text: string }> } | undefined)?.content[0]
        ?.text ?? "{}",
    );
    expect(
      budgetNoPrivGlobalPayload.skills.some((s: { name: string }) => s.name === "manifest-priv"),
    ).toBe(false);

    // 5. PowerShell completion uses string elements directly (no .Text on $tokens[...])
    const psScript = generateCompletionScript("powershell");
    expect(psScript).not.toContain("$tokens[$tokens.Count - 1].Text");
    expect(psScript).not.toContain("$tokens[$tokens.Count - 2].Text");
  });
});
