import {
  createCssVariablesTheme,
  createHighlighterCore,
  type HighlighterCore,
} from "@shikijs/core";
import { createJavaScriptRegexEngine } from "@shikijs/engine-javascript";

export const SHIKI_THEME_NAME = "skillctl-dark";

/**
 * Maximum input size highlighted by Shiki in a single block or per document to
 * bound CPU/memory on unusually large files or adversarial inputs.
 */
export const MAX_HIGHLIGHT_CHARS = 65_536;
export const MAX_DOCUMENT_HIGHLIGHT_CHARS = 65_536;
export const MAX_TOKENIZE_LINE_LENGTH = 1000;
const MAX_INLINE_FORMAT_LINE_LENGTH = 8192;

/**
 * Shared CSS-variables palette for inline snippets (used by static HTML reports
 * and composed into the full block theme for Web Inspector).
 * Compatible with strict CSP (`style-src 'unsafe-inline'; script-src 'none'`).
 */
export const SHIKI_INLINE_CSS = `
:root {
  --shiki-foreground: #ece6d8;
  --shiki-background: #0d0d0d;
  --shiki-token-constant: #ff7733;
  --shiki-token-string: #6fd38d;
  --shiki-token-comment: #858077;
  --shiki-token-keyword: #ff5500;
  --shiki-token-parameter: #e2c08d;
  --shiki-token-function: #7dd3fc;
  --shiki-token-string-expression: #6fd38d;
  --shiki-token-punctuation: #9e988e;
  --shiki-token-link: #f0b857;
  --shiki-ansi-black: #111111;
  --shiki-ansi-red: #ef4444;
  --shiki-ansi-green: #6fd38d;
  --shiki-ansi-yellow: #f0b857;
  --shiki-ansi-blue: #7dd3fc;
  --shiki-ansi-magenta: #c084fc;
  --shiki-ansi-cyan: #5eead4;
  --shiki-ansi-white: #ece6d8;
}
.shiki-inline {
  background: transparent !important;
  color: var(--shiki-foreground);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  white-space: pre-wrap;
  word-break: break-all;
}
`;

/**
 * Full CSS-variables theme including code-block containers for Web Inspector.
 */
export const SHIKI_THEME_CSS = `${SHIKI_INLINE_CSS}
pre.shiki {
  margin: 0;
  padding: 12px 14px;
  border-radius: 6px;
  background: var(--shiki-background) !important;
  color: var(--shiki-foreground);
  max-width: 100%;
  overflow-x: auto;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12.5px;
  line-height: 1.55;
  tab-size: 2;
}
pre.shiki code {
  background: transparent !important;
  padding: 0 !important;
  border-radius: 0 !important;
  font-family: inherit;
  font-size: inherit;
  color: inherit;
}
.code-block-wrap {
  margin: 10px 0;
  max-width: 100%;
  min-width: 0;
  border: 1px solid #262626;
  border-radius: 6px;
  overflow: hidden;
  background: var(--shiki-background);
}
.code-block-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 4px 10px;
  background: #171717;
  border-bottom: 1px solid #262626;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 10.5px;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: #938e84;
}
.code-block-wrap pre.shiki {
  border: none;
  border-radius: 0;
}
`;

export type SupportedLang =
  | "bash"
  | "css"
  | "diff"
  | "html"
  | "javascript"
  | "json"
  | "markdown"
  | "powershell"
  | "python"
  | "sql"
  | "toml"
  | "typescript"
  | "yaml";

const LANG_ALIASES: Record<string, SupportedLang> = {
  bash: "bash",
  sh: "bash",
  shell: "bash",
  shellscript: "bash",
  zsh: "bash",
  console: "bash",
  css: "css",
  diff: "diff",
  patch: "diff",
  html: "html",
  xml: "html",
  svg: "html",
  javascript: "javascript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  json: "json",
  jsonc: "json",
  json5: "json",
  markdown: "markdown",
  md: "markdown",
  mdx: "markdown",
  powershell: "powershell",
  ps1: "powershell",
  pwsh: "powershell",
  python: "python",
  py: "python",
  sql: "sql",
  toml: "toml",
  typescript: "typescript",
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  yaml: "yaml",
  yml: "yaml",
};

const EXT_TO_LANG: Record<string, SupportedLang> = {
  ".sh": "bash",
  ".bash": "bash",
  ".zsh": "bash",
  ".css": "css",
  ".diff": "diff",
  ".patch": "diff",
  ".html": "html",
  ".htm": "html",
  ".xml": "html",
  ".svg": "html",
  ".js": "javascript",
  ".jsx": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".json": "json",
  ".jsonc": "json",
  ".json5": "json",
  ".md": "markdown",
  ".mdx": "markdown",
  ".ps1": "powershell",
  ".psm1": "powershell",
  ".py": "python",
  ".sql": "sql",
  ".toml": "toml",
  ".ts": "typescript",
  ".tsx": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".yaml": "yaml",
  ".yml": "yaml",
};

const cssVariablesTheme = createCssVariablesTheme({
  name: SHIKI_THEME_NAME,
  variablePrefix: "--shiki-",
  variableDefaults: {},
  fontStyle: true,
});

let highlighterPromise: Promise<HighlighterCore> | null = null;

/**
 * Lazily initialize the zero-WASM Shiki highlighter (JS RegExp engine) with
 * only the curated set of languages relevant to SKILL.md, references/, scripts/,
 * and config files. Regular CLI commands never pay any startup cost.
 */
export function getHighlighter(): Promise<HighlighterCore> {
  if (!highlighterPromise) {
    highlighterPromise = (async () => {
      const [
        bash,
        css,
        diff,
        html,
        javascript,
        json,
        markdown,
        powershell,
        python,
        sql,
        toml,
        typescript,
        yaml,
      ] = await Promise.all([
        import("@shikijs/langs/bash"),
        import("@shikijs/langs/css"),
        import("@shikijs/langs/diff"),
        import("@shikijs/langs/html"),
        import("@shikijs/langs/javascript"),
        import("@shikijs/langs/json"),
        import("@shikijs/langs/markdown"),
        import("@shikijs/langs/powershell"),
        import("@shikijs/langs/python"),
        import("@shikijs/langs/sql"),
        import("@shikijs/langs/toml"),
        import("@shikijs/langs/typescript"),
        import("@shikijs/langs/yaml"),
      ]);

      return createHighlighterCore({
        themes: [cssVariablesTheme],
        langs: [
          bash.default,
          css.default,
          diff.default,
          html.default,
          javascript.default,
          json.default,
          markdown.default,
          powershell.default,
          python.default,
          sql.default,
          toml.default,
          typescript.default,
          yaml.default,
        ],
        engine: createJavaScriptRegexEngine({ forgiving: true }),
      });
    })().catch((err) => {
      highlighterPromise = null;
      throw err;
    });
  }
  return highlighterPromise;
}

export function escapeHtmlBasic(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Normalize a fenced code block language info string (e.g. "ts", "yml", "sh title=foo")
 * to a supported canonical language ID, or null if unsupported.
 */
export function normalizeLanguage(rawLang?: string): SupportedLang | null {
  if (!rawLang) return null;
  const token =
    rawLang
      .trim()
      .split(/[\s,{]/)[0]
      ?.toLowerCase() ?? "";
  if (!token) return null;
  return Object.hasOwn(LANG_ALIASES, token) ? (LANG_ALIASES[token] ?? null) : null;
}

/**
 * Infer a Shiki language from a relative or absolute file path.
 */
export function inferLanguageFromFilePath(filePath?: string): SupportedLang | null {
  if (!filePath) return null;
  const base = filePath.split(/[\\/]/).pop()?.toLowerCase() ?? "";
  if (!base) return null;
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx <= 0) return null;
  const ext = base.slice(dotIdx);
  return Object.hasOwn(EXT_TO_LANG, ext) ? (EXT_TO_LANG[ext] ?? null) : null;
}

/**
 * Infer a useful language for a single-line audit snippet extracted from a
 * Markdown file (e.g. `SKILL.md`), since running the full Markdown grammar on
 * a 1-line excerpt produces no syntax colors.
 */
function inferMarkdownSnippetLanguage(snippet: string): SupportedLang | null {
  const trimmed = snippet.trim();
  if (!trimmed) return null;
  const unwrapped = trimmed.replace(/^(?:[-*>]\s+)+/, "");
  if (
    /(?:^|[;&|]\s*)(?:curl|wget|sh|bash|zsh|eval|chmod|rm|sudo|npx|npm|pnpm|python3?|node|git|docker|nc|ncat|ssh|scp|cat|head|tail|base64)\b/.test(
      unwrapped,
    ) ||
    /\|\s*(?:sh|bash|zsh)\b/.test(unwrapped) ||
    /\$\([^)]+\)/.test(unwrapped) ||
    /\/dev\/tcp\//.test(unwrapped)
  ) {
    return "bash";
  }
  if (/^\s*\{.*\}\s*$/.test(unwrapped)) {
    return "json";
  }
  if (
    /^(?:name|description|license|compatibility|metadata|allowed-tools|disable-model-invocation|user-invocable|version|author|tags):\s+\S/.test(
      unwrapped,
    )
  ) {
    return "yaml";
  }
  return null;
}

/**
 * Highlight a multi-line code block with Shiki using the `skillctl-dark`
 * CSS-variables theme. Always returns safe, HTML-escaped output and bounds
 * per-line tokenization to prevent event-loop stalls.
 */
export async function highlightCodeBlock(code: string, rawLang?: string): Promise<string> {
  const lang = normalizeLanguage(rawLang);
  if (!lang || code.length > MAX_HIGHLIGHT_CHARS) {
    return `<pre class="shiki"><code>${escapeHtmlBasic(code)}</code></pre>`;
  }
  try {
    const hl = await getHighlighter();
    return hl.codeToHtml(code, {
      lang,
      theme: SHIKI_THEME_NAME,
      tokenizeMaxLineLength: MAX_TOKENIZE_LINE_LENGTH,
    });
  } catch {
    return `<pre class="shiki"><code>${escapeHtmlBasic(code)}</code></pre>`;
  }
}

/**
 * Highlight a short inline code snippet (such as an audit finding excerpt)
 * as safe inline HTML (`<code class="shiki-inline">...</code>`).
 *
 * Unknown/prose file types (e.g. `.txt`, `.rst`, `.prompt`) stay escaped
 * plaintext rather than being mis-colored as Bash; Markdown excerpts infer
 * shell/yaml/json when applicable.
 */
export async function highlightInlineSnippet(snippet: string, filePath?: string): Promise<string> {
  if (!snippet || snippet.length > 2048) {
    return `<code class="shiki-inline">${escapeHtmlBasic(snippet)}</code>`;
  }
  const fileLang = inferLanguageFromFilePath(filePath);
  const lang: SupportedLang | null =
    fileLang === "markdown" ? inferMarkdownSnippetLanguage(snippet) : fileLang;
  if (!lang) {
    return `<code class="shiki-inline">${escapeHtmlBasic(snippet)}</code>`;
  }
  try {
    const hl = await getHighlighter();
    const { tokens } = hl.codeToTokens(snippet, {
      lang,
      theme: SHIKI_THEME_NAME,
      tokenizeMaxLineLength: MAX_TOKENIZE_LINE_LENGTH,
    });
    const parts: string[] = [];
    for (let li = 0; li < tokens.length; li++) {
      if (li > 0) parts.push("\n");
      const line = tokens[li] ?? [];
      for (const tok of line) {
        const safeText = escapeHtmlBasic(tok.content);
        if (tok.color) {
          parts.push(`<span style="color:${escapeHtmlBasic(tok.color)}">${safeText}</span>`);
        } else {
          parts.push(safeText);
        }
      }
    }
    return `<code class="shiki-inline">${parts.join("")}</code>`;
  } catch {
    return `<code class="shiki-inline">${escapeHtmlBasic(snippet)}</code>`;
  }
}

function wrapCodeBlock(preHtml: string, label?: string): string {
  if (!label) {
    return `<div class="code-block-wrap">${preHtml}</div>`;
  }
  return `<div class="code-block-wrap"><div class="code-block-head"><span>${escapeHtmlBasic(label)}</span></div>${preHtml}</div>`;
}

function formatInlineSafeMarkdown(escaped: string): string {
  if (escaped.length > MAX_INLINE_FORMAT_LINE_LENGTH) {
    return escaped;
  }
  const placeholders: string[] = [];
  const stash = (html: string): string => {
    const idx = placeholders.push(html) - 1;
    return `\x00TOK${idx}\x00`;
  };
  const withCode = escaped.replace(/`([^`]+)`/g, (_, code: string) =>
    stash(`<code>${code}</code>`),
  );
  const withLinks = withCode.replace(
    /\[([^[\]]{1,500})\]\((https?:\/\/[^\s)<>\x00]{1,2048})\)/g,
    (_, label: string, url: string) =>
      `${stash(`<a href="${url}" target="_blank" rel="noreferrer noopener">`)}${label}</a>`,
  );
  const withBold = withLinks.replace(
    /\*\*([^*]+)\*\*/g,
    (_, inner: string) => `${stash("<strong>")}${inner}${stash("</strong>")}`,
  );
  const withItalic = withBold.replace(/\*([^\s*](?:[^*]{0,500}[^\s*])?)\*/g, "<em>$1</em>");
  return withItalic.replace(
    /\x00TOK(\d+)\x00/g,
    (_, idx: string) => placeholders[Number(idx)] ?? "",
  );
}

function splitMarkdownTableRow(line: string): string[] {
  const cells: string[] = [];
  let cur = "";
  let inCode = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === "\\" && !inCode && i + 1 < line.length && line[i + 1] === "|") {
      cur += "|";
      i++;
      continue;
    }
    if (ch === "`") {
      inCode = !inCode;
      cur += ch;
      continue;
    }
    if (ch === "|" && !inCode) {
      cells.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  if (cells.length > 0 && line.startsWith("|") && cells[0] === "") {
    cells.shift();
  }
  if (
    cells.length > 0 &&
    line.endsWith("|") &&
    !line.endsWith("\\|") &&
    cells[cells.length - 1] === ""
  ) {
    cells.pop();
  }
  return cells;
}

function parseTableSeparator(line: string): Array<"left" | "center" | "right" | null> | null {
  if (!line.includes("|")) return null;
  const cells = splitMarkdownTableRow(line);
  if (cells.length === 0) return null;
  const aligns: Array<"left" | "center" | "right" | null> = [];
  for (const cell of cells) {
    if (!/^:?-{1,}:?$/.test(cell)) return null;
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    if (left && right) aligns.push("center");
    else if (right) aligns.push("right");
    else if (left) aligns.push("left");
    else aligns.push(null);
  }
  return aligns;
}

/**
 * Strictly escape-first Markdown renderer with Shiki syntax highlighting for
 * YAML frontmatter and fenced code blocks. Non-Markdown files (including
 * unmapped code/text extensions under `references/`) are rendered as code blocks.
 *
 * Security invariants:
 * - Zero raw HTML execution from untrusted SKILL.md / references/ content.
 * - NUL bytes are replaced up front so placeholder tokens cannot collide.
 * - Only `http://` and `https://` links are converted to anchors with bounded regexes.
 * - Per-document and per-line highlighting budgets prevent event-loop stalls.
 */
export async function renderSafeMarkdownWithShiki(
  raw: string,
  filePath = "SKILL.md",
): Promise<string> {
  const normalized = String(raw ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/\x00/g, "\uFFFD");
  const fileLang = inferLanguageFromFilePath(filePath);
  if (fileLang !== "markdown") {
    const preHtml = await highlightCodeBlock(normalized, fileLang ?? undefined);
    return wrapCodeBlock(preHtml, fileLang ?? undefined);
  }

  let remainingHighlightBudget = MAX_DOCUMENT_HIGHLIGHT_CHARS;
  const highlightBounded = async (code: string, lang?: string): Promise<string> => {
    if (code.length > remainingHighlightBudget) {
      return `<pre class="shiki"><code>${escapeHtmlBasic(code)}</code></pre>`;
    }
    remainingHighlightBudget -= code.length;
    return highlightCodeBlock(code, lang);
  };

  const lines = normalized.split("\n");
  const out: string[] = [];
  let startIdx = 0;

  // Detect leading YAML frontmatter block (`---\n...\n---`)
  if (/^---\s*$/.test(lines[0] ?? "")) {
    let closeIdx = -1;
    for (let i = 1; i < Math.min(lines.length, 200); i++) {
      if (/^---\s*$/.test(lines[i] ?? "")) {
        closeIdx = i;
        break;
      }
    }
    if (closeIdx >= 1) {
      const fmBody = lines.slice(1, closeIdx).join("\n");
      if (fmBody.trim().length > 0) {
        const fmHtml = await highlightBounded(fmBody, "yaml");
        out.push(wrapCodeBlock(fmHtml, "frontmatter · yaml"));
      }
      startIdx = closeIdx + 1;
    }
  }

  let inFence = false;
  let fenceChar = "`";
  let fenceLen = 3;
  let fenceLang = "";
  let fenceBuf: string[] = [];
  let listTag: "ul" | "ol" | null = null;
  let inQuote = false;

  const flushList = () => {
    if (listTag) {
      out.push(`</${listTag}>`);
      listTag = null;
    }
  };

  const flushQuote = () => {
    if (inQuote) {
      out.push("</blockquote>");
      inQuote = false;
    }
  };

  const flushBlocks = () => {
    flushList();
    flushQuote();
  };

  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (!inFence) {
      const openMatch = /^ {0,3}(?:(`{3,})([^`]*)|(~{3,})(.*))$/s.exec(line);
      if (openMatch) {
        flushBlocks();
        inFence = true;
        if (openMatch[1]) {
          fenceChar = "`";
          fenceLen = openMatch[1].length;
          fenceLang = (openMatch[2] ?? "").trim();
        } else {
          fenceChar = "~";
          fenceLen = openMatch[3]!.length;
          fenceLang = (openMatch[4] ?? "").trim();
        }
        fenceBuf = [];
        continue;
      }
    } else {
      const closeRe = new RegExp(`^ {0,3}${fenceChar}{${fenceLen},}\\s*$`);
      if (closeRe.test(line)) {
        const label = normalizeLanguage(fenceLang) ?? (fenceLang.split(/\s+/)[0] || undefined);
        const preHtml = await highlightBounded(fenceBuf.join("\n"), fenceLang);
        out.push(wrapCodeBlock(preHtml, label));
        inFence = false;
        fenceLang = "";
        fenceBuf = [];
        continue;
      }
      fenceBuf.push(line);
      continue;
    }

    const trimmed = line.trim();
    if (!trimmed) {
      flushBlocks();
      continue;
    }

    // GFM pipe tables: header row + separator row + 0..N body rows
    if (trimmed.includes("|") && i + 1 < lines.length) {
      const nextTrimmed = (lines[i + 1] ?? "").trim();
      const aligns = parseTableSeparator(nextTrimmed);
      if (aligns !== null) {
        const headerCells = splitMarkdownTableRow(trimmed);
        if (headerCells.length > 0 && headerCells.length === aligns.length) {
          flushBlocks();
          const headHtml = headerCells
            .map((cell, col) => {
              const align = aligns[col];
              const styleAttr = align ? ` style="text-align:${align}"` : "";
              return `<th${styleAttr}>${formatInlineSafeMarkdown(escapeHtmlBasic(cell))}</th>`;
            })
            .join("");
          const bodyRows: string[] = [];
          let j = i + 2;
          while (j < lines.length) {
            const rowLine = lines[j] ?? "";
            const rowTrimmed = rowLine.trim();
            if (
              !rowTrimmed ||
              !rowTrimmed.includes("|") ||
              /^ {0,3}(?:`{3,}|~{3,})/.test(rowLine)
            ) {
              break;
            }
            const cells = splitMarkdownTableRow(rowTrimmed);
            const rowHtml = aligns
              .map((align, col) => {
                const styleAttr = align ? ` style="text-align:${align}"` : "";
                return `<td${styleAttr}>${formatInlineSafeMarkdown(escapeHtmlBasic(cells[col] ?? ""))}</td>`;
              })
              .join("");
            bodyRows.push(`<tr>${rowHtml}</tr>`);
            j++;
          }
          out.push(
            `<div class="md-table-wrap"><table><thead><tr>${headHtml}</tr></thead>` +
              (bodyRows.length > 0 ? `<tbody>${bodyRows.join("")}</tbody>` : "") +
              `</table></div>`,
          );
          i = j - 1;
          continue;
        }
      }
    }

    if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) {
      flushBlocks();
      out.push("<hr>");
      continue;
    }

    const bqMatch = /^>\s?(.*)$/s.exec(trimmed);
    if (bqMatch) {
      flushList();
      if (!inQuote) {
        out.push("<blockquote>");
        inQuote = true;
      }
      out.push(`<p>${formatInlineSafeMarkdown(escapeHtmlBasic(bqMatch[1]!))}</p>`);
      continue;
    }
    flushQuote();

    const hMatch = /^(#{1,4})\s+(.*)$/s.exec(trimmed);
    if (hMatch) {
      flushList();
      const lvl = hMatch[1]!.length;
      out.push(`<h${lvl}>${formatInlineSafeMarkdown(escapeHtmlBasic(hMatch[2]!))}</h${lvl}>`);
      continue;
    }
    const ulMatch = /^[-*]\s+(.*)$/s.exec(trimmed);
    if (ulMatch) {
      if (listTag !== "ul") {
        flushList();
        out.push("<ul>");
        listTag = "ul";
      }
      out.push(`<li>${formatInlineSafeMarkdown(escapeHtmlBasic(ulMatch[1]!))}</li>`);
      continue;
    }
    const olMatch = /^\d+\.\s+(.*)$/s.exec(trimmed);
    if (olMatch) {
      if (listTag !== "ol") {
        flushList();
        out.push("<ol>");
        listTag = "ol";
      }
      out.push(`<li>${formatInlineSafeMarkdown(escapeHtmlBasic(olMatch[1]!))}</li>`);
      continue;
    }
    flushList();
    out.push(`<p>${formatInlineSafeMarkdown(escapeHtmlBasic(trimmed))}</p>`);
  }

  if (inFence) {
    const label = normalizeLanguage(fenceLang) ?? (fenceLang.split(/\s+/)[0] || undefined);
    const preHtml = await highlightBounded(fenceBuf.join("\n"), fenceLang);
    out.push(wrapCodeBlock(preHtml, label));
  }
  flushBlocks();

  return out.join("\n");
}
