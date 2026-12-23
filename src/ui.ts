import pc from "picocolors";

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;]*m/g;
// eslint-disable-next-line no-control-regex
const TERMINAL_ESCAPE_RE =
  /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[PX^_][^\x1b]*(?:\x1b\\)?|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]|[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]|[\u{E0000}-\u{E007F}]/gu;

export function stripAnsi(str: string): string {
  return str.replace(ANSI_RE, "");
}

/**
 * Remove ANSI/OSC/CSI terminal escape sequences and control characters from
 * untrusted strings (e.g. remote SKILL.md descriptions or names) before display.
 */
export function sanitizeTerminalText(str: string): string {
  return str
    .replace(TERMINAL_ESCAPE_RE, "")
    .replace(/[\r\n\t\u2028\u2029]+/g, " ")
    .trim();
}

/**
 * Remove terminal escape sequences while preserving newlines (for multi-line diffs).
 */
export function sanitizeTerminalMultiline(str: string): string {
  return str.replace(TERMINAL_ESCAPE_RE, "");
}

function escapeGitHubData(str: string): string {
  return sanitizeTerminalText(str)
    .replace(/%/g, "%25")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A");
}

function escapeGitHubProperty(str: string): string {
  return escapeGitHubData(str)
    .replace(/:/g, "%3A")
    .replace(/,/g, "%2C");
}

/**
 * Format a sanitized GitHub Actions workflow annotation (`::error` / `::warning` / `::notice`)
 * with strict escaping of `%`, `\r`, `\n`, `:`, `,` and control/bidi characters to prevent
 * workflow-command injection from untrusted SKILL.md content or filenames.
 */
export function formatGitHubAnnotation(opts: {
  level: "error" | "warning" | "notice";
  title?: string;
  file?: string;
  line?: number;
  message: string;
}): string {
  const props: string[] = [];
  if (opts.file) {
    props.push(`file=${escapeGitHubProperty(opts.file)}`);
  }
  if (
    typeof opts.line === "number" &&
    Number.isInteger(opts.line) &&
    opts.line > 0
  ) {
    props.push(`line=${opts.line}`);
  }
  if (opts.title) {
    props.push(`title=${escapeGitHubProperty(opts.title)}`);
  }
  const propPart = props.length > 0 ? ` ${props.join(",")}` : "";
  return `::${opts.level}${propPart}::${escapeGitHubData(opts.message)}`;
}

export function visibleLength(str: string): number {
  return Array.from(stripAnsi(str)).length;
}

export function getTerminalWidth(): number {
  return Math.max(60, Math.min(process.stdout.columns || 100, 120));
}

export function truncate(text: string, maxLen: number): string {
  if (maxLen <= 1) return "";
  const chars = Array.from(text);
  if (chars.length <= maxLen) return text;
  return chars.slice(0, maxLen - 1).join("").trimEnd() + "…";
}

export function padEndVisible(str: string, targetLen: number): string {
  const diff = targetLen - visibleLength(str);
  return diff > 0 ? str + " ".repeat(diff) : str;
}

export const icons = {
  brand: pc.cyan("◆"),
  ok: pc.green("✓"),
  warn: pc.yellow("▲"),
  err: pc.red("✕"),
  bullet: pc.dim("•"),
  arrow: pc.dim("→"),
};

export function badge(
  text: string,
  color: "cyan" | "green" | "blue" | "magenta" | "yellow" | "red" | "dim",
): string {
  const label = ` ${text} `;
  switch (color) {
    case "cyan":
      return pc.bgCyan(pc.black(label));
    case "green":
      return pc.bgGreen(pc.black(label));
    case "blue":
      return pc.bgBlue(pc.white(label));
    case "magenta":
      return pc.bgMagenta(pc.white(label));
    case "yellow":
      return pc.bgYellow(pc.black(label));
    case "red":
      return pc.bgRed(pc.white(label));
    case "dim":
      return pc.dim(`[${text}]`);
  }
}

export function sectionHeader(title: string, subtitle?: string): string {
  const sub = subtitle ? ` ${pc.dim(subtitle)}` : "";
  return `\n${icons.brand} ${pc.bold(title)}${sub}`;
}

function wrapText(text: string, maxWidth: number): string[] {
  if (maxWidth <= 0 || visibleLength(text) <= maxWidth || text.includes("\x1b[")) {
    return [text];
  }
  const words = text.split(/\s+/);
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    const wordChars = Array.from(word);
    if (wordChars.length > maxWidth) {
      if (current) {
        lines.push(current);
        current = "";
      }
      for (let i = 0; i < wordChars.length; i += maxWidth) {
        const chunk = wordChars.slice(i, i + maxWidth).join("");
        if (i + maxWidth < wordChars.length) {
          lines.push(chunk);
        } else {
          current = chunk;
        }
      }
      continue;
    }
    const currentLen = Array.from(current).length;
    if (!current) {
      current = word;
    } else if (currentLen + 1 + wordChars.length <= maxWidth) {
      current += " " + word;
    } else {
      lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines;
}

export function renderCard(title: string, rows: Array<[string, string]>): string {
  const labelWidth = Math.max(...rows.map(([k]) => visibleLength(k)), 10);
  const maxInner = getTerminalWidth() - 4;
  const maxValueWidth = Math.max(24, maxInner - labelWidth - 2);
  const displayTitle = truncate(title, Math.max(10, maxInner - 4));

  const contentLines: string[] = [];
  for (const [label, value] of rows) {
    const wrapped = wrapText(value, maxValueWidth);
    wrapped.forEach((line, idx) => {
      const prefix =
        idx === 0
          ? pc.dim(padEndVisible(label, labelWidth))
          : " ".repeat(labelWidth);
      contentLines.push(`${prefix}  ${line}`);
    });
  }

  const maxContentWidth = Math.max(
    visibleLength(displayTitle) + 2,
    ...contentLines.map((l) => visibleLength(l)),
  );
  const innerWidth = Math.min(Math.max(maxContentWidth, 44), maxInner);

  const titlePart = ` ${pc.bold(pc.cyan(displayTitle))} `;
  const topFill = Math.max(
    1,
    innerWidth + 2 - visibleLength(titlePart) - 1,
  );
  const top = `${pc.dim("╭─")}${titlePart}${pc.dim("─".repeat(topFill) + "╮")}`;
  const bottom = pc.dim(`╰${"─".repeat(innerWidth + 2)}╯`);

  const body = contentLines.map((line) => {
    const padded = padEndVisible(line, innerWidth);
    return `${pc.dim("│")} ${padded} ${pc.dim("│")}`;
  });

  return [top, ...body, bottom].join("\n");
}

export function formatSkillRow(opts: {
  name: string;
  nameWidth: number;
  badges?: string[];
  description?: string;
}): string {
  const termWidth = getTerminalWidth();
  const safeName = sanitizeTerminalText(opts.name);
  const paddedName = padEndVisible(pc.bold(safeName), opts.nameWidth);
  const badgeStr =
    opts.badges && opts.badges.length > 0 ? ` ${opts.badges.join(" ")}` : "";
  const prefix = `  ${icons.bullet} ${paddedName}${badgeStr}`;

  if (!opts.description) return prefix;

  const safeDesc = sanitizeTerminalText(opts.description);
  if (!safeDesc) return prefix;

  const remaining = termWidth - visibleLength(prefix) - 3;
  if (remaining < 16) return prefix;

  return `${prefix}  ${pc.dim(truncate(safeDesc, remaining))}`;
}

/**
 * True when both stdout and stdin are attached to an interactive terminal and not running in CI.
 */
export function isInteractiveTty(): boolean {
  return Boolean(process.stdout.isTTY && process.stdin.isTTY) && !process.env.CI;
}
