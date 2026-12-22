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
  const parse = (v: string) => {
    const clean = v.replace(/^v/, "").split("+")[0] ?? "";
    const dashIdx = clean.indexOf("-");
    const coreStr = dashIdx === -1 ? clean : clean.slice(0, dashIdx);
    const preStr = dashIdx === -1 ? "" : clean.slice(dashIdx + 1);
    const core = coreStr.split(".").map((n) => Number.parseInt(n, 10) || 0);
    const pre = preStr ? preStr.split(".") : [];
    return { core, pre };
  };
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    const diff = (pa.core[i] ?? 0) - (pb.core[i] ?? 0);
    if (diff !== 0) return diff;
  }
  // Stable release > prerelease (semver 2.0.0 §11.3)
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i++) {
    const ia = pa.pre[i];
    const ib = pb.pre[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    const na = /^\d+$/.test(ia) ? Number.parseInt(ia, 10) : null;
    const nb = /^\d+$/.test(ib) ? Number.parseInt(ib, 10) : null;
    if (na !== null && nb !== null) {
      if (na !== nb) return na - nb;
    } else if (na !== null) {
      return -1;
    } else if (nb !== null) {
      return 1;
    } else if (ia !== ib) {
      return ia < ib ? -1 : 1;
    }
  }
  return 0;
}

export function shouldCheckForUpdates(
  argv: string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env,
  isTty: boolean = Boolean(process.stdout.isTTY && process.stderr.isTTY),
): boolean {
  if (!isTty) return false;
  if (
    env.CI ||
    env.SKILLCTL_NO_UPDATE_CHECK === "1" ||
    env.SKILLCTL_OFFLINE === "1" ||
    env.NO_UPDATE_NOTIFIER
  ) {
    return false;
  }
  const args = argv.slice(2);
  if (
    args.includes("--json") ||
    args.includes("--offline") ||
    args.includes("--format") ||
    args.some((a) => a.startsWith("--format=")) ||
    args.includes("--version") ||
    args.includes("-V") ||
    args.includes("--help") ||
    args.includes("-h") ||
    args[0] === "help" ||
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
  externalSignal?: AbortSignal,
): Promise<string | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  timeout.unref?.();
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timeout);
      return null;
    }
    externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }
  try {
    const res = await fetchFn(
      `https://registry.npmjs.org/${encodeURIComponent(pkgName).replace("%2F", "/")}/latest`,
      {
        headers: { accept: "application/vnd.npm.install-v1+json" },
        signal: controller.signal,
      },
    );
    if (!res.ok) return null;
    const data = (await res.json()) as { version?: unknown };
    return typeof data.version === "string" ? data.version : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
    externalSignal?.removeEventListener("abort", onExternalAbort);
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
  const abortController = isStale ? new AbortController() : null;
  const refreshPromise: Promise<void> | null = isStale
    ? fetchLatestVersion(pkgName, fetchFn, abortController?.signal)
        .then((latest) => {
          if (abortController?.signal.aborted) return;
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
      if (refreshPromise) {
        if (graceMs > 0) {
          let timer: NodeJS.Timeout | undefined;
          try {
            await Promise.race([
              refreshPromise,
              new Promise<void>((resolve) => {
                timer = setTimeout(() => {
                  abortController?.abort();
                  resolve();
                }, graceMs);
                timer.unref();
              }),
            ]);
          } finally {
            if (timer) clearTimeout(timer);
          }
        } else {
          abortController?.abort();
        }
      }
      if (latestKnown && compareSemver(latestKnown, currentVersion) > 0) {
        writeLine(
          `\n${pc.dim("Update available:")} ${pc.dim(`v${currentVersion}`)} → ${pc.yellow(`v${latestKnown}`)}  ${pc.dim("Run")} ${pc.cyan("skillctl upgrade")}`,
        );
      }
    },
  };
}
