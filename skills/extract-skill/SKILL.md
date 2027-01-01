---
name: extract-skill
description: Distills recurring multi-step workflows, debugging lessons, and project procedures from a coding session into a portable Agent Skill managed by skillctl. Use at the end of a session when the user asks to save a workflow as a skill, capture lessons learned, or extract bloated sections from CLAUDE.md or AGENTS.md.
---

# Extract Skill (Session Retrospective)

Turn hard-won session knowledge into a clean, reusable Agent Skill stored in your central `skillctl` library.

*Boundary:* Use `extract-skill` at the end of a session to capture lessons learned or split bloated sections out of `AGENTS.md`/`CLAUDE.md`. Use `write-skill` to design a new skill from scratch, refactor an existing `SKILL.md`, or diagnose why an agent ignores one.

## 1. Decide: `AGENTS.md` / `CLAUDE.md` vs. `SKILL.md`

- Put it in **`AGENTS.md` / `CLAUDE.md`** if it is a short, always-on repository fact (build/test command, directory map, strict lint preference) needed in *every* session.
- Extract it into a **`SKILL.md`** if it is a **multi-step procedure**, **checklist**, **debugging playbook**, **MCP tool recipe**, or relies on **scripts / references / templates** that should only load on demand.

## 2. Inspect Existing Skills First (Avoid Duplicates & Trigger Collisions)

```bash
skillctl list --json
skillctl suggest --json
```

Check whether an existing skill should be improved instead of creating a competing skill with overlapping triggers.

## 3. Distill the Session

Collect four concrete ingredients before writing:

1. **Triggers & Boundaries:** Exact user requests, file types, tools, or error messages that should trigger the skill — plus *when NOT to use it* if a neighboring skill exists.
2. **Steps / Workflow:** Minimal, imperative instructions (assume the model is smart; skip generic explanations).
3. **Gotchas:** Every dead end, edge case, or project-specific landmine hit during the session.
4. **Verification:** Concrete command(s) or assertions that prove the task succeeded.

## 4. Extract or Scaffold via `skillctl`

### Option A: Extracting an existing bloated section from `CLAUDE.md` / `AGENTS.md`

Use `skillctl extract` directly (it audits the extracted markdown, creates the library skill, and optionally leaves a concise pointer behind):

```bash
# Preview first without writing files
skillctl extract CLAUDE.md --section "<Heading>" --dry-run --json

# Extract into library, replace section with a pointer, and attach to project (--link or --copy)
skillctl extract CLAUDE.md --section "<Heading>" --name <kebab-case-name> --replace --link
```

### Option B: Scaffolding a new skill from session lessons

Choose the right template for the task's fragility:

- `--template basic`: lightweight guidelines (high freedom)
- `--template workflow`: phased `Explore -> Plan -> Implement -> Verify` procedure
- `--template scripted`: creates executable `scripts/run.sh` for deterministic steps where ad-hoc commands are error-prone
- `--template reference`: creates `references/guide.md` for progressive disclosure when detailed schemas or docs are needed
- Optional folders on any template: `--with-scripts`, `--with-references`, `--with-assets`

```bash
skillctl new <kebab-case-name> \
  --template workflow \
  --description "<Third-person summary of what it does. Use when ...>" \
  --deps "<pkg1,pkg2>" \
  --files "<config.*>" \
  --yes
```

Keep `SKILL.md` under 500 lines (~5,000 tokens). Write `description` strictly in the **third person** (never "I can help you...").

## 5. Attach, Add Evals & Verify

```bash
# Personal symlink (git-excluded) or shared team copy (--copy)
skillctl add <kebab-case-name>

# Scaffold & validate trigger heuristics (evals.yaml)
skillctl eval init <kebab-case-name>
skillctl eval <kebab-case-name> --strict

# Validate frontmatter, relative links, context budget, evals.yaml, and trigger collisions
skillctl doctor --strict

# Verify no accidental secrets or unsafe patterns
skillctl audit <kebab-case-name> --strict
```
