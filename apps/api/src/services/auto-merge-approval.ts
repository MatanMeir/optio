import path from "node:path";
import { eq } from "drizzle-orm";
import {
  TaskState,
  type GitPlatform,
  type PullRequest,
  type PullRequestFile,
  type RepoIdentifier,
} from "@optio/shared";
import { db } from "../db/client.js";
import { tasks } from "../db/schema.js";
import * as taskService from "./task-service.js";
import { createGitPlatform } from "./git-platform/index.js";
import { latestReview } from "./review-follow-up.js";
import { clip } from "./text-limits.js";

interface AutoMergePolicy {
  paths: string[];
  exclude: string[];
  maxFiles: number;
  maxLines: number;
}

function readPolicy(): AutoMergePolicy | null {
  try {
    const policy = JSON.parse(process.env.OPTIO_AUTO_MERGE_POLICY ?? "");
    const valid =
      Array.isArray(policy.paths) &&
      Array.isArray(policy.exclude) &&
      Number.isInteger(policy.maxFiles) &&
      Number.isInteger(policy.maxLines);
    return valid ? policy : null;
  } catch {
    return null;
  }
}

function outsidePolicy(files: PullRequestFile[], policy: AutoMergePolicy): string | null {
  if (files.length === 0 || files.length > policy.maxFiles) return "file_count";
  if (files.reduce((sum, f) => sum + f.changes, 0) > policy.maxLines) return "line_count";
  const matches = (file: string, globs: string[]) =>
    globs.some((glob) => path.posix.matchesGlob(file, glob));
  const outside = files
    .flatMap((f) => (f.previousPath ? [f.path, f.previousPath] : [f.path]))
    .find((file) => !matches(file, policy.paths) || matches(file, policy.exclude));
  return outside ? `path:${outside}` : null;
}

const skip = (why: string) => ({ status: "skipped" as const, reason: `auto_merge_${why}` });

/**
 * Approves the PR's head as the approver user, with GitHub auto-merge on, so
 * GitHub merges it once the branch rules are met. Each head is approved once.
 */
export async function approveForAutoMerge(
  taskId: string,
  platform: GitPlatform,
  ri: RepoIdentifier,
  pr: PullRequest,
  approverToken: string,
): Promise<{ status: "applied" | "skipped"; reason: string }> {
  const policy = readPolicy();
  if (!policy || !platform.listPullRequestFiles || !platform.enableAutoMerge) {
    return skip("no_policy");
  }
  const task = await taskService.getTask(taskId);
  const metadata = (task?.metadata ?? {}) as { autoMergeApprovedSha?: string };
  if (metadata.autoMergeApprovedSha === pr.headSha) return skip("approved");

  const review = await latestReview(taskId);
  const verdict = review?.verdict;
  if (review?.state !== TaskState.COMPLETED || !verdict) return skip("no_review");
  if (review.reviewedSha !== pr.headSha) return skip("review_not_on_head");
  if (verdict.findings !== 0 || !/^\W*Looks good\b/i.test(verdict.summary ?? "")) {
    return skip("review_findings");
  }
  if (verdict.uiOnly !== true) return skip("not_ui_only");

  const files = await platform.listPullRequestFiles(ri, pr.number);
  const outside = outsidePolicy(files, policy);
  if (outside) return skip(outside);

  if (!pr.autoMerge) await platform.enableAutoMerge(ri, pr.number, "squash", pr.headSha);
  const lines = files.reduce((sum, f) => sum + f.changes, 0);
  await createGitPlatform("github", approverToken).submitReview(ri, pr.number, {
    event: "APPROVE",
    body: `**Optio auto-merge.** Optio's review found nothing and judged this UI-only: ${clip(verdict.uiOnlyReason ?? "", 300)}\n\n${files.length} files, ${lines} lines, CI passing.`,
    commitId: pr.headSha,
  });
  await db
    .update(tasks)
    .set({ metadata: { ...metadata, autoMergeApprovedSha: pr.headSha } })
    .where(eq(tasks.id, taskId));
  return { status: "applied", reason: "auto_merge_approved" };
}
