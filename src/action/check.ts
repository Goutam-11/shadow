import {
  CHECK_RUN_NAME,
  GitHubError,
  type CheckAnnotation,
  type GitHubClient,
  type Logger,
  type PullRequestFile,
} from "../github.ts";
import type { ReviewReport } from "../report.ts";
import type { ReviewDiagnostics } from "../review.ts";
import { messageOf, truncate } from "./helpers.ts";

export function decideConclusion(input: {
  report: ReviewReport;
  diagnostics: ReviewDiagnostics;
  inlineAttempted: number;
  inlineFailures: number;
}): { conclusion: "success" | "failure"; title: string; summary: string } {
  const counts = input.report.summary.counts;
  const crashed = input.diagnostics.attempted
    .filter((outcome) => outcome.status === "failed")
    .map((outcome) => outcome.name);

  if (input.diagnostics.allAttemptedFailed) {
    return {
      conclusion: "failure",
      title: "shadow: tools crashed",
      summary: `Every enabled tool crashed (${crashed.join(", ")}); nothing was machine-validated.`,
    };
  }
  if (counts.blocker > 0) {
    return {
      conclusion: "failure",
      title: `shadow: ${counts.blocker} blocker${counts.blocker === 1 ? "" : "s"}`,
      summary: input.report.summary.oneLine,
    };
  }
  if (input.inlineAttempted > 0 && input.inlineFailures === input.inlineAttempted) {
    return {
      conclusion: "failure",
      title: "shadow: posting failed",
      summary: `All ${input.inlineAttempted} inline comments failed to post; the findings are listed in the walkthrough.`,
    };
  }
  const found = (["blocker", "major", "minor", "nit"] as const)
    .filter((severity) => counts[severity] > 0)
    .map((severity) => `${counts[severity]} ${severity}${counts[severity] === 1 ? "" : "s"}`)
    .join(" · ");
  return {
    conclusion: "success",
    title: `shadow: ${found || "clean"}`,
    summary: input.report.summary.oneLine,
  };
}

export async function loadAnnotations(
  client: GitHubClient,
  owner: string,
  repo: string,
  number: number,
  report: ReviewReport,
  log: Logger,
): Promise<CheckAnnotation[]> {
  let files: PullRequestFile[];
  try {
    files = await client.listPullRequestFiles(owner, repo, number);
  } catch (error) {
    log(`could not list PR files; skipping annotations: ${messageOf(error)}`);
    return [];
  }
  const headPaths = new Set(
    files.filter((file) => file.status !== "removed").map((file) => file.path),
  );
  return report.findings
    // A carried finding whose prior comment no longer maps to a line has only
    // a placeholder line; do not put a misleading annotation on line 1.
    .filter(
      (finding) => finding.carried !== "anchor-unknown" && headPaths.has(finding.path),
    )
    .map((finding) => {
      const level =
        finding.severity === "blocker" || finding.severity === "major"
          ? "failure"
          : finding.severity === "minor"
            ? "warning"
            : "notice";
      return {
        path: finding.path,
        startLine: finding.startLine ?? finding.line,
        endLine: finding.line,
        annotationLevel: level,
        title: finding.title,
        message: finding.body,
      } satisfies CheckAnnotation;
    });
}

type Conclusion = "success" | "failure";

interface CheckReporterInput {
  conclusion: Conclusion;
  title: string;
  summary: string;
  annotations: readonly CheckAnnotation[];
}

/** One check run per head SHA; never a second in-progress run (issue #6). */
export class CheckReporter {
  private constructor(
    private readonly client: GitHubClient,
    private readonly owner: string,
    private readonly repo: string,
    private readonly headSha: string,
    private readonly mode: "checks" | "status",
    private readonly checkRunId: number | undefined,
    private readonly log: Logger,
  ) {}

  static async open(
    client: GitHubClient,
    owner: string,
    repo: string,
    headSha: string,
    log: Logger,
  ): Promise<CheckReporter> {
    try {
      const existing = (await client.listCheckRuns(owner, repo, headSha))
        .filter((run) => run.name === CHECK_RUN_NAME)
        .sort((left, right) => right.id - left.id)[0];

      if (existing !== undefined) {
        try {
          await client.updateCheckRun(owner, repo, existing.id, {
            status: "in_progress",
            startedAt: new Date().toISOString(),
            output: { title: "shadow: reviewing", summary: "The review started." },
          });
        } catch (error) {
          // A completed run cannot always go back to in_progress; completing it
          // later is still correct, and recreating it would leave two runs.
          log(`could not mark check run ${existing.id} in progress: ${messageOf(error)}`);
        }
        return new CheckReporter(client, owner, repo, headSha, "checks", existing.id, log);
      }

      const created = await client.createCheckRun(owner, repo, {
        name: CHECK_RUN_NAME,
        headSha,
        status: "in_progress",
        startedAt: new Date().toISOString(),
        output: { title: "shadow: reviewing", summary: "The review started." },
      });
      return new CheckReporter(client, owner, repo, headSha, "checks", created.id, log);
    } catch (error) {
      if (error instanceof GitHubError && error.isChecksUnavailable) {
        log(`checks API unavailable (${error.status}); falling back to a commit status`);
        await client.createCommitStatus(owner, repo, headSha, {
          state: "pending",
          context: CHECK_RUN_NAME,
          description: "shadow review started",
        });
        return new CheckReporter(client, owner, repo, headSha, "status", undefined, log);
      }
      throw error;
    }
  }

  async complete(input: CheckReporterInput): Promise<void> {
    if (this.mode === "status") {
      await this.client.createCommitStatus(this.owner, this.repo, this.headSha, {
        state: input.conclusion,
        context: CHECK_RUN_NAME,
        description: truncate(`${input.title}: ${input.summary}`, 140),
      });
      return;
    }
    if (this.checkRunId === undefined) return;

    for (let index = 0; index < input.annotations.length; index += 50) {
      const chunk = input.annotations.slice(index, index + 50);
      try {
        await this.client.updateCheckRun(this.owner, this.repo, this.checkRunId, {
          status: "in_progress",
          output: { title: "shadow: findings", summary: "Adding annotations.", annotations: chunk },
        });
      } catch (error) {
        this.log(`annotation chunk failed: ${messageOf(error)}`);
        break;
      }
    }

    await this.client.updateCheckRun(this.owner, this.repo, this.checkRunId, {
      status: "completed",
      conclusion: input.conclusion,
      completedAt: new Date().toISOString(),
      output: {
        title: input.title,
        summary: input.summary,
        ...(input.annotations.length === 0
          ? {}
          : { text: `${input.annotations.length} annotation(s) attached.` }),
      },
    });
  }
}
