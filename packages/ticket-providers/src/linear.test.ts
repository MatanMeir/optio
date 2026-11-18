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
  function clientWith(issue: ReturnType<typeof vi.fn>, createComment = vi.fn()) {
    vi.mocked(LinearClient).mockImplementation(function () {
      return { issue, createComment } as unknown as InstanceType<typeof LinearClient>;
    });
    return { issue, createComment };
  }

  it("comments on the issue found by its identifier", async () => {
    const { issue, createComment } = clientWith(vi.fn().mockResolvedValue({ id: "uuid-1" }));

    await new LinearTicketProvider().addComment("DS-1", "hello", baseConfig());

    expect(issue).toHaveBeenCalledWith("DS-1");
    expect(createComment).toHaveBeenCalledWith({ issueId: "uuid-1", body: "hello" });
  });

  it("reads the comments of the issue found by its identifier", async () => {
    const comments = vi.fn().mockResolvedValue({
      nodes: [
        {
          body: "yes",
          createdAt: new Date("2026-01-02"),
          user: Promise.resolve({ name: "Matan" }),
        },
      ],
    });
    clientWith(vi.fn().mockResolvedValue({ id: "uuid-1", comments }));

    const result = await new LinearTicketProvider().fetchTicketComments("DS-1", baseConfig());

    expect(result).toEqual([
      { author: "Matan", body: "yes", createdAt: "2026-01-02T00:00:00.000Z" },
    ]);
  });

  it("treats an unknown identifier as no issue", async () => {
    const notFound = Object.assign(new Error("Entity not found: Issue"), { type: "InvalidInput" });
    const { createComment } = clientWith(vi.fn().mockRejectedValue(notFound));

    await new LinearTicketProvider().addComment("DS-404", "hello", baseConfig());

    expect(createComment).not.toHaveBeenCalled();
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
