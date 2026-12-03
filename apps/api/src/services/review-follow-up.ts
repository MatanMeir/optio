import { and, asc, eq } from "drizzle-orm";
import { TaskState, parseIntEnv, parsePrUrl } from "@optio/shared";
import { db } from "../db/client.js";
import { tasks } from "../db/schema.js";
import * as taskService from "./task-service.js";
import { getGitPlatformForRepo } from "./git-token-service.js";
import { extractVerdictJson } from "./pr-review-service.js";
import { TEXT_LIMITS, clip } from "./text-limits.js";
import { logger } from "../logger.js";

const MAX_REVIEW_FIX_ROUNDS = parseIntEnv("OPTIO_REVIEW_FIX_ROUNDS", 2);

interface ReviewVerdict {
  verdict: string;
  summary?: string;
  findings?: number;
  uiOnly?: boolean;
  uiOnlyReason?: string;
  fileComments?: { path?: string; line?: number; side?: string; body?: string }[];
}

type Task = NonNullable<Awaited<ReturnType<typeof taskService.getTask>>>;

const verdictOf = (task: { metadata: unknown }) =>
  (task.metadata as { reviewVerdict?: ReviewVerdict } | null)?.reviewVerdict;

const requestsChanges = (task: { metadata: unknown }) =>
  verdictOf(task)?.verdict === "request_changes";

/** Keeps the verdict a review subtask wrote to its draft file on the subtask. */
export async function recordReviewVerdict(reviewTaskId: string, draftFile: string): Promise<void> {
  const parsed = extractVerdictJson(draftFile);
  if (!parsed?.verdict) return;
  const task = await taskService.getTask(reviewTaskId);
  if (!task) return;
  await db
    .update(tasks)
    .set({ metadata: { ...(task.metadata ?? {}), reviewVerdict: parsed } })
    .where(eq(tasks.id, reviewTaskId));
}

function reviewsOf(parentTaskId: string) {
  return db
    .select()
    .from(tasks)
    .where(and(eq(tasks.parentTaskId, parentTaskId), eq(tasks.taskType, "review")))
    .orderBy(asc(tasks.createdAt));
}

/** The task's latest review: its state, the PR head it was launched on, and its verdict. */
export async function latestReview(taskId: string) {
  const latest = (await reviewsOf(taskId)).at(-1);
  if (!latest) return null;
  return {
    state: latest.state,
    reviewedSha: (latest.metadata as { reviewedSha?: string } | null)?.reviewedSha,
    verdict: verdictOf(latest),
  };
}

function findingLines(verdict: ReviewVerdict): string[] {
  return (verdict.fileComments ?? [])
    .filter((c) => c.path && c.body)
    .map((c) => `- ${c.path}${c.line ? `:${c.line}` : ""}: ${c.body}`);
}

const platformFor = (parent: Task) =>
  getGitPlatformForRepo(parent.repoUrl, {
    workspaceId: parent.workspaceId,
    userId: parent.ownerUserId ?? undefined,
    server: !parent.ownerUserId,
  });

const passesReview = (verdict: ReviewVerdict) =>
  /^\W*(Looks good|Minor issues)\b/i.test(verdict.summary ?? "");

async function requestPassReviewers(parent: Task, prNumber: number) {
  const reviewers = (process.env.OPTIO_REVIEW_PASS_REVIEWERS ?? "")
    .split(",")
    .map((r) => r.trim())
    .filter(Boolean);
  if (reviewers.length === 0) return;
  const { platform, ri } = await platformFor(parent);
  await platform.requestReviewers?.(ri, prNumber, reviewers);
}

async function postReview(parent: Task, prNumber: number, verdict: ReviewVerdict) {
  const { platform, ri } = await platformFor(parent);
  const body = `**Optio review: ${verdict.verdict.replace("_", " ")}**\n\n${clip(verdict.summary ?? "", TEXT_LIMITS.reviewSummary)}`;
  const comments = (verdict.fileComments ?? [])
    .flatMap((c) =>
      c.path && c.body
        ? [
            {
              path: c.path,
              body: clip(c.body, TEXT_LIMITS.reviewComment),
              ...(c.line ? { line: c.line } : {}),
              ...(c.side ? { side: c.side } : {}),
            },
          ]
        : [],
    )
    .slice(0, TEXT_LIMITS.reviewComments);
  try {
    await platform.submitReview(ri, prNumber, {
      event: "COMMENT",
      body,
      comments: comments.length > 0 ? comments : undefined,
    });
  } catch (err) {
    if (comments.length === 0) throw err;
    // A line outside the diff rejects the whole review: post the findings in its body.
    await platform.submitReview(ri, prNumber, {
      event: "COMMENT",
      body: [body, ...findingLines({ ...verdict, fileComments: comments })].join("\n"),
    });
  }
}

/**
 * After a review subtask: posts its findings on the PR as a comment. A passing
 * review (Looks good / Minor issues) requests OPTIO_REVIEW_PASS_REVIEWERS; one
 * that asks for changes resumes the coding task with them, up to
 * OPTIO_REVIEW_FIX_ROUNDS times. A review without a verdict file (the
 * default review prompt submits its own review) is left alone.
 */
export async function followUpReview(reviewTaskId: string): Promise<void> {
  const review = await taskService.getTask(reviewTaskId);
  const verdict = review ? verdictOf(review) : undefined;
  if (!review?.parentTaskId || !verdict) return;
  const parent = await taskService.getTask(review.parentTaskId);
  const pr = parent?.prUrl ? parsePrUrl(parent.prUrl) : null;
  if (!parent || !pr || parent.state !== TaskState.PR_OPENED) return;

  await postReview(parent, pr.prNumber, verdict).catch((err) =>
    logger.warn({ err, taskId: parent.id }, "Failed to post the review on the PR"),
  );
  if (passesReview(verdict)) {
    await requestPassReviewers(parent, pr.prNumber).catch((err) =>
      logger.warn({ err, taskId: parent.id }, "Failed to request reviewers on the PR"),
    );
  }

  if (verdict.verdict !== "request_changes") return;
  if ((await reviewsOf(parent.id)).length > MAX_REVIEW_FIX_ROUNDS) return;

  const { buildResumeContext } = await import("./reconcile-executor.js");
  const { prompt, trigger, jobSuffix } = buildResumeContext("review", {
    prLabel: "PR",
    reviewComments: [verdict.summary ?? "", ...findingLines(verdict)].filter(Boolean).join("\n"),
  });
  await taskService.transitionTask(
    parent.id,
    TaskState.NEEDS_ATTENTION,
    trigger,
    prompt.slice(0, 200),
  );
  await taskService.transitionTask(parent.id, TaskState.QUEUED, `auto_resume_${jobSuffix}`);
  const { taskQueue } = await import("../workers/task-worker.js");
  await taskQueue.add(
    "process-task",
    {
      taskId: parent.id,
      resumeSessionId: parent.sessionId ?? undefined,
      resumePrompt: prompt,
      restartFromBranch: true,
    },
    { jobId: `${parent.id}-${jobSuffix}-${Date.now()}` },
  );
}

/** After a coding run: reviews again when the latest review asked for changes. */
export async function reviewAgainAfterFix(taskId: string): Promise<void> {
  const reviews = await reviewsOf(taskId);
  const latest = reviews.at(-1);
  if (!latest || !requestsChanges(latest) || reviews.length > MAX_REVIEW_FIX_ROUNDS) return;
  const { launchReview } = await import("./review-service.js");
  await launchReview(taskId);
}
