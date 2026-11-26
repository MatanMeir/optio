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

const ticketRepliesQueued = vi.fn(async () => false);
vi.mock("./ticket-replies.js", () => ({
  ticketRepliesQueued: (...a: unknown[]) => ticketRepliesQueued(...(a as [])),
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
const reviewHolding = (id: number, author = "MatanMeir"): Review => ({
  id,
  author,
  state: "COMMENTED",
  body: "",
  submittedAt: minutesAgo(10),
});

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
      reviewHolding(4),
      reviewHolding(5),
      reviewHolding(6),
      reviewHolding(7, "coderabbitai[bot]"),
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
    const reviews = [reviewHolding(4), reviewHolding(5)];
    expect(newFeedback(reviews, inline, [], minutesAgo(30)).map((f) => f.id)).toEqual(["12"]);
  });

  it("skips inline comments whose review it can't see, so a failed reviews read never makes Optio's own findings look human", () => {
    const inline: InlineComment[] = [
      { ...inlineBase, id: 10, reviewId: 1, author: "MatanMeir", body: "Optio's own finding." },
      { ...inlineBase, id: 11, reviewId: null, author: "fridaleibo", body: "No review attached." },
    ];
    expect(newFeedback([], inline, []).map((f) => f.id)).toEqual(["11"]);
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
  const fridasReview = reviewHolding(4, "fridaleibo");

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

  it("doesn't start a round while a run for ticket replies is queued or under way", async () => {
    ticketRepliesQueued.mockResolvedValueOnce(true);
    platform.getInlineComments.mockResolvedValue([comment(minutesAgo(5))]);
    await fixReviewComments(task(), platform as never, {} as never, pr, [fridasReview]);
    expect(ticketRepliesQueued).toHaveBeenCalledWith("task-1");
    expect(metadataPatches).toEqual([]);
    expect(transitionTask).not.toHaveBeenCalled();
  });

  it("leaves pr_opened before it saves the round, so a lost race leaves no round open", async () => {
    transitionTask.mockRejectedValueOnce(
      new Error("Invalid state transition: queued -> needs_attention"),
    );
    platform.getInlineComments.mockResolvedValue([comment(minutesAgo(5))]);
    await expect(
      fixReviewComments(task(), platform as never, {} as never, pr, [fridasReview]),
    ).rejects.toThrow("Invalid state transition");
    expect(metadataPatches).toEqual([]);
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it("waits while the reviewer may still be commenting", async () => {
    platform.getInlineComments.mockResolvedValue([comment(minutesAgo(1))]);
    await fixReviewComments(task(), platform as never, {} as never, pr, [fridasReview]);
    expect(metadataPatches).toEqual([]);
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it("waits until the retry time after a failed run", async () => {
    platform.getInlineComments.mockResolvedValue([comment(minutesAgo(5))]);
    await fixReviewComments(
      task({ reviewCommentsRetryAfter: new Date(Date.now() + 60_000).toISOString() }),
      platform as never,
      {} as never,
      pr,
      [fridasReview],
    );
    expect(platform.getInlineComments).not.toHaveBeenCalled();
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it("resumes the task on its branch with the comments once they're quiet", async () => {
    const at = minutesAgo(5);
    const before = minutesAgo(90);
    platform.getInlineComments.mockResolvedValue([comment(at)]);
    await fixReviewComments(
      task({ reviewCommentRounds: 1, reviewCommentsHandledUpTo: before }),
      platform as never,
      {} as never,
      pr,
      [fridasReview],
    );

    expect(metadataPatches).toEqual([
      {
        reviewCommentsHandledUpTo: at,
        reviewCommentsHandledBefore: before,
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
    await fixReviewComments(task({ reviewCommentRounds: 5 }), platform as never, {} as never, pr, [
      fridasReview,
    ]);
    expect(queueAdd).not.toHaveBeenCalled();
    expect(platform.createIssueComment.mock.calls[0][2]).toMatch(
      /^🤖 \*\*Optio\*\* has addressed review comments 5 times/,
    );
  });
});

describe("postReviewReplies", () => {
  const withOpen = (
    open: Record<string, string> | undefined,
    metadata: Record<string, unknown> = {},
  ) => ({
    id: "task-1",
    prUrl: "https://github.com/o/r/pull/7",
    repoUrl: "https://github.com/o/r",
    workspaceId: "ws",
    ownerUserId: null,
    metadata: { reviewCommentsOpen: open, ...metadata },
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

  it("retries later instead of claiming it addressed the comments when the run failed", async () => {
    const before = minutesAgo(90);
    getTask.mockResolvedValue(
      withOpen(
        { "11": "fridaleibo" },
        { reviewCommentsHandledBefore: before, reviewCommentRounds: 2 },
      ),
    );

    await postReviewReplies("task-1", "", "", "You've hit your individual spend limit");

    expect(platform.createIssueComment).not.toHaveBeenCalled();
    expect(platform.replyToInlineComment).not.toHaveBeenCalled();
    expect(metadataPatches).toEqual([
      {
        reviewCommentsOpen: null,
        reviewCommentsHandledUpTo: before,
        reviewCommentRounds: 1,
        reviewCommentFailures: 1,
        reviewCommentsRetryAfter: expect.any(String),
      },
    ]);
  });

  it("says so on the PR once the runs have failed too many times in a row", async () => {
    getTask.mockResolvedValue(withOpen({ "11": "fridaleibo" }, { reviewCommentFailures: 2 }));

    await postReviewReplies("task-1", "", "", "Agent failed: github_pat_abc leaked\nstack");

    expect(metadataPatches).toEqual([
      { reviewCommentsOpen: null, reviewCommentFailures: 0, reviewCommentsRetryAfter: null },
    ]);
    expect(platform.createIssueComment).toHaveBeenCalledWith(
      { repo: "r" },
      7,
      "🤖 **Optio** couldn't address the review comments: the run failed 3 times in a row. Last error: Agent failed: [redacted] leaked",
    );
  });

  it("still posts the replies a failed run managed to write", async () => {
    getTask.mockResolvedValue(withOpen({ "11": "fridaleibo" }, { reviewCommentFailures: 1 }));
    platform.replyToInlineComment.mockResolvedValue(undefined);
    const file = JSON.stringify([{ id: 11, reply: "Fixed in abc1234." }]);

    await postReviewReplies("task-1", file, "Report.", "Agent exited 1");

    expect(metadataPatches).toEqual([{ reviewCommentsOpen: null, reviewCommentFailures: 0 }]);
    expect(platform.replyToInlineComment).toHaveBeenCalledWith(
      { repo: "r" },
      7,
      11,
      "🤖 **Optio**: Fixed in abc1234.",
    );
    expect(platform.createIssueComment).not.toHaveBeenCalled();
  });
});
