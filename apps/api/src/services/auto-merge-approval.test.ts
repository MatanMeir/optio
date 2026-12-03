import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { GitPlatform, PullRequest, RepoIdentifier } from "@optio/shared";

const mockGetTask = vi.fn();
const mockLatestReview = vi.fn();
const mockCreatePlatform = vi.fn();
const mockApprove = vi.fn();
const mockSetMetadata = vi.fn();
const mockListFiles = vi.fn();
const mockEnableAutoMerge = vi.fn();

vi.mock("../db/client.js", () => ({
  db: {
    update: () => ({
      set: (values: unknown) => {
        mockSetMetadata(values);
        return { where: () => Promise.resolve() };
      },
    }),
  },
}));
vi.mock("../db/schema.js", () => ({ tasks: { id: "id" } }));
vi.mock("./task-service.js", () => ({
  getTask: (...args: unknown[]) => mockGetTask(...args),
}));
vi.mock("./review-follow-up.js", () => ({
  latestReview: (...args: unknown[]) => mockLatestReview(...args),
}));
vi.mock("./git-platform/index.js", () => ({
  createGitPlatform: (...args: unknown[]) => mockCreatePlatform(...args),
}));

import { approveForAutoMerge } from "./auto-merge-approval.js";

const ri = { owner: "acme", repo: "app", apiBaseUrl: "https://api.github.com" } as RepoIdentifier;
const platform = {
  type: "github",
  listPullRequestFiles: mockListFiles,
  enableAutoMerge: mockEnableAutoMerge,
} as unknown as GitPlatform;
const pr = (overrides: Partial<PullRequest> = {}) =>
  ({ number: 42, headSha: "head-1", autoMerge: false, ...overrides }) as PullRequest;

const passingReview = {
  state: "completed",
  reviewedSha: "head-1",
  verdict: {
    verdict: "comment",
    summary: "**Looks good**. Nothing to fix.",
    findings: 0,
    uiOnly: true,
    uiOnlyReason: "Only the button's colors change.",
  },
};
const reviewWith = (changes: object) =>
  mockLatestReview.mockResolvedValue({
    ...passingReview,
    ...changes,
    verdict: { ...passingReview.verdict, ...(changes as { verdict?: object }).verdict },
  });

describe("approveForAutoMerge", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.OPTIO_AUTO_MERGE_POLICY = JSON.stringify({
      paths: ["apps/mobile/src/**"],
      exclude: ["apps/mobile/src/api/**"],
      maxFiles: 3,
      maxLines: 50,
    });
    mockGetTask.mockResolvedValue({ id: "task-1", metadata: { other: 1 } });
    mockLatestReview.mockResolvedValue(passingReview);
    mockListFiles.mockResolvedValue([
      { path: "apps/mobile/src/components/Button.tsx", changes: 10 },
    ]);
    mockCreatePlatform.mockReturnValue({ submitReview: mockApprove });
  });

  afterEach(() => {
    delete process.env.OPTIO_AUTO_MERGE_POLICY;
  });

  it("turns on auto-merge and approves the reviewed head as the approver", async () => {
    const outcome = await approveForAutoMerge("task-1", platform, ri, pr(), "approver-token");

    expect(outcome).toEqual({ status: "applied", reason: "auto_merge_approved" });
    expect(mockEnableAutoMerge).toHaveBeenCalledWith(ri, 42, "squash", "head-1");
    expect(mockCreatePlatform).toHaveBeenCalledWith("github", "approver-token");
    expect(mockApprove).toHaveBeenCalledWith(ri, 42, {
      event: "APPROVE",
      body: expect.stringContaining("Only the button's colors change."),
      commitId: "head-1",
    });
    expect(mockSetMetadata).toHaveBeenCalledWith({
      metadata: { other: 1, autoMergeApprovedSha: "head-1" },
    });
  });

  it("approves without turning auto-merge on again", async () => {
    await approveForAutoMerge("task-1", platform, ri, pr({ autoMerge: true }), "approver-token");

    expect(mockEnableAutoMerge).not.toHaveBeenCalled();
    expect(mockApprove).toHaveBeenCalled();
  });

  it("approves a head only once", async () => {
    mockGetTask.mockResolvedValue({ id: "task-1", metadata: { autoMergeApprovedSha: "head-1" } });

    const outcome = await approveForAutoMerge("task-1", platform, ri, pr(), "approver-token");

    expect(outcome).toEqual({ status: "skipped", reason: "auto_merge_approved" });
    expect(mockApprove).not.toHaveBeenCalled();
  });

  it.each([
    ["no policy is set", () => delete process.env.OPTIO_AUTO_MERGE_POLICY, "no_policy"],
    ["the policy is not valid", () => (process.env.OPTIO_AUTO_MERGE_POLICY = "{"), "no_policy"],
    ["the review has not finished", () => reviewWith({ state: "running" }), "no_review"],
    [
      "the review ran on another head",
      () => reviewWith({ reviewedSha: "head-0" }),
      "review_not_on_head",
    ],
    ["the review has findings", () => reviewWith({ verdict: { findings: 1 } }), "review_findings"],
    [
      "the review does not say Looks good",
      () => reviewWith({ verdict: { summary: "**Minor issues**" } }),
      "review_findings",
    ],
    ["the change is not UI-only", () => reviewWith({ verdict: { uiOnly: false } }), "not_ui_only"],
    [
      "a file is outside the paths",
      () => mockListFiles.mockResolvedValue([{ path: "apps/backend/x.ts", changes: 1 }]),
      "path:apps/backend/x.ts",
    ],
    [
      "a file is excluded",
      () =>
        mockListFiles.mockResolvedValue([{ path: "apps/mobile/src/api/client.ts", changes: 1 }]),
      "path:apps/mobile/src/api/client.ts",
    ],
    [
      "a file moved out of an excluded folder",
      () =>
        mockListFiles.mockResolvedValue([
          {
            path: "apps/mobile/src/ui/client.ts",
            previousPath: "apps/mobile/src/api/client.ts",
            changes: 0,
          },
        ]),
      "path:apps/mobile/src/api/client.ts",
    ],
    [
      "it changes too many files",
      () =>
        mockListFiles.mockResolvedValue(
          ["a", "b", "c", "d"].map((f) => ({ path: `apps/mobile/src/${f}.tsx`, changes: 1 })),
        ),
      "file_count",
    ],
    [
      "it changes too many lines",
      () => mockListFiles.mockResolvedValue([{ path: "apps/mobile/src/a.tsx", changes: 51 }]),
      "line_count",
    ],
  ])("does not approve when %s", async (_, arrange, reason) => {
    arrange();

    const outcome = await approveForAutoMerge("task-1", platform, ri, pr(), "approver-token");

    expect(outcome).toEqual({ status: "skipped", reason: `auto_merge_${reason}` });
    expect(mockEnableAutoMerge).not.toHaveBeenCalled();
    expect(mockApprove).not.toHaveBeenCalled();
  });
});
