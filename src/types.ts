export type InstallMode = "link" | "copy";
export type GitIgnoreTarget = "exclude" | "gitignore" | "none";

export interface ExtraTargetsConfig {
  global?: string[];
  project?: string[];
}

export interface AuditPolicyConfig {
  blockOnWarn?: boolean;
}

export interface EvalConfig {
  allowCommands?: boolean;
}

export interface RegistryEntry {
  url: string;
  trusted?: boolean;
}

export interface ProfileConfig {
  libraryPath: string;
  privateLibraryPath?: string;
  extraLibraries?: string[];
  agents: {
    claude: boolean;
    antigravity: boolean;
  };
  extraTargets?: ExtraTargetsConfig;
}

export interface AppConfig {
  libraryPath: string;
  privateLibraryPath?: string;
  extraLibraries?: string[];
  activeProfile?: string;
  profiles?: Record<string, ProfileConfig>;
  agents: {
    claude: boolean;
    antigravity: boolean;
  };
  extraTargets?: ExtraTargetsConfig;
  trustedOwners?: string[];
  registries?: Record<string, RegistryEntry>;
  audit?: AuditPolicyConfig;
  eval?: EvalConfig;
  raycast: {
    activeProject?: string;
    pinned: string[];
  };
  trackedProjects: string[];
}

export interface SkillMatchRule {
  deps?: string[];
  files?: string[];
}

export interface SkillIndexEntry {
  match?: SkillMatchRule;
  defaultMode?: InstallMode;
  description?: string;
  source?: string;
  private?: boolean;
  commit?: string;
  hash?: string;
  ref?: string;
  pinned?: boolean;
  updatedAt?: string;
  tags?: string[];
  auditIgnore?: string[];
  doctorIgnore?: string[];
}

export interface LibraryIndex {
  global: string[];
  groups?: Record<string, string[]>;
  groupMatch?: Record<string, SkillMatchRule>;
  skills: Record<string, SkillIndexEntry>;
}

export interface ProjectSkillEntry {
  mode: InstallMode;
  hash?: string;
  commit?: string;
  private?: boolean;
  temp?: boolean;
  source?: string;
  createdAt?: string;
}

export interface ProjectManifest {
  $schema?: string;
  skills: Record<string, ProjectSkillEntry>;
  claude?: boolean;
  gitExclude?: boolean;
  gitIgnore?: GitIgnoreTarget;
  includePackageSkills?: boolean;
}

export interface SkillValidationIssue {
  code:
    | "missing-skill-md"
    | "invalid-frontmatter"
    | "duplicate-frontmatter-key"
    | "missing-name"
    | "invalid-name-format"
    | "name-too-long"
    | "name-mismatch"
    | "missing-description"
    | "description-too-long"
    | "description-too-short"
    | "description-person-style"
    | "skill-body-too-large"
    | "broken-reference-link"
    | "path-traversal-link"
    | "script-not-executable"
    | "invalid-evals-yaml";
  message: string;
  relPath?: string;
}

export interface SkillInfo {
  name: string;
  dirPath: string;
  skillMdPath: string;
  isPrivate?: boolean;
  isReadOnly?: boolean;
  sourceLibrary?: string;
  frontmatterName?: string;
  description?: string;
  license?: string;
  compatibility?: string;
  allowedTools?: string;
  metadata?: Record<string, string>;
  descriptionChars?: number;
  bodyChars?: number;
  bodyLines?: number;
  estimatedTokens?: number;
  hasScripts?: boolean;
  hasReferences?: boolean;
  hasAssets?: boolean;
  hasEvals?: boolean;
  issues: SkillValidationIssue[];
}

export interface DetectionMatch {
  skill: string;
  reasons: string[];
}

export interface GroupDetectionMatch {
  group: string;
  skills: string[];
  reasons: string[];
}

export interface DoctorIssue {
  severity: "error" | "warn";
  scope: "library" | "global" | "project" | "raycast";
  code: string;
  message: string;
  skill?: string;
  file?: string;
  line?: number;
  projectDir?: string;
  fixable: boolean;
  fix?: () => Promise<void>;
}
