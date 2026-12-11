import fs from "node:fs";
import path from "node:path";
import pc from "picocolors";
import { getConfigDir } from "./paths.js";
import { PKG_NAME, PKG_VERSION } from "./version.js";

const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 hours
const FETCH_TIMEOUT_MS = 1500;
const EXIT_GRACE_MS = 200;

interface UpdateCache {
  checkedAt: number;
  latest: string;
}

export function compareSemver(a: string, b: string): number {
  const parse = (v: string) =>
    v
      .replace(/^v/, "")
      .split("-")[0]
      .split(".")
      .map((n) => Number.parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function shouldCheckForUpdates(
  argv: string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env,
  isTty: boolean = Boolean(process.stdout.isTTY && process.stderr.isTTY),
): boolean {
  if (!isTty) return false;
  if (env.CI || env.SKILLCTL_NO_UPDATE_CHECK === "1" || env.NO_UPDATE_NOTIFIER) {
    return false;
  }
  const args = argv.slice(2);
  if (
    args.includes("--json") ||
    args.includes("--version") ||
    args.includes("-V") ||
    args[0] === "completion" ||
    args[0] === "__complete" ||
    args[0] === "upgrade"
  ) {
    return false;
  }
  return true;
}

function getCachePath(): string {
  return path.join(getConfigDir(), "update-check.json");
}

function readCache(cachePath: string): UpdateCache | null {
  try {
    const raw = fs.readFileSync(cachePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<UpdateCache>;
    if (
      typeof parsed.checkedAt === "number" &&
      typeof parsed.latest === "string" &&
      parsed.latest.length > 0
    ) {
      return { checkedAt: parsed.checkedAt, latest: parsed.latest };
    }
    return null;
  } catch {
    return null;
  }
}

export function writeUpdateCache(
  latest: string,
  checkedAt: number = Date.now(),
): void {
  try {
    const cachePath = getCachePath();
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(
      cachePath,
      JSON.stringify({ checkedAt, latest }, null, 2) + "\n",
      "utf8",
    );
  } catch {
    // Best-effort only
  }
}

export async function fetchLatestVersion(
  pkgName: string = PKG_NAME,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<string | null> {
  try {
    const res = await fetchFn(
      `https://registry.npmjs.org/${encodeURIComponent(pkgName).replace("%2F", "/")}/latest`,
      {
        headers: { accept: "application/vnd.npm.install-v1+json" },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      },
    );
    if (!res.ok) return null;
    const data = (await res.json()) as { version?: unknown };
    return typeof data.version === "string" ? data.version : null;
  } catch {
    return null;
  }
}

export interface UpdateNotifierHandle {
  notifyIfAvailable: () => Promise<void>;
}

export function startUpdateCheck(options?: {
  currentVersion?: string;
  pkgName?: string;
  now?: number;
  fetchFn?: typeof fetch;
  argv?: string[];
  env?: NodeJS.ProcessEnv;
  isTty?: boolean;
  graceMs?: number;
  writeLine?: (msg: string) => void;
}): UpdateNotifierHandle {
  const currentVersion = options?.currentVersion ?? PKG_VERSION;
  const pkgName = options?.pkgName ?? PKG_NAME;
  const now = options?.now ?? Date.now();
  const fetchFn = options?.fetchFn ?? globalThis.fetch;
  const graceMs = options?.graceMs ?? EXIT_GRACE_MS;
  const writeLine = options?.writeLine ?? ((msg: string) => console.error(msg));

  if (!shouldCheckForUpdates(options?.argv, options?.env, options?.isTty)) {
    return { notifyIfAvailable: async () => {} };
  }

  const cachePath = getCachePath();
  const cached = readCache(cachePath);
  let latestKnown = cached?.latest ?? null;

  const isStale = !cached || now - cached.checkedAt >= CHECK_INTERVAL_MS;
  const refreshPromise: Promise<void> | null = isStale
    ? fetchLatestVersion(pkgName, fetchFn)
        .then((latest) => {
          if (latest) {
            latestKnown = latest;
            writeUpdateCache(latest, now);
          } else {
            // Avoid retrying on every command while offline
            writeUpdateCache(cached?.latest ?? currentVersion, now);
          }
        })
        .catch(() => {})
    : null;

  return {
    notifyIfAvailable: async () => {
      if (refreshPromise && graceMs > 0) {
        await Promise.race([
          refreshPromise,
          new Promise<void>((resolve) => {
            const t = setTimeout(resolve, graceMs);
            t.unref();
          }),
        ]);
      }
      if (latestKnown && compareSemver(latestKnown, currentVersion) > 0) {
        writeLine(
          `\n${pc.dim("Update available:")} ${pc.dim(`v${currentVersion}`)} → ${pc.yellow(`v${latestKnown}`)}  ${pc.dim("Run")} ${pc.cyan("skillctl upgrade")}`,
        );
      }
    },
  };
}
