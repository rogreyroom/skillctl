# Contributing to `skillctl`

Thanks for your interest in contributing to `skillctl`! Bug reports, documentation improvements, new audit rules, and pull requests are all welcome.

## Development Setup

Requirements:
- **Node.js `>= 20`**
- **pnpm `>= 10`** (repo uses `pnpm@12.x`)

```bash
git clone https://github.com/rogreyroom/skillctl.git
cd skillctl
pnpm install
```

Run the CLI locally during development:

```bash
pnpm dev -- --help
```

## Verification Checklist

Before opening a pull request, make sure every check passes:

```bash
pnpm format:check
pnpm lint
pnpm typecheck
pnpm build
pnpm check-docs
pnpm test
pnpm smoke-test
```

### Contract & Documentation Sync

`test/consistency.test.ts` and `pnpm check-docs` automatically verify parity across:
- `src/cli.ts` ↔ `src/commands/completion.ts` (`zsh`, `bash`, `fish`, `powershell`) ↔ `docs/index.html`, `README.md`, and `skills/skillctl/SKILL.md`
- `AUDIT_RULE_CODES` / `AUDIT_RULE_SEVERITIES` in `src/audit.ts` ↔ `docs/schemas/index.schema.json` ↔ `docs/index.html`
- `DOCTOR_IGNORE_CODES` in `src/library.ts` ↔ `docs/schemas/index.schema.json`

When adding a new CLI command or audit rule, run `pnpm build && pnpm sync-docs` to update `docs/index.html`, then polish the generated card description/examples and update `README.md`, `skills/skillctl/SKILL.md`, and `src/commands/completion.ts`.

## Design & Security Guidelines

- **Cross-platform:** Keep full parity across macOS, Linux, native Windows (NTFS junctions, no raw `.cmd` shell spawns, LF line endings), and WSL.
- **Minimal dependencies:** Prefer Node.js built-ins and lazy-loaded commands in `src/cli.ts` to keep CLI cold start fast.
- **Security first:** Any new file, archive, network, or command surface must enforce path containment (`isSafeSkillSegment` + `realpath`), ReDoS-safe parsing, byte/file caps, and private-skill isolation.
- **Tests:** Add unit and regression tests under `test/` for every new feature or bug fix.

## Reporting Bugs or Suggesting Features

Please use the [GitHub Issue templates](https://github.com/rogreyroom/skillctl/issues/new/choose). For security vulnerabilities, see [SECURITY.md](./SECURITY.md).
