import fs from "node:fs";

interface PackageMeta {
  name: string;
  version: string;
}

function readPackageMeta(): PackageMeta {
  try {
    const raw = fs.readFileSync(
      new URL("../package.json", import.meta.url),
      "utf8",
    );
    const parsed = JSON.parse(raw) as Partial<PackageMeta>;
    return {
      name: typeof parsed.name === "string" ? parsed.name : "@rogreyroom/skillctl",
      version: typeof parsed.version === "string" ? parsed.version : "0.0.0",
    };
  } catch {
    return { name: "@rogreyroom/skillctl", version: "0.0.0" };
  }
}

const meta = readPackageMeta();
export const PKG_NAME = meta.name;
export const PKG_VERSION = meta.version;
