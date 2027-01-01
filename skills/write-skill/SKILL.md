---
name: write-skill
description: >-
  Authors, refactors, and diagnoses Agent Skills (SKILL.md) with strict
  decision procedures, progressive disclosure, safety gates, and skillctl
  validation. Use when designing a new skill from scratch, tightening a
  bloated SKILL.md, or fixing a skill that agents ignore or misapply.
---

# Write Skill

Design, refactor, or diagnose a portable Agent Skill (`SKILL.md`) so it reliably changes agent behavior across supported harnesses without bloating context.

*Boundary:* Use `extract-skill` to distill a finished coding session or split bloated sections out of `AGENTS.md`/`CLAUDE.md`. Use `skillctl` to manage, sync, audit, or pin skills. Use `write-skill` to architect a skill from scratch, tighten an existing `SKILL.md`, or fix a skill that agents ignore.

## 1. Decide Scope & Progressive Disclosure

Putting the wrong knowledge in a skill either wastes always-on context or creates an unfocused monolith that dilutes model attention. Walk this tree first:

```text
Is it a short, always-true repo fact (build command, stack rule, directory map)?
├── Yes → Put in AGENTS.md / CLAUDE.md, NOT a skill
└── No  → Does it cover one coherent workflow or domain?
          ├── No  → Split into focused, composable skills (e.g. execution vs verification)
          └── Yes → Target <= 150 lines in SKILL.md for procedures (hard cap: 500 lines)
                    ├── Bulky docs, schemas, or examples? → Offload to references/ (`skillctl split`)
                    └── Fragile shell/parsing logic?      → Offload to scripts/
```

## 2. Check Naming, Triggers & Budget

Agents only see `name` and `description` before activating a skill. Vague or overlapping metadata causes silent misses or accidental triggers.

1. **Check collisions first:** Run `skillctl list --json` and verify the proposed name does not collide with existing skills or common harness slash commands (`/review`, `/plan`, `/test`, `/goal`, `/compact`).
2. **Choose a crisp name:** Prefer 1–2 `kebab-case` words (<= 64 chars) matching the folder name — short to invoke manually, specific enough not to blur into ordinary prose.
3. **Write a high-signal `description`:**
   - Strictly third-person, <= 320 chars, zero unquoted YAML colons.
   - State **what it does** and **when to use it** (when excluding a sibling skill in `description`, use negative-trigger phrasing like `"Do not use for..."` or `"Not for..."` so routing and collision checks do not index the sibling's keywords positively).
4. **Verify budget & routing:**
   - Run `skillctl budget --global --json` and keep global skills lean (<= 10 skills / <= 4,000 description chars). Default specialized skills to project or library scope; enable globally only for workflows used across most sessions.
   - Run `skillctl route "<sample prompt>" --all --json` to confirm the skill wins intended prompts without colliding with sibling skills.

## 3. Author Process Over Prose

Models are probabilistic — describing a desired outcome yields different guesses every run, while a concrete decision procedure forces repeatable reasoning.

- **Encode decision procedures, not outcomes:** Replace judgment calls (*"assess risk and review thoroughly"*) with explicit decision trees, ordered gates, or priority ladders.
- **Pair every non-obvious rule with its *why*:** Bare rules get applied blindly or broken in edge cases; reasoned rules generalize accurately when reality deviates from the happy path.
- **Ban hedge words:** Never write *"reasonably"*, *"where appropriate"*, *"try to avoid"*, *"tasteful"*, or *"when needed"*. Anchor behavior with numbers, binary states, and absolutes (`always`, `never`, `max 3`).
- **Delete every line that does not change behavior:** Cut explanations of concepts the model already knows. Every unnecessary sentence dilutes attention on the constraints that matter.

## 4. Agentic Engineering Patterns *(Coding & Workflow Skills)*

Skip this section for pure reference, writing, or style skills. When authoring coding or multi-step workflow skills, address the specific failure modes of autonomous agents:

- **Empirical proof (`prove-it-works`):** Require real test, command, or runtime output before declaring work done. Never accept *"it compiles"* or visual inspection as proof.
- **Hard stop-gates:** Enumerate the exact irreversible or external actions (force-push, production data/migrations, publishing, credential changes, material ambiguity) where the agent must stop and ask; let reversible local steps proceed without nagging.
- **Harness-agnostic isolation:** Never hardcode one editor's subagent tool as mandatory. Specify a fallback ladder (`cross-model read-only delegate → fresh-context read-only subagents → isolated sequential passes`), keep reviewers strictly read-only, and report per-axis verdicts separately instead of blending them.
- **Safe escape valves:** Pair strict requirements with explicit fallback behavior when a repo lacks a test runner, service, or credential (*"record the exact unverified gap — never fabricate a green check"*).
- **Bounded loops & escalation:** Every fix or retry loop must declare a numeric iteration cap and an explicit `ESCALATE` exit condition so agents never oscillate indefinitely.

## 5. Diagnose an Existing Skill That Agents Ignore

When refactoring a skill that fails in practice, audit in this exact order before adding more text:

1. **Trigger or routing miss?** Run `skillctl route "<failing prompt>" --all --json` and `skillctl doctor --json` to expose weak keywords or trigger collisions.
2. **Attention dilution?** Run `skillctl budget --json`, delete filler prose, and move bulky sections to `references/` with `skillctl split <name> --section "<heading>" --dry-run --json`.
3. **Vague constraints?** Replace hedge words with a decision tree, numeric thresholds, or an explicit output format.
4. **Repeating mistake?** If the same mistake recurs twice, push the constraint down into types, lint rules, or CI instead of adding another markdown paragraph.

## 6. Scaffold, Validate & Test Before Shipping

A skill is an untested hypothesis until static validation and real execution confirm it changes behavior.

1. **Scaffold & iterate:**
   ```bash
   skillctl new <name> --template <basic|workflow|scripted|reference> --yes
   # Optional live authoring loop in an interactive terminal:
   skillctl watch <name>
   ```
2. **Static security, lint & routing checks:**
   ```bash
   skillctl audit <name> --strict --json
   skillctl doctor <name> --strict --json   # single-skill frontmatter, links & evals
   skillctl doctor --strict --json          # active-scope trigger collisions & combined budgets
   skillctl budget --global --json
   skillctl route "<sample prompt>" --all --json
   ```
   Require `0` critical/warn audit findings, `0` doctor errors/warnings on `<name>`, `0` trigger collisions in active scope, and clean library-wide routing.
3. **Trigger & behavioral evals** *(for non-trivial or frequently used skills)*:
   ```bash
   skillctl eval init <name>
   skillctl eval <name> --strict --json
   # When a local agent CLI is available, verify lift against no-skill baseline:
   skillctl eval <name> --agent <claude|codex|gemini|opencode> --compare baseline --live-triggers
   ```
4. **Real-run pruning:** Run the skill on 1–2 real tasks. Delete any line whose removal does not degrade output, and tighten any step the agent skipped.
