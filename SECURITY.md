# Security Policy

## Supported Versions

Security fixes are released on the latest minor version of `@rogreyroom/skillctl`.

| Version | Supported |
| ------- | --------- |
| Latest (`1.x`) | Yes |
| Older versions | Best-effort; please upgrade via `skillctl upgrade` |

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues.**

Instead, report them privately using one of the following channels:

1. **GitHub Private Vulnerability Reporting:** [Open a private security advisory](https://github.com/rogreyroom/skillctl/security/advisories/new).
2. **Email:** Send details to `git@adamczewski.me` with `[skillctl security]` in the subject line.

Please include:
- A clear description of the vulnerability and its potential impact.
- Minimal reproduction steps or a proof-of-concept fixture.
- Your `skillctl --version`, Node.js version, and OS (`macOS` / `Linux` / `Windows`).

We aim to acknowledge reports within **48 hours** and provide a fix or mitigation plan as quickly as possible.

## Security Model & Trust Boundaries

`skillctl` is **100% local-first** with zero telemetry. Because AI agent skills (`SKILL.md`, `scripts/`, `references/`) contain executable instructions, `skillctl` enforces defense-in-depth at every trust boundary:

- **Static Security Scanner (`skillctl audit`):** 40 local, ReDoS-safe rules across `CRITICAL`, `WARN`, and `INFO` (scanning `SKILL.md`, `references/`, `scripts/`, and committed `node_modules/` up to 5 MB). Runs automatically on `install`, `update`, `try`, `try --keep`, `pack`, `export`, `promote`, `extract`, and `migrate`.
- **Allowlist Semantics:** `auditIgnore` in `index.yaml` accepts exact rule codes only (no wildcards), is bypassed automatically when a skill's on-disk SHA-256 hash mutates unexpectedly, and is ignored by default in CI (`action.yml` passes `--no-allowlist`). Org policies (`.skillctl-audit.yaml`) are strictly additive and cannot weaken built-in `CRITICAL` rules.
- **Portable Archives (`pack` / archive `install`):** Pure-TypeScript ZIP/TAR.GZ parser enforcing zip-slip containment, symlink/hardlink rejection, Windows reserved device name & NTFS ADS blocking, case-collision rejection, CRC-32 verification, and decompression-bomb caps (`maxOutputLength` + entry/byte limits).
- **Custom Registries & Multi-Forge Sources:** HTTPS-only (except `localhost`), no embedded URL credentials, `redirect: "error"`, 2 MB response cap, strict schema validation, and `git clone` with `core.hooksPath=/dev/null`, `core.fsmonitor=false`, and `submodule.recurse=false`.
- **Local MCP Server (`skillctl mcp`):** Strictly read-only JSON-RPC 2.0 over stdio, bounded message/file sizes, `O_NOFOLLOW` + `realpath` containment, `--no-private` isolation, and zero script execution.
- **Evaluation Harness (`skillctl eval`):** `expect_command` is strictly opt-in (`--allow-commands` or explicit config), executes inside an isolated temp workspace with a secret-free minimal env allowlist, and enforces timeout + process-group termination.
- **Zero Telemetry & Offline Guarantee:** `skillctl` never phones home or sends analytics. Offline commands (`audit`, `doctor`, `lock`, `lock verify`, `budget`, `sync`, `diff`, `ci`) are verified in automated tests with `fetch`, `http.request`, and `https.request` blocked.
- **Deterministic Lockfile (`skillctl.lock`):** Uses LF-normalized per-file SHA-256 hashes + aggregate integrity hashes, atomic temp-file + `rename` writes, strict path-traversal rejection, and symlink-escape detection.
- **Private Skill Isolation:** Private/licensed skills live in git-ignored `private-skills/`, are symlink-only, and are blocked from repo `--copy`, `pack`, and `export` unless explicitly overridden.
