import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MAX_WEB_BODY_BYTES,
  startWebInspectorServer,
  type WebServerHandle,
} from "../src/commands/web.js";
import { saveLibraryIndex } from "../src/library.js";
import { writeFileAtomic } from "../src/paths.js";

const tmpDirs: string[] = [];
const handles: WebServerHandle[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function rawHttpRequest(opts: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: opts.port,
        method: opts.method ?? "GET",
        path: opts.path,
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    if (opts.body !== undefined) {
      req.write(opts.body);
    }
    req.end();
  });
}

afterEach(async () => {
  while (handles.length > 0) {
    await handles
      .pop()!
      .close()
      .catch(() => {});
  }
  delete process.env.SKILLCTL_HOME;
  delete process.env.SKILLCTL_CONFIG_DIR;
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("Phase 14 (v1.1.0): Local Read-Only Web Inspector (`skillctl web`)", () => {
  it("enforces auth, Host (anti-DNS-rebinding), Origin/Sec-Fetch-Site (anti-CSRF), CSP, --no-private, path traversal, and body caps", async () => {
    const tmpHome = await makeTempDir("skillctl-web-");
    process.env.SKILLCTL_HOME = tmpHome;
    process.env.SKILLCTL_CONFIG_DIR = path.join(tmpHome, ".config", "skillctl");
    const libPath = path.join(tmpHome, "dotfiles", "agent-skills");
    const privPath = path.join(tmpHome, "dotfiles", "private-skills");

    await fs.mkdir(path.join(libPath, "skills", "vitest-helper", "references"), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(libPath, "skills", "vitest-helper", "SKILL.md"),
      [
        "---",
        "name: vitest-helper",
        'description: "Write Vitest unit tests cleanly. Use when writing tests."',
        "---",
        "",
        "# Vitest Helper",
        "",
        "```bash",
        "pnpm test",
        "```",
        "",
        '<script>alert("xss")</script>',
        "[bad](javascript:alert(1))",
        "See [docs](references/guide.md).",
      ].join("\n"),
      "utf8",
    );
    await fs.writeFile(
      path.join(libPath, "skills", "vitest-helper", "references", "guide.md"),
      "# Guide\n\nDetailed Vitest guide.\n",
      "utf8",
    );

    await fs.mkdir(path.join(privPath, "paid-secret"), { recursive: true });
    await fs.writeFile(
      path.join(privPath, "paid-secret", "SKILL.md"),
      "---\nname: paid-secret\ndescription: Private paid skill.\n---\n\nTop secret.\n",
      "utf8",
    );

    await saveLibraryIndex(libPath, {
      global: ["vitest-helper"],
      skills: {
        "vitest-helper": { tags: ["testing"] },
      },
    });
    await fs.mkdir(path.join(tmpHome, ".config", "skillctl"), { recursive: true });
    await writeFileAtomic(
      path.join(tmpHome, ".config", "skillctl", "config.json"),
      JSON.stringify({
        libraryPath: libPath,
        privateLibraryPath: privPath,
        agents: { claude: false, antigravity: false },
        raycast: { pinned: [] },
        trackedProjects: [],
      }),
    );

    const handle = await startWebInspectorServer({ private: false });
    handles.push(handle);

    // 1. Unauthenticated requests are rejected (401)
    const unauth = await rawHttpRequest({ port: handle.port, path: "/api/overview" });
    expect(unauth.status).toBe(401);
    expect(unauth.headers["x-content-type-options"]).toBe("nosniff");
    expect(unauth.headers["x-frame-options"]).toBe("DENY");
    expect(unauth.headers["cache-control"]).toBe("no-store");

    // 2. DNS-rebinding Host header is rejected (403)
    const badHost = await rawHttpRequest({
      port: handle.port,
      path: "/api/overview",
      headers: {
        Host: "evil.example.com",
        Authorization: `Bearer ${handle.token}`,
      },
    });
    expect(badHost.status).toBe(403);

    // 3. Cross-origin Origin header is rejected (403)
    const badOrigin = await rawHttpRequest({
      port: handle.port,
      path: "/api/overview",
      headers: {
        Origin: "https://evil.example.com",
        Authorization: `Bearer ${handle.token}`,
      },
    });
    expect(badOrigin.status).toBe(403);

    // 4. Cross-site Sec-Fetch-Site on /api/* is rejected (403)
    const badFetchSite = await rawHttpRequest({
      port: handle.port,
      path: "/api/overview",
      headers: {
        "Sec-Fetch-Site": "cross-site",
        Authorization: `Bearer ${handle.token}`,
      },
    });
    expect(badFetchSite.status).toBe(403);

    // 5. Session bootstrap via /?token=... sets HttpOnly SameSite=Strict cookie and redirects (303)
    const boot = await rawHttpRequest({
      port: handle.port,
      path: `/?token=${handle.token}`,
    });
    expect(boot.status).toBe(303);
    expect(boot.headers.location).toBe("/");
    const setCookie = Array.isArray(boot.headers["set-cookie"])
      ? boot.headers["set-cookie"][0]!
      : String(boot.headers["set-cookie"] ?? "");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
    const cookiePair = setCookie.split(";")[0]!;

    // 6. Authenticated GET / returns HTML with strict nonce CSP
    const page = await rawHttpRequest({
      port: handle.port,
      path: "/",
      headers: { Cookie: cookiePair },
    });
    expect(page.status).toBe(200);
    expect(page.headers["content-security-policy"]).toContain("default-src 'none'");
    expect(page.headers["content-security-policy"]).toContain("script-src 'nonce-");
    expect(page.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(page.body).toContain("skillctl Web Inspector");

    // 7. GET /api/skills & /api/overview hide private skills under --no-private
    const skillsRes = await rawHttpRequest({
      port: handle.port,
      path: "/api/skills",
      headers: { Cookie: cookiePair },
    });
    expect(skillsRes.status).toBe(200);
    const skillsJson = JSON.parse(skillsRes.body) as {
      skills: Array<{ name: string; tags: string[] }>;
    };
    expect(skillsJson.skills.map((s) => s.name)).toEqual(["vitest-helper"]);
    expect(skillsJson.skills[0]?.tags).toEqual(["testing"]);

    // 8. GET /api/skill reads SKILL.md & references/guide.md, blocks private skills & path traversal
    const skillRes = await rawHttpRequest({
      port: handle.port,
      path: "/api/skill?name=vitest-helper&file=SKILL.md",
      headers: { Cookie: cookiePair },
    });
    expect(skillRes.status).toBe(200);
    const skillJson = JSON.parse(skillRes.body) as {
      content: string;
      renderedHtml: string;
      availableReferences: string[];
    };
    expect(skillJson.content).toContain("# Vitest Helper");
    expect(skillJson.renderedHtml).toContain('class="shiki');
    expect(skillJson.renderedHtml).toContain("--shiki-token-");
    expect(skillJson.renderedHtml).not.toContain('<script>alert("xss")</script>');
    expect(skillJson.availableReferences).toEqual(["references/guide.md"]);

    const refRes = await rawHttpRequest({
      port: handle.port,
      path: "/api/skill?name=vitest-helper&file=references/guide.md",
      headers: { Cookie: cookiePair },
    });
    expect(refRes.status).toBe(200);
    const refJson = JSON.parse(refRes.body) as { content: string; renderedHtml: string };
    expect(refJson.content).toContain("Detailed Vitest guide.");
    expect(refJson.renderedHtml).toContain("<h1>Guide</h1>");

    const privRes = await rawHttpRequest({
      port: handle.port,
      path: "/api/skill?name=paid-secret&file=SKILL.md",
      headers: { Cookie: cookiePair },
    });
    expect(privRes.status).toBe(404);

    const traversalRes = await rawHttpRequest({
      port: handle.port,
      path: "/api/skill?name=vitest-helper&file=../index.yaml",
      headers: { Cookie: cookiePair },
    });
    expect(traversalRes.status).toBe(400);

    // 9. POST /api/route simulates prompt routing & enforces Content-Type and 4 KiB body cap
    const routeRes = await rawHttpRequest({
      port: handle.port,
      method: "POST",
      path: "/api/route",
      headers: {
        Cookie: cookiePair,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ prompt: "write vitest unit tests", all: true }),
    });
    expect(routeRes.status).toBe(200);
    const routeJson = JSON.parse(routeRes.body) as { matches: Array<{ name: string }> };
    expect(routeJson.matches[0]?.name).toBe("vitest-helper");

    const bigBodyRes = await rawHttpRequest({
      port: handle.port,
      method: "POST",
      path: "/api/route",
      headers: {
        Cookie: cookiePair,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ prompt: "a".repeat(MAX_WEB_BODY_BYTES + 100) }),
    });
    expect(bigBodyRes.status).toBe(413);

    // 10. Disallowed HTTP method (DELETE) returns 405, HEAD / includes CSP, strict Content-Type check (415)
    const delRes = await rawHttpRequest({
      port: handle.port,
      method: "DELETE",
      path: "/api/skills",
      headers: { Cookie: cookiePair },
    });
    expect(delRes.status).toBe(405);

    const headRes = await rawHttpRequest({
      port: handle.port,
      method: "HEAD",
      path: "/",
      headers: { Cookie: cookiePair },
    });
    expect(headRes.status).toBe(200);
    expect(headRes.headers["content-security-policy"]).toContain("default-src 'none'");

    const badCtRes = await rawHttpRequest({
      port: handle.port,
      method: "POST",
      path: "/api/route",
      headers: {
        Cookie: cookiePair,
        "Content-Type": "application/json-evil",
      },
      body: JSON.stringify({ prompt: "test" }),
    });
    expect(badCtRes.status).toBe(415);

    // 11. Reading references/guide.md still returns availableReferences
    const refBody = JSON.parse(refRes.body) as { availableReferences: string[] };
    expect(refBody.availableReferences).toEqual(["references/guide.md"]);
    expect(cookiePair).toContain(`skillctl_session_${handle.port}=`);
  });

  it("enforces --project scope & --no-private for manifest-private skills and serves project-local --copy/unmanaged skills", async () => {
    const tmpHome = await makeTempDir("skillctl-web-proj-");
    process.env.SKILLCTL_HOME = tmpHome;
    process.env.SKILLCTL_CONFIG_DIR = path.join(tmpHome, ".config", "skillctl");
    const libPath = path.join(tmpHome, "dotfiles", "agent-skills");
    const projDir = path.join(tmpHome, "my-app");

    // Library skill outside project
    await fs.mkdir(path.join(libPath, "skills", "outside-lib"), { recursive: true });
    await fs.writeFile(
      path.join(libPath, "skills", "outside-lib", "SKILL.md"),
      "---\nname: outside-lib\ndescription: Outside library skill.\n---\n",
      "utf8",
    );
    // Skill marked private in manifest only
    await fs.mkdir(path.join(libPath, "skills", "manifest-priv"), { recursive: true });
    await fs.writeFile(
      path.join(libPath, "skills", "manifest-priv", "SKILL.md"),
      "---\nname: manifest-priv\ndescription: Manifest private skill.\n---\n",
      "utf8",
    );
    // Project-local unmanaged skill (not in library)
    await fs.mkdir(path.join(projDir, ".agents", "skills", "local-unmanaged"), { recursive: true });
    await fs.writeFile(
      path.join(projDir, ".agents", "skills", "local-unmanaged", "SKILL.md"),
      "---\nname: local-unmanaged\ndescription: Unmanaged repo skill.\n---\n\nRepo-only instructions.\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(projDir, ".skillctl.local.json"),
      JSON.stringify({ skills: { "manifest-priv": { mode: "link", private: true } } }),
      "utf8",
    );
    await saveLibraryIndex(libPath, { global: [], skills: {} });
    await fs.mkdir(path.join(tmpHome, ".config", "skillctl"), { recursive: true });
    await writeFileAtomic(
      path.join(tmpHome, ".config", "skillctl", "config.json"),
      JSON.stringify({
        libraryPath: libPath,
        agents: { claude: false, antigravity: false },
        raycast: { pinned: [] },
        trackedProjects: [projDir],
      }),
    );

    const handle = await startWebInspectorServer({
      project: true,
      dir: projDir,
      private: false,
    });
    handles.push(handle);
    const auth = { Authorization: `Bearer ${handle.token}` };

    // Outside library skill is blocked (404) in --project mode
    const outsideRes = await rawHttpRequest({
      port: handle.port,
      path: "/api/skill?name=outside-lib",
      headers: auth,
    });
    expect(outsideRes.status).toBe(404);

    // Manifest-private skill is hidden (404) under --project --no-private
    const privRes = await rawHttpRequest({
      port: handle.port,
      path: "/api/skill?name=manifest-priv",
      headers: auth,
    });
    expect(privRes.status).toBe(404);

    // Project-local unmanaged skill is served cleanly with description
    const skillsRes = await rawHttpRequest({
      port: handle.port,
      path: "/api/skills",
      headers: auth,
    });
    const skillsJson = JSON.parse(skillsRes.body) as {
      skills: Array<{ name: string; description: string | null }>;
    };
    expect(skillsJson.skills.map((s) => s.name)).toEqual(["local-unmanaged"]);
    expect(skillsJson.skills[0]?.description).toBe("Unmanaged repo skill.");

    const unmanagedDetail = await rawHttpRequest({
      port: handle.port,
      path: "/api/skill?name=local-unmanaged",
      headers: auth,
    });
    expect(unmanagedDetail.status).toBe(200);
    expect(JSON.parse(unmanagedDetail.body).content).toContain("Repo-only instructions.");
  });
});
