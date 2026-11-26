import { describe, it, expect, vi, beforeEach } from "vitest";

const reviews: { metadata: unknown }[] = [];
const updates: unknown[] = [];

vi.mock("../db/client.js", () => ({
  db: {
    select: () => ({
      from: () => ({ where: () => ({ orderBy: async () => reviews }) }),
    }),
    update: () => ({
      set: (values: unknown) => ({
        where: async () => {
          updates.push(values);
        },
      }),
    }),
  },
}));

vi.mock("../db/schema.js", () => ({
  tasks: { id: "id", parentTaskId: "parentTaskId", taskType: "taskType", createdAt: "createdAt" },
}));

const getTask = vi.fn();
const transitionTask = vi.fn();
vi.mock("./task-service.js", () => ({
  getTask: (...a: unknown[]) => getTask(...a),
  transitionTask: (...a: unknown[]) => transitionTask(...a),
}));

const submitReview = vi.fn();
const requestReviewers = vi.fn();
vi.mock("./git-token-service.js", () => ({
  getGitPlatformForRepo: async () => ({
    platform: { submitReview, requestReviewers },
    ri: { repo: "r" },
  }),
}));

vi.mock("./pr-review-service.js", () => ({
  extractVerdictJson: (s: string) => {
    try {
      return JSON.parse(s);
    } catch {
      return null;
    }
  },
}));

vi.mock("./reconcile-executor.js", () => ({
  buildResumeContext: (_reason: string, ctx: { reviewComments: string }) => ({
    prompt: `Address:\n${ctx.reviewComments}`,
    trigger: "review_changes_requested",
    jobSuffix: "review",
  }),
}));

const queueAdd = vi.fn();
vi.mock("../workers/task-worker.js", () => ({
  taskQueue: { add: (...a: unknown[]) => queueAdd(...a) },
}));

const launchReview = vi.fn();
vi.mock("./review-service.js", () => ({ launchReview: (...a: unknown[]) => launchReview(...a) }));

vi.mock("../logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn() } }));

import { followUpReview, recordReviewVerdict, reviewAgainAfterFix } from "./review-follow-up.js";

const requestChanges = {
  verdict: "request_changes",
  summary: "Two problems.",
  fileComments: [
    { path: "src/a.ts", line: 12, side: "RIGHT", body: "Off by one." },
    { path: "src/b.ts", body: "Missing test." },
  ],
};
const parent = {
  id: "task-1",
  state: "pr_opened",
  prUrl: "https://github.com/o/r/pull/7",
  repoUrl: "https://github.com/o/r",
  workspaceId: "ws",
  ownerUserId: null,
  sessionId: "sess-1",
};
const reviewTask = (verdict: unknown) => ({
  id: "rev-1",
  parentTaskId: "task-1",
  metadata: { reviewVerdict: verdict },
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  reviews.length = 0;
  updates.length = 0;
  submitReview.mockResolvedValue({ url: "u" });
});

describe("recordReviewVerdict", () => {
  it("keeps the draft file's verdict on the review subtask", async () => {
    getTask.mockResolvedValueOnce({ id: "rev-1", metadata: { other: 1 } });
    await recordReviewVerdict("rev-1", JSON.stringify(requestChanges));
    expect(updates).toEqual([{ metadata: { other: 1, reviewVerdict: requestChanges } }]);
  });

  it("ignores a review that wrote no verdict", async () => {
    await recordReviewVerdict("rev-1", "");
    await recordReviewVerdict("rev-1", JSON.stringify({ summary: "no verdict" }));
    expect(updates).toEqual([]);
  });
});

describe("followUpReview", () => {
  it("posts the findings as a comment and resumes the coder with them", async () => {
    getTask.mockResolvedValueOnce(reviewTask(requestChanges)).mockResolvedValueOnce(parent);
    reviews.push(reviewTask(requestChanges));

    await followUpReview("rev-1");

    expect(submitReview).toHaveBeenCalledWith({ repo: "r" }, 7, {
      event: "COMMENT",
      body: "**Optio review: request changes**\n\nTwo problems.",
      comments: [
        { path: "src/a.ts", body: "Off by one.", line: 12, side: "RIGHT" },
        { path: "src/b.ts", body: "Missing test." },
      ],
    });
    expect(transitionTask.mock.calls.map((c) => [c[1], c[2]])).toEqual([
      ["needs_attention", "review_changes_requested"],
      ["queued", "auto_resume_review"],
    ]);
    const [, job] = queueAdd.mock.calls[0];
    expect(job).toEqual({
      taskId: "task-1",
      resumeSessionId: "sess-1",
      resumePrompt:
        "Address:\nTwo problems.\n- src/a.ts:12: Off by one.\n- src/b.ts: Missing test.",
      restartFromBranch: true,
    });
  });

  it("posts the findings in the body when GitHub rejects an inline comment", async () => {
    getTask.mockResolvedValueOnce(reviewTask(requestChanges)).mockResolvedValueOnce(parent);
    reviews.push(reviewTask(requestChanges));
    submitReview.mockRejectedValueOnce(new Error("line must be part of the diff"));

    await followUpReview("rev-1");

    expect(submitReview).toHaveBeenLastCalledWith({ repo: "r" }, 7, {
      event: "COMMENT",
      body: "**Optio review: request changes**\n\nTwo problems.\n- src/a.ts:12: Off by one.\n- src/b.ts: Missing test.",
    });
    expect(queueAdd).toHaveBeenCalled();
  });

  it("only posts a review that asks for no changes", async () => {
    const comment = { verdict: "comment", summary: "Looks fine." };
    getTask.mockResolvedValueOnce(reviewTask(comment)).mockResolvedValueOnce(parent);

    await followUpReview("rev-1");

    expect(submitReview).toHaveBeenCalledWith({ repo: "r" }, 7, {
      event: "COMMENT",
      body: "**Optio review: comment**\n\nLooks fine.",
      comments: undefined,
    });
    expect(transitionTask).not.toHaveBeenCalled();
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it("posts at most 5 inline comments, each cut to its limit", async () => {
    const long = {
      verdict: "comment",
      summary: "**Minor issues**",
      fileComments: Array.from({ length: 7 }, (_, i) => ({
        path: `src/f${i}.ts`,
        line: 1,
        body: `Short point. ${"x".repeat(500)}`,
      })),
    };
    getTask.mockResolvedValueOnce(reviewTask(long)).mockResolvedValueOnce(parent);

    await followUpReview("rev-1");

    const { comments } = submitReview.mock.calls[0][2];
    expect(comments).toHaveLength(5);
    expect(comments[0].body.length).toBeLessThanOrEqual(400);
    expect(comments[0].body.endsWith("…")).toBe(true);
  });

  it("requests OPTIO_REVIEW_PASS_REVIEWERS when the review passes", async () => {
    vi.stubEnv("OPTIO_REVIEW_PASS_REVIEWERS", "fridaleibo, andrey-debbie ,robert-joindebbie");
    for (const summary of [
      "**Looks good**\n\nNothing found.",
      "**Minor issues**\n- [should fix] x",
    ]) {
      const review = { verdict: "comment", summary };
      getTask.mockResolvedValueOnce(reviewTask(review)).mockResolvedValueOnce(parent);
      await followUpReview("rev-1");
    }

    expect(requestReviewers.mock.calls).toEqual([
      [{ repo: "r" }, 7, ["fridaleibo", "andrey-debbie", "robert-joindebbie"]],
      [{ repo: "r" }, 7, ["fridaleibo", "andrey-debbie", "robert-joindebbie"]],
    ]);
  });

  it("requests nobody on blocking issues or when no reviewers are configured", async () => {
    const blocking = { verdict: "comment", summary: "**Blocking issues**\n- [blocking] y" };
    const passing = { verdict: "comment", summary: "**Looks good**" };
    vi.stubEnv("OPTIO_REVIEW_PASS_REVIEWERS", "fridaleibo");
    getTask.mockResolvedValueOnce(reviewTask(blocking)).mockResolvedValueOnce(parent);
    await followUpReview("rev-1");

    vi.stubEnv("OPTIO_REVIEW_PASS_REVIEWERS", "");
    getTask.mockResolvedValueOnce(reviewTask(passing)).mockResolvedValueOnce(parent);
    await followUpReview("rev-1");

    expect(submitReview).toHaveBeenCalledTimes(2);
    expect(requestReviewers).not.toHaveBeenCalled();
  });

  it("stops resuming after OPTIO_REVIEW_FIX_ROUNDS fix rounds", async () => {
    getTask.mockResolvedValueOnce(reviewTask(requestChanges)).mockResolvedValueOnce(parent);
    reviews.push(...[1, 2, 3].map(() => reviewTask(requestChanges)));

    await followUpReview("rev-1");

    expect(submitReview).toHaveBeenCalled();
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it("leaves a review without a verdict, or a parent no longer on its PR, alone", async () => {
    getTask.mockResolvedValueOnce({ id: "rev-1", parentTaskId: "task-1", metadata: {} });
    await followUpReview("rev-1");
    getTask
      .mockResolvedValueOnce(reviewTask(requestChanges))
      .mockResolvedValueOnce({ ...parent, state: "running" });
    await followUpReview("rev-1");

    expect(submitReview).not.toHaveBeenCalled();
    expect(queueAdd).not.toHaveBeenCalled();
  });
});

describe("reviewAgainAfterFix", () => {
  it("reviews again after a fix for a review that asked for changes", async () => {
    reviews.push(reviewTask(requestChanges));
    await reviewAgainAfterFix("task-1");
    expect(launchReview).toHaveBeenCalledWith("task-1");
  });

  it("does nothing without reviews, after a passing review, or past the round limit", async () => {
    await reviewAgainAfterFix("task-1");
    reviews.push(reviewTask({ verdict: "comment" }));
    await reviewAgainAfterFix("task-1");
    reviews.length = 0;
    reviews.push(...[1, 2, 3].map(() => reviewTask(requestChanges)));
    await reviewAgainAfterFix("task-1");
    expect(launchReview).not.toHaveBeenCalled();
  });
});
