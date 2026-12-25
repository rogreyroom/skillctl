import pc from "picocolors";
import { isValidRegistryName, loadConfig, normalizeRegistryUrl, saveConfig } from "../config.js";
import { badge, icons, sanitizeTerminalText, sectionHeader } from "../ui.js";

const DEFAULT_REGISTRY_URL = "https://skills.sh";

export interface RegistryListOptions {
  json?: boolean;
}

export interface RegistryAddOptions {
  trusted?: boolean;
  json?: boolean;
}

export interface RegistryRmOptions {
  json?: boolean;
}

export async function runRegistryListCommand(options: RegistryListOptions = {}): Promise<void> {
  const config = await loadConfig();
  const custom = Object.entries(config.registries ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, entry]) => ({
      name,
      url: entry.url,
      trusted: Boolean(entry.trusted),
      builtIn: false,
    }));

  const all = [
    {
      name: "skills.sh",
      url: DEFAULT_REGISTRY_URL,
      trusted: false,
      builtIn: true,
    },
    ...custom,
  ];

  if (options.json) {
    console.log(JSON.stringify({ registries: all }, null, 2));
    return;
  }

  console.log(sectionHeader("Configured skill registries", `${all.length} registry(ies)`));
  for (const reg of all) {
    const badges: string[] = [];
    if (reg.builtIn) badges.push(badge("built-in", "dim"));
    if (reg.trusted) badges.push(badge("trusted", "green"));
    console.log(
      `  ${pc.bold(sanitizeTerminalText(reg.name))}  ${pc.cyan(sanitizeTerminalText(reg.url))}${badges.length > 0 ? `  ${badges.join(" ")}` : ""}`,
    );
  }
  console.log(
    pc.dim(
      "\n  Add a team catalog with `skillctl registry add <name> <https://...>` and query via `skillctl find <query> --registry <name>`.\n",
    ),
  );
}

export async function runRegistryAddCommand(
  rawName: string,
  rawUrl: string,
  options: RegistryAddOptions = {},
): Promise<void> {
  const name = rawName.trim().toLowerCase();
  if (!isValidRegistryName(name)) {
    const msg = `Invalid registry name "${rawName}". Use kebab-case (1-64 chars, e.g. acme-team); "default" and "skills.sh" are reserved.`;
    if (options.json) {
      console.log(JSON.stringify({ added: false, error: msg }, null, 2));
    } else {
      console.error(pc.red(sanitizeTerminalText(msg)));
    }
    process.exitCode = 1;
    return;
  }

  const normalizedUrl = normalizeRegistryUrl(rawUrl);
  if (!normalizedUrl) {
    const msg = `Invalid registry URL "${rawUrl}". Must be an HTTPS URL (or http://localhost for local testing) with no embedded credentials, query string, or fragment.`;
    if (options.json) {
      console.log(JSON.stringify({ added: false, error: msg }, null, 2));
    } else {
      console.error(pc.red(sanitizeTerminalText(msg)));
    }
    process.exitCode = 1;
    return;
  }

  const config = await loadConfig();
  const registries = { ...(config.registries ?? {}) };
  const existed = Object.hasOwn(registries, name);
  registries[name] = {
    url: normalizedUrl,
    ...(options.trusted ? { trusted: true } : {}),
  };
  config.registries = registries;
  await saveConfig(config);

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          added: true,
          updated: existed,
          name,
          url: normalizedUrl,
          trusted: Boolean(options.trusted),
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log(
    `${icons.ok} ${pc.green(`${existed ? "Updated" : "Added"} registry "${sanitizeTerminalText(name)}"`)} → ${pc.cyan(sanitizeTerminalText(normalizedUrl))}${options.trusted ? ` ${badge("trusted", "green")}` : ""}`,
  );
}

export async function runRegistryRmCommand(
  rawName: string,
  options: RegistryRmOptions = {},
): Promise<void> {
  const name = rawName.trim().toLowerCase();
  if (name === "skills.sh" || name === "default") {
    const msg = `Cannot remove the built-in "${name}" registry.`;
    if (options.json) {
      console.log(JSON.stringify({ removed: false, error: msg }, null, 2));
    } else {
      console.error(pc.red(msg));
    }
    process.exitCode = 1;
    return;
  }

  const config = await loadConfig();
  if (!config.registries || !Object.hasOwn(config.registries, name)) {
    const msg = `Registry "${rawName}" is not configured.`;
    if (options.json) {
      console.log(JSON.stringify({ removed: false, error: msg }, null, 2));
    } else {
      console.error(pc.red(sanitizeTerminalText(msg)));
    }
    process.exitCode = 1;
    return;
  }

  const next = { ...config.registries };
  delete next[name];
  config.registries = Object.keys(next).length > 0 ? next : undefined;
  await saveConfig(config);

  if (options.json) {
    console.log(JSON.stringify({ removed: true, name }, null, 2));
    return;
  }

  console.log(`${icons.ok} ${pc.green(`Removed registry "${sanitizeTerminalText(name)}".`)}`);
}
