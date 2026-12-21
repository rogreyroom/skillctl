import { loadMergedProjectManifest } from "./config.js";
import { normalizePathForCompare } from "./paths.js";
import type { LibraryIndex } from "./types.js";

export function findGlobalDuplicates(
  skillNames: string[],
  index: LibraryIndex,
): string[] {
  const globalSet = new Set(index.global);
  return [...new Set(skillNames)].filter((name) => globalSet.has(name));
}

export interface ProjectDuplicateHit {
  skill: string;
  projectDir: string;
}

export async function findProjectDuplicates(
  skillNames: string[],
  projectDirs: string[],
): Promise<ProjectDuplicateHit[]> {
  const targetSet = new Set(skillNames);
  const seenDirs = new Set<string>();
  const uniqueDirs: string[] = [];
  for (const dir of projectDirs) {
    const key = normalizePathForCompare(dir);
    if (!seenDirs.has(key)) {
      seenDirs.add(key);
      uniqueDirs.push(dir);
    }
  }

  const results = await Promise.all(
    uniqueDirs.map(async (projectDir) => {
      try {
        const { merged } = await loadMergedProjectManifest(projectDir);
        if (!merged) return [];
        const dirHits: ProjectDuplicateHit[] = [];
        for (const skill of Object.keys(merged.skills)) {
          if (targetSet.has(skill)) {
            dirHits.push({ skill, projectDir });
          }
        }
        return dirHits;
      } catch {
        return [];
      }
    }),
  );

  return results.flat();
}
