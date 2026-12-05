import type { DiffFile } from "../git.ts";
import type { Finding } from "../report.ts";

/**
 * Mermaid handling: generate the deterministic fallback diagram and sanitise
 * model-supplied diagrams so GitHub's renderer can parse them.
 */

export function diagramFor(
  files: readonly DiffFile[],
  findings: readonly Finding[],
  skipped: number,
): string {
  const lines = ["flowchart LR"];
  if (files.length === 0) {
    lines.push(`  N["${skipped} skipped"] --> T["tools"]`);
  } else {
    files.slice(0, 8).forEach((file, index) => {
      lines.push(`  F${index}["${mermaidLabel(file.path)}"] --> T["tools"]`);
    });
  }
  const noun = findings.length === 1 ? "finding" : "findings";
  lines.push(`  T --> R["${findings.length} ${noun}"]`);
  return lines.join("\n");
}

function mermaidLabel(value: string): string {
  return value.replace(/["\\]/g, "");
}

export function sanitiseDiagram(value: string): string | undefined {
  let diagram = value.trim();
  diagram = diagram.replace(/^```(?:mermaid)?\s*/i, "").replace(/```\s*$/i, "").trim();
  if (diagram === "" || diagram.includes("```")) return undefined;
  const keyword = diagramKeyword(diagram);
  if (
    keyword === undefined ||
    !/^(?:flowchart|graph|sequenceDiagram|stateDiagram(?:-v2)?|erDiagram|classDiagram|journey|gantt|pie|mindmap|timeline)$/.test(
      keyword,
    )
  ) {
    return undefined;
  }
  return sanitiseMermaidLabels(diagram);
}

/**
 * Mermaid flowchart labels are not JavaScript: an unquoted `A[add(left, right)]`
 * is a parse error (`(` starts a round node). Walk the labels with a balanced
 * scanner (array subscripts, quoted pipes, nested brackets) and quote each one.
 * Sequence and other diagram types are left alone.
 */
export function sanitiseMermaidLabels(diagram: string): string {
  const keyword = diagramKeyword(diagram);
  if (keyword !== "flowchart" && keyword !== "graph") return diagram;

  return diagramLines(diagram)
    .map(({ line, kind }) => {
      if (kind !== "code") return line;
      const trimmed = line.trimStart();
      if (/^(?:style\b|classDef\b|linkStyle\b|click\b|subgraph\b|end\b|direction\b)/.test(trimmed)) {
        return line;
      }
      return quoteFlowchartLabels(line);
    })
    .join("\n");
}

type DiagramLineKind = "front" | "comment" | "code";

/** Split a diagram into front-matter, comment and code lines once. */
function diagramLines(diagram: string): Array<{ line: string; kind: DiagramLineKind }> {
  let inFrontMatter = false;
  let frontMatterClosed = false;
  let seenContent = false;

  return diagram.split("\n").map((line) => {
    const trimmed = line.trim();
    if (!seenContent && !inFrontMatter && !frontMatterClosed && trimmed === "---") {
      inFrontMatter = true;
      return { line, kind: "front" };
    }
    if (inFrontMatter) {
      if (trimmed === "---") {
        inFrontMatter = false;
        frontMatterClosed = true;
      }
      return { line, kind: "front" };
    }
    if (trimmed.startsWith("%%")) return { line, kind: "comment" };
    if (trimmed !== "") seenContent = true;
    return { line, kind: "code" };
  });
}

const MERMAID_SHAPES: ReadonlyArray<readonly [string, string]> = [
  ["((", "))"],
  ["[[", "]]"],
  ["{{", "}}"],
  ["([", "])"],
  ["[/", "/]"],
];

function quoteFlowchartLabels(line: string): string {
  let out = "";
  let index = 0;
  while (index < line.length) {
    const char = line[index] ?? "";
    if (char === '"') {
      const close = line.indexOf('"', index + 1);
      if (close < 0) {
        out += line.slice(index);
        break;
      }
      out += line.slice(index, close + 1);
      index = close + 1;
      continue;
    }

    if (char === "|") {
      const close = line.indexOf("|", index + 1);
      if (close >= 0) {
        out += `|${quoteMermaidLabel(line.slice(index + 1, close))}|`;
        index = close + 1;
        continue;
      }
    }

    const shape = MERMAID_SHAPES.find(([open]) => line.startsWith(open, index));
    if (shape !== undefined) {
      const [open, close] = shape;
      const closeIndex = findShapeClose(line, index, open, close);
      if (closeIndex >= 0) {
        out += `${open}${quoteMermaidLabel(line.slice(index + open.length, closeIndex))}${close}`;
        index = closeIndex + close.length;
        continue;
      }
    }

    if (char === "[" || char === "{" || char === "(") {
      const closer = char === "[" ? "]" : char === "{" ? "}" : ")";
      let depth = 0;
      let cursor = index;
      let inQuote = false;
      for (; cursor < line.length; cursor += 1) {
        const current = line[cursor] ?? "";
        if (current === '"') inQuote = !inQuote;
        if (inQuote) continue;
        if (current === char) depth += 1;
        else if (current === closer) {
          depth -= 1;
          if (depth === 0) break;
        }
      }
      if (cursor < line.length) {
        out += `${char}${quoteMermaidLabel(line.slice(index + 1, cursor))}${closer}`;
        index = cursor + 1;
        continue;
      }
    }

    out += char;
    index += 1;
  }
  return out;
}

function diagramKeyword(diagram: string): string | undefined {
  const first = diagramLines(diagram).find(({ kind }) => kind === "code");
  return first?.line.trim().split(/\s+/)[0];
}

function findShapeClose(line: string, start: number, open: string, close: string): number {
  let depth = 1;
  let index = start + open.length;
  while (index < line.length) {
    if (line.startsWith(open, index)) {
      depth += 1;
      index += open.length;
      continue;
    }
    if (line.startsWith(close, index)) {
      depth -= 1;
      if (depth === 0) return index;
      index += close.length;
      continue;
    }
    index += 1;
  }
  return -1;
}

function quoteMermaidLabel(label: string): string {
  const trimmed = label.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) return trimmed;
  return `"${trimmed.replace(/"/g, "'")}"`;
}
