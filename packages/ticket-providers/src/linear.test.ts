import { describe, it, expect, vi } from "vitest";
import { LinearTicketProvider } from "./linear.js";
import type { LinearProviderConfig } from "./linear.js";

// Mock Linear SDK
vi.mock("@linear/sdk", () => {
  return {
    LinearClient: vi.fn().mockImplementation(function () {
      return {
        issues: vi.fn(),
      };
    }),
    parseLinearError: (err: unknown) => err,
  };
});

import { LinearClient } from "@linear/sdk";

function makeLinearIssue(id: string, num: number) {
  return {
    id,
    identifier: `ENG-${num}`,
    title: `Issue ${num}`,
    description: `Description ${num}`,
    url: `https://linear.app/team/issue/ENG-${num}`,
    priority: 1,
    createdAt: new Date("2025-01-01"),
  };
}

function baseConfig(): LinearProviderConfig {
  return { apiKey: "test-key" };
}

describe("LinearTicketProvider pagination", () => {
  it("fetches a single page when hasNextPage is false", async () => {
    const nodes = Array.from({ length: 3 }, (_, i) => makeLinearIssue(`id-${i}`, i + 1));
    const issuesFn = vi.fn().mockResolvedValueOnce({
      nodes,
      pageInfo: { hasNextPage: false, endCursor: null },
    });

    vi.mocked(LinearClient).mockImplementation(function () {
      return { issues: issuesFn } as unknown as InstanceType<typeof LinearClient>;
    });

    const provider = new LinearTicketProvider();
    const tickets = await provider.fetchActionableTickets(baseConfig());

    expect(tickets).toHaveLength(3);
    expect(issuesFn).toHaveBeenCalledTimes(1);
  });

  it("paginates across multiple pages using endCursor", async () => {
    const page1Nodes = Array.from({ length: 50 }, (_, i) => makeLinearIssue(`id-${i}`, i + 1));
    const page2Nodes = Array.from({ length: 10 }, (_, i) =>
      makeLinearIssue(`id-${i + 50}`, i + 51),
    );

    const issuesFn = vi
      .fn()
      .mockResolvedValueOnce({
        nodes: page1Nodes,
        pageInfo: { hasNextPage: true, endCursor: "cursor-1" },
      })
      .mockResolvedValueOnce({
        nodes: page2Nodes,
        pageInfo: { hasNextPage: false, endCursor: null },
      });

    vi.mocked(LinearClient).mockImplementation(function () {
      return { issues: issuesFn } as unknown as InstanceType<typeof LinearClient>;
    });

    const provider = new LinearTicketProvider();
    const tickets = await provider.fetchActionableTickets(baseConfig());

    expect(tickets).toHaveLength(60);
    expect(issuesFn).toHaveBeenCalledTimes(2);
    // Second call should include the cursor
    expect(issuesFn).toHaveBeenNthCalledWith(2, expect.objectContaining({ after: "cursor-1" }));
  });

  it("respects maxPages limit", async () => {
    const fullPage = Array.from({ length: 50 }, (_, i) => makeLinearIssue(`id-${i}`, i + 1));

    const issuesFn = vi.fn().mockResolvedValue({
      nodes: fullPage,
      pageInfo: { hasNextPage: true, endCursor: "cursor-next" },
    });

    vi.mocked(LinearClient).mockImplementation(function () {
      return { issues: issuesFn } as unknown as InstanceType<typeof LinearClient>;
    });

    const provider = new LinearTicketProvider();
    const config: LinearProviderConfig = { ...baseConfig(), maxPages: 3 };
    const tickets = await provider.fetchActionableTickets(config);

    expect(issuesFn).toHaveBeenCalledTimes(3);
    expect(tickets).toHaveLength(150);
  });

  it("returns empty when no issues match", async () => {
    const issuesFn = vi.fn().mockResolvedValueOnce({
      nodes: [],
      pageInfo: { hasNextPage: false, endCursor: null },
    });

    vi.mocked(LinearClient).mockImplementation(function () {
      return { issues: issuesFn } as unknown as InstanceType<typeof LinearClient>;
    });

    const provider = new LinearTicketProvider();
    const tickets = await provider.fetchActionableTickets(baseConfig());

    expect(tickets).toHaveLength(0);
    expect(issuesFn).toHaveBeenCalledTimes(1);
  });

  it("passes team filter when teamId is configured", async () => {
    const issuesFn = vi.fn().mockResolvedValueOnce({
      nodes: [makeLinearIssue("id-1", 1)],
      pageInfo: { hasNextPage: false, endCursor: null },
    });

    vi.mocked(LinearClient).mockImplementation(function () {
      return { issues: issuesFn } as unknown as InstanceType<typeof LinearClient>;
    });

    const provider = new LinearTicketProvider();
    const config: LinearProviderConfig = {
      ...baseConfig(),
      teamId: "team-123",
    };
    await provider.fetchActionableTickets(config);

    expect(issuesFn).toHaveBeenCalledWith(
      expect.objectContaining({
        filter: expect.objectContaining({
          team: { id: { eq: "team-123" } },
        }),
      }),
    );
  });
});

describe("LinearTicketProvider.fetchTicketImages", () => {
  const upload = (id: string) => `https://uploads.linear.app/org/${id}/file`;
  const response = (type: string, bytes: number, status = 200) =>
    new Response(new Uint8Array(bytes), { status, headers: { "content-type": type } });

  it("downloads each Linear upload with the API key and names them in order", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(response("image/png", 3))
      .mockResolvedValueOnce(response("image/jpeg; charset=binary", 2))
      .mockResolvedValueOnce(response("image/svg+xml", 4));
    vi.stubGlobal("fetch", fetchMock);
    const body = `![a](${upload("a")})\n<img src="${upload("b")}">\n![c](${upload("c")}) again ${upload("a")}`;

    const images = await new LinearTicketProvider().fetchTicketImages(body, baseConfig());

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[0][0]).toBe(upload("a"));
    expect(fetchMock.mock.calls[0][1].headers).toEqual({ Authorization: "test-key" });
    expect(images.map((i) => [i.name, i.sourceUrl, i.data.length])).toEqual([
      ["1.png", upload("a"), 3],
      ["2.jpg", upload("b"), 2],
      ["3.svg", upload("c"), 4],
    ]);
    vi.unstubAllGlobals();
  });

  it("leaves out failed, non-image, oversized and other-host links", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(response("image/png", 1, 403))
      .mockResolvedValueOnce(response("text/html", 1))
      .mockResolvedValueOnce(response("image/png", 5 * 1024 * 1024 + 1))
      .mockRejectedValueOnce(new Error("timeout"));
    vi.stubGlobal("fetch", fetchMock);
    const body = ["a", "b", "c", "d"].map(upload).join(" ") + " https://example.com/x.png";

    const images = await new LinearTicketProvider().fetchTicketImages(body, baseConfig());

    expect(images).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    vi.unstubAllGlobals();
  });
});

describe("LinearTicketProvider issue lookup by identifier", () => {
  function clientWith(issue: ReturnType<typeof vi.fn>, request = vi.fn()) {
    vi.mocked(LinearClient).mockImplementation(function () {
      return { issue, client: { request } } as unknown as InstanceType<typeof LinearClient>;
    });
    return { issue, request };
  }

  const page = (
    nodes: object[],
    pageInfo: { hasNextPage: boolean; endCursor?: string },
    issue: { labels?: string[]; state?: string } = {},
  ) => ({
    issue: {
      state: { type: issue.state ?? "started" },
      labels: { nodes: (issue.labels ?? ["optio"]).map((name) => ({ name })) },
      comments: { nodes, pageInfo },
    },
  });

  it("comments on the issue found by its identifier, in a thread when asked, and returns the new comment's id", async () => {
    const request = vi.fn().mockResolvedValue({ commentCreate: { comment: { id: "c-new" } } });
    const { issue } = clientWith(vi.fn().mockResolvedValue({ id: "uuid-1" }), request);

    expect(await new LinearTicketProvider().addComment("DS-1", "hello", baseConfig())).toBe(
      "c-new",
    );
    await new LinearTicketProvider().addComment("DS-1", "in thread", baseConfig(), "c-root");

    expect(issue).toHaveBeenCalledWith("DS-1");
    expect(request.mock.calls.map((c) => c[1])).toEqual([
      { input: { issueId: "uuid-1", body: "hello" } },
      { input: { issueId: "uuid-1", body: "in thread", parentId: "c-root" } },
    ]);
  });

  it("reads every comment with its id, parent and author, page after page", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(
        page(
          [
            {
              id: "c1",
              body: "🤖 **Optio** opened a pull request",
              createdAt: "2026-01-02T00:00:00.000Z",
              parent: null,
              user: { name: "Matan" },
            },
          ],
          { hasNextPage: true, endCursor: "cur-1" },
        ),
      )
      .mockResolvedValueOnce(
        page(
          [
            {
              id: "c2",
              body: "make it tomorrow",
              createdAt: "2026-01-03T00:00:00.000Z",
              parent: { id: "c1" },
              user: { displayName: "frida" },
            },
          ],
          { hasNextPage: false },
        ),
      );
    clientWith(vi.fn(), request);

    const thread = await new LinearTicketProvider().fetchTicketThread("DS-1", baseConfig());

    expect(thread).toEqual({
      actionable: true,
      comments: [
        {
          id: "c1",
          parentId: undefined,
          author: "Matan",
          body: "🤖 **Optio** opened a pull request",
          createdAt: "2026-01-02T00:00:00.000Z",
        },
        {
          id: "c2",
          parentId: "c1",
          author: "frida",
          body: "make it tomorrow",
          createdAt: "2026-01-03T00:00:00.000Z",
        },
      ],
    });
    expect(request.mock.calls.map((c) => c[1])).toEqual([
      { id: "DS-1", after: undefined },
      { id: "DS-1", after: "cur-1" },
    ]);
  });

  it("calls a ticket that lost its label, or is done or canceled, not actionable", async () => {
    for (const issue of [{ labels: ["bug"] }, { state: "completed" }, { state: "canceled" }]) {
      clientWith(vi.fn(), vi.fn().mockResolvedValue(page([], { hasNextPage: false }, issue)));
      const thread = await new LinearTicketProvider().fetchTicketThread("DS-1", baseConfig());
      expect(thread?.actionable).toBe(false);
    }
  });

  it("treats an unknown identifier as no issue", async () => {
    const notFound = Object.assign(new Error("Entity not found: Issue"), { type: "InvalidInput" });
    const { request } = clientWith(
      vi.fn().mockRejectedValue(notFound),
      vi.fn().mockRejectedValue(notFound),
    );

    expect(await new LinearTicketProvider().addComment("DS-404", "hello", baseConfig())).toBe(
      undefined,
    );
    expect(request).not.toHaveBeenCalled();
    expect(await new LinearTicketProvider().fetchTicketThread("DS-404", baseConfig())).toBeNull();
    expect(await new LinearTicketProvider().fetchTicketComments("DS-404", baseConfig())).toEqual(
      [],
    );
  });

  it("surfaces other Linear errors", async () => {
    const authError = Object.assign(new Error("Authentication required"), {
      type: "AuthenticationError",
    });
    clientWith(vi.fn().mockRejectedValue(authError));

    await expect(
      new LinearTicketProvider().addComment("DS-1", "hello", baseConfig()),
    ).rejects.toThrow("Authentication required");
  });
});
