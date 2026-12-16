import type { Finding, ReviewReport } from "./types.ts";

/**
 * A literal `@user` in model prose can notify someone when GitHub renders it.
 * Insert a zero-width space after the `@` so it stays readable but stops being
 * a mention. Fenced and inline code are left byte-for-byte alone: mentions in
 * code do not notify, and rewriting code would corrupt diffs or suggestions.
 */
export function neutraliseMentions(value: string): string {
  if (!value.includes("@")) return value;
  const lines = value.split("\n");
  const rendered: string[] = [];
  let fence: { char: string; length: number } | undefined;

  for (const line of lines) {
    if (fence !== undefined) {
      rendered.push(line);
      const closing = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)?.[1];
      if (
        closing !== undefined &&
        closing[0] === fence.char &&
        closing.length >= fence.length
      ) {
        fence = undefined;
      }
      continue;
    }
    const opening = openingFence(line);
    if (opening !== undefined) {
      rendered.push(line);
      fence = opening;
      continue;
    }
    rendered.push(neutraliseInline(line));
  }
  return rendered.join("\n");
}

function openingFence(line: string): { char: string; length: number } | undefined {
  // CommonMark allows up to three spaces before a fence; four is an indented
  // code line and must not swallow the prose that follows it.
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (match === null) return undefined;
  const marker = match[1] ?? "";
  const info = match[2] ?? "";
  // CommonMark forbids backticks in a backtick fence's info string; a line
  // like ```foo``` and @user is an inline code span followed by prose.
  if (marker[0] === "`" && info.includes("`")) return undefined;
  return { char: marker[0] ?? "`", length: marker.length };
}

function neutraliseInline(line: string): string {
  if (!line.includes("@")) return line;
  if (!line.includes("`")) return neutraliseProse(line);

  let output = "";
  let index = 0;
  while (index < line.length) {
    const start = line.indexOf("`", index);
    if (start < 0) {
      output += neutraliseProse(line.slice(index));
      break;
    }
    output += neutraliseProse(line.slice(index, start));

    let runEnd = start;
    while (line[runEnd] === "`") runEnd += 1;
    const runLength = runEnd - start;

    let search = runEnd;
    let close = -1;
    while (search < line.length) {
      const next = line.indexOf("`", search);
      if (next < 0) break;
      let nextEnd = next;
      while (line[nextEnd] === "`") nextEnd += 1;
      if (nextEnd - next === runLength) {
        close = next;
        break;
      }
      search = nextEnd;
    }

    if (close < 0) {
      output += line.slice(start, runEnd);
      index = runEnd;
      continue;
    }
    output += line.slice(start, close + runLength);
    index = close + runLength;
  }
  return output;
}

function neutraliseProse(value: string): string {
  return value.replace(/@(?=[A-Za-z0-9_-])/g, "@\u200B");
}

/** A finding's prose is untrusted; its suggestion replacement is code and stays exact. */
export function neutraliseFindingMentions(finding: Finding): Finding {
  return {
    ...finding,
    title: neutraliseMentions(finding.title),
    body: neutraliseMentions(finding.body),
    evidence: neutraliseMentions(finding.evidence),
  };
}

/** Defensive copy for report serialisers, including JSON output and check data. */
export function neutraliseReportMentions(report: ReviewReport): ReviewReport {
  const walkthrough = report.walkthrough;
  return {
    ...report,
    summary: {
      ...report.summary,
      oneLine: neutraliseMentions(report.summary.oneLine),
    },
    walkthrough: {
      ...walkthrough,
      files: walkthrough.files.map((file) => ({
        ...file,
        purpose: neutraliseMentions(file.purpose),
      })),
      risks: walkthrough.risks.map((risk) => neutraliseMentions(risk)),
      ...(walkthrough.assessment === undefined
        ? {}
        : { assessment: walkthrough.assessment.map((note) => neutraliseMentions(note)) }),
    },
    findings: report.findings.map(neutraliseFindingMentions),
    ...(report.verification === undefined
      ? {}
      : {
          verification: {
            ...report.verification,
            verdicts: report.verification.verdicts.map((verdict) => ({
              ...verdict,
              reason: neutraliseMentions(verdict.reason),
            })),
            dropped: report.verification.dropped.map((dropped) => ({
              ...dropped,
              title: neutraliseMentions(dropped.title),
              reason: neutraliseMentions(dropped.reason),
            })),
          },
        }),
    ...(report.error === undefined
      ? {}
      : { error: { ...report.error, message: neutraliseMentions(report.error.message) } }),
  };
}
