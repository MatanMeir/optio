import { describe, it, expect, vi, beforeEach } from "vitest";
import type { InlineComment, IssueComment, Review } from "@optio/shared";

const metadataPatches: Record<string, unknown>[] = [];

vi.mock("drizzle-orm", () => ({
  eq: () => null,
  sql: (_strings: TemplateStringsArray, ...values: unknown[]) => ({ values }),
}));

vi.mock("../db/client.js", () => ({
  db: {
    update: () => ({
      set: (values: { metadata: { values: unknown[] } }) => ({
        where: async () => {
          metadataPatches.push(JSON.parse(values.metadata.values[1] as string));
        },
      }),
    }),
  },
}));

vi.mock("../db/schema.js", () => ({ tasks: { id: "id", metadata: "metadata" } }));

const getTask = vi.fn();
const transitionTask = vi.fn();
vi.mock("./task-service.js", () => ({
  getTask: (...a: unknown[]) => getTask(...a),
  transitionTask: (...a: unknown[]) => transitionTask(...a),
}));

const platform = {
  getInlineComments: vi.fn(),
  getIssueComments: vi.fn(),
  createIssueComment: vi.fn(),
  replyToInlineComment: vi.fn(),
};
vi.mock("./git-token-service.js", () => ({
  getGitPlatformForRepo: async () => ({ platform, ri: { repo: "r" } }),
}));

vi.mock("./ticket-sync-service.js", () => ({
  OPTIO_COMMENT: "🤖 **Optio**",
  redactSecrets: (s: string) => s.replace(/github_pat_\w+/g, "[redacted]"),
}));

const queueAdd = vi.fn();
vi.mock("../workers/task-worker.js", () => ({
  taskQueue: { add: (...a: unknown[]) => queueAdd(...a) },
}));

vi.mock("../logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn() } }));

import { fixReviewComments, newFeedback, postReviewReplies } from "./review-comment-fixes.js";

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

const optioReview: Review = {
  id: 1,
  author: "MatanMeir",
  state: "COMMENTED",
  body: "**Optio review: comment**\n\n**Minor issues**",
  submittedAt: minutesAgo(60),
};
const inlineBase = { path: "src/a.ts", line: 12, inReplyToId: null, createdAt: minutesAgo(10) };

describe("newFeedback", () => {
  it("keeps human feedback and drops Optio's own, bots, approvals and plain PR comments", () => {
    const reviews: Review[] = [
      optioReview,
      {
        id: 2,
        author: "fridaleibo",
        state: "COMMENTED",
        body: "Please add a test.",
        submittedAt: minutesAgo(10),
      },
      { id: 3, author: "fridaleibo", state: "APPROVED", body: "LGTM", submittedAt: minutesAgo(5) },
      { id: 4, author: "MatanMeir", state: "COMMENTED", body: "", submittedAt: minutesAgo(10) },
    ];
    const inline: InlineComment[] = [
      { ...inlineBase, id: 10, reviewId: 1, author: "MatanMeir", body: "Optio's own finding." },
      { ...inlineBase, id: 11, reviewId: 4, author: "MatanMeir", body: "Rename this." },
      {
        ...inlineBase,
        id: 12,
        reviewId: 5,
        author: "MatanMeir",
        body: "Agreed, fix it.",
        inReplyToId: 10,
      },
      {
        ...inlineBase,
        id: 13,
        reviewId: 6,
        author: "MatanMeir",
        body: "🤖 **Optio**: Renamed in abc123.",
      },
      { ...inlineBase, id: 14, reviewId: 7, author: "coderabbitai[bot]", body: "Nit." },
    ];
    const conversation: IssueComment[] = [
      {
        id: 20,
        author: "MatanMeir",
        body: "Local verification: all good.",
        createdAt: minutesAgo(10),
      },
      {
        id: 21,
        author: "MatanMeir",
        body: "@optio also update the docs",
        createdAt: minutesAgo(10),
      },
      { id: 22, author: "linear-code[bot]", body: "@optio linkback", createdAt: minutesAgo(10) },
    ];

    const feedback = newFeedback(reviews, inline, conversation);

    expect(feedback.map((f) => f.id)).toEqual(["review-2", "11", "12", "comment-21"]);
    expect(feedback.find((f) => f.id === "11")?.where).toBe("src/a.ts:12");
    expect(feedback.find((f) => f.id === "12")?.thread).toBe("Optio's own finding.");
  });

  it("only returns feedback after the last handled one", () => {
    const inline: InlineComment[] = [
      {
        ...inlineBase,
        id: 11,
        reviewId: 4,
        author: "MatanMeir",
        body: "Old.",
        createdAt: minutesAgo(30),
      },
      {
        ...inlineBase,
        id: 12,
        reviewId: 5,
        author: "MatanMeir",
        body: "New.",
        createdAt: minutesAgo(5),
      },
    ];
    expect(newFeedback([], inline, [], minutesAgo(30)).map((f) => f.id)).toEqual(["12"]);
  });
});

describe("fixReviewComments", () => {
  const task = (metadata: Record<string, unknown> = {}) =>
    ({
      id: "task-1",
      state: "pr_opened",
      prUrl: "https://github.com/o/r/pull/7",
      metadata,
    }) as never;
  const pr = 7;
  const comment = (createdAt: string): InlineComment => ({
    ...inlineBase,
    id: 11,
    reviewId: 4,
    author: "fridaleibo",
    body: "Use the shared helper.",
    createdAt,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    metadataPatches.length = 0;
    platform.getIssueComments.mockResolvedValue([]);
  });

  it("does nothing when there is no new human feedback", async () => {
    platform.getInlineComments.mockResolvedValue([]);
    await fixReviewComments(task(), platform as never, {} as never, pr, [optioReview]);
    expect(metadataPatches).toEqual([]);
    expect(transitionTask).not.toHaveBeenCalled();
  });

  it("doesn't start a round while the last one's replies are pending", async () => {
    platform.getInlineComments.mockResolvedValue([comment(minutesAgo(5))]);
    await fixReviewComments(
      task({ reviewCommentsOpen: { "10": "fridaleibo" } }),
      platform as never,
      {} as never,
      pr,
      [],
    );
    expect(platform.getInlineComments).not.toHaveBeenCalled();
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it("waits while the reviewer may still be commenting", async () => {
    platform.getInlineComments.mockResolvedValue([comment(minutesAgo(1))]);
    await fixReviewComments(task(), platform as never, {} as never, pr, []);
    expect(metadataPatches).toEqual([]);
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it("resumes the task on its branch with the comments once they're quiet", async () => {
    const at = minutesAgo(5);
    platform.getInlineComments.mockResolvedValue([comment(at)]);
    await fixReviewComments(
      task({ reviewCommentRounds: 1 }),
      platform as never,
      {} as never,
      pr,
      [],
    );

    expect(metadataPatches).toEqual([
      {
        reviewCommentsHandledUpTo: at,
        reviewCommentRounds: 2,
        reviewCommentsOpen: { "11": "fridaleibo" },
      },
    ]);
    expect(transitionTask.mock.calls.map((c) => c[1])).toEqual(["needs_attention", "queued"]);
    const [, job] = queueAdd.mock.calls[0];
    expect(job).toMatchObject({ taskId: "task-1", restartFromBranch: true });
    expect(job.resumePrompt).toContain("### Comment 11 by @fridaleibo on src/a.ts:12");
    expect(job.resumePrompt).toContain("> Use the shared helper.");
    expect(job.resumePrompt).toContain(".optio/review-replies.json");
  });

  it("says so on the PR instead of resuming once the rounds are used up", async () => {
    platform.getInlineComments.mockResolvedValue([comment(minutesAgo(5))]);
    await fixReviewComments(
      task({ reviewCommentRounds: 5 }),
      platform as never,
      {} as never,
      pr,
      [],
    );
    expect(queueAdd).not.toHaveBeenCalled();
    expect(platform.createIssueComment.mock.calls[0][2]).toMatch(
      /^🤖 \*\*Optio\*\* has addressed review comments 5 times/,
    );
  });
});

describe("postReviewReplies", () => {
  const withOpen = (open: Record<string, string> | undefined) => ({
    id: "task-1",
    prUrl: "https://github.com/o/r/pull/7",
    repoUrl: "https://github.com/o/r",
    workspaceId: "ws",
    ownerUserId: null,
    metadata: { reviewCommentsOpen: open },
  });

  beforeEach(() => {
    vi.clearAllMocks();
    metadataPatches.length = 0;
  });

  it("does nothing after a run that wasn't for review comments", async () => {
    getTask.mockResolvedValue(withOpen(undefined));
    await postReviewReplies("task-1", "[]", "report");
    expect(platform.createIssueComment).not.toHaveBeenCalled();
    expect(metadataPatches).toEqual([]);
  });

  it("replies under inline comments and puts the rest in one PR comment", async () => {
    getTask.mockResolvedValue(withOpen({ "11": "fridaleibo", "review-2": "andrey-debbie" }));
    const file = JSON.stringify([
      { id: 11, reply: "Switched to the shared helper in abc1234." },
      { id: "review-2", reply: "Added the test in def5678." },
    ]);

    await postReviewReplies("task-1", file, "Final report.");

    expect(metadataPatches).toEqual([{ reviewCommentsOpen: null }]);
    expect(platform.replyToInlineComment).toHaveBeenCalledWith(
      { repo: "r" },
      7,
      11,
      "🤖 **Optio**: Switched to the shared helper in abc1234.",
    );
    expect(platform.createIssueComment).toHaveBeenCalledWith(
      { repo: "r" },
      7,
      "🤖 **Optio** addressed the review comments.\n\n**@andrey-debbie:** Added the test in def5678.",
    );
  });

  it("falls back to the PR comment with the report when replies are missing or fail", async () => {
    getTask.mockResolvedValue(withOpen({ "11": "fridaleibo", "12": "fridaleibo" }));
    platform.replyToInlineComment.mockRejectedValue(new Error("422"));
    const file = JSON.stringify([{ id: "11", reply: "Done, token github_pat_abc removed." }]);

    await postReviewReplies("task-1", file, "Report with github_pat_xyz.");

    expect(platform.createIssueComment.mock.calls[0][2]).toBe(
      "🤖 **Optio** addressed the review comments.\n\n**@fridaleibo:** Done, token [redacted] removed.\n\nReport with [redacted].",
    );
  });
});
