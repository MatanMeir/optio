import { createHash } from "node:crypto";
import { afterEach, describe, it, expect, vi } from "vitest";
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

describe("LinearTicketProvider.fetchTicketAttachments", () => {
  const upload = (id: string) => `https://uploads.linear.app/org/${id}/${id}-file`;
  const sha = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
  const MB = 1024 * 1024;
  const rive = Buffer.concat([Buffer.from("RIVE"), Buffer.from([0, 7, 255, 0, 13, 10, 1])]);
  const file = (
    data: Uint8Array,
    type: string,
    name?: string,
    { status = 200, length = true }: { status?: number; length?: boolean } = {},
  ) =>
    new Response(new Uint8Array(data), {
      status,
      headers: {
        "content-type": type,
        ...(length ? { "content-length": String(data.length) } : {}),
        ...(name ? { "content-disposition": `attachment; filename="${name}"` } : {}),
      },
    });
  const streamed = (chunks: number, size: number) =>
    new Response(
      new ReadableStream({
        pull(controller) {
          if (chunks-- > 0) controller.enqueue(new Uint8Array(size));
          else controller.close();
        },
      }),
      { status: 200, headers: { "content-type": "application/octet-stream" } },
    );
  const fetchWith = (...responses: (Response | Error)[]) => {
    const fetchMock = vi.fn();
    for (const r of responses) {
      if (r instanceof Error) fetchMock.mockRejectedValueOnce(r);
      else fetchMock.mockResolvedValueOnce(r);
    }
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  };
  const fetchAll = (text: string) =>
    new LinearTicketProvider().fetchTicketAttachments(text, baseConfig());

  afterEach(() => vi.unstubAllGlobals());

  it("downloads a .riv served as octet-stream from an extensionless URL, byte for byte, named after the file", async () => {
    const fetchMock = fetchWith(file(rive, "application/octet-stream", "cashout (new).riv"));

    const [riv] = await fetchAll(`**Rive file**\n\n[cashout (new).riv](${upload("riv")})`);

    expect(riv).toMatchObject({
      sourceUrl: upload("riv"),
      label: "cashout (new).riv",
      name: "cashout-new.riv",
      contentType: "application/octet-stream",
      sha256: sha(rive),
    });
    expect(riv.data!.equals(rive)).toBe(true);
    expect(String(fetchMock.mock.calls[0][0])).toBe(upload("riv"));
    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      headers: { Authorization: "test-key" },
      redirect: "manual",
    });
  });

  it("downloads Markdown, Kotlin and Swift files, including one streamed without Content-Length", async () => {
    const md = Buffer.from("# Haptics\n\nTap on start, buzz on finish.\n");
    const kt = Buffer.from("import android.os.VibrationEffect\n");
    const swift = Buffer.from("import UIKit\nfinal class CashoutHapticsController {}\n");
    fetchWith(
      file(md, "text/markdown", "README (haptics).md", { length: false }),
      file(kt, "application/octet-stream", "CashoutHaptics.kt"),
      file(swift, "application/octet-stream"),
    );

    const files = await fetchAll(
      [
        `[README (haptics).md](${upload("md")})`,
        `[CashoutHaptics.kt](${upload("kt")})`,
        `[CashoutHapticsController.swift](${upload("swift")})`,
      ].join("\n"),
    );

    expect(files.map((f) => [f.name, f.label, f.sha256, f.error])).toEqual([
      ["README-haptics.md", "README (haptics).md", sha(md), undefined],
      ["CashoutHaptics.kt", "CashoutHaptics.kt", sha(kt), undefined],
      ["CashoutHapticsController.swift", "CashoutHapticsController.swift", sha(swift), undefined],
    ]);
  });

  it("still downloads images, from Markdown or HTML, once per URL", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const fetchMock = fetchWith(
      file(png, "image/png", "image.png"),
      file(Buffer.from([1, 2]), "image/jpeg; charset=binary"),
    );

    const files = await fetchAll(
      `![image.png](${upload("a")})\n<img src="${upload("b")}">\nagain ${upload("a")}`,
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(files.map((f) => [f.name, f.contentType, f.data?.length])).toEqual([
      ["image.png", "image/png", 4],
      ["attachment.jpg", "image/jpeg", 2],
    ]);
  });

  it("finds files in comments and replies as well as the description", async () => {
    fetchWith(file(rive, "application/octet-stream"));
    const [v2] = await fetchAll(
      `Description\n\n## Comments\n\n**Frida** (2026-11-25):\nNew version: [v2.riv](${upload("c")})`,
    );
    expect(v2).toMatchObject({ name: "v2.riv", label: "v2.riv", sha256: sha(rive) });
  });

  it("keeps duplicate file names apart", async () => {
    fetchWith(
      file(Buffer.from("a"), "image/png", "image.png"),
      file(Buffer.from("b"), "image/png", "image.png"),
      file(Buffer.from("c"), "image/png", "IMAGE.png"),
    );
    const files = await fetchAll(
      ["1", "2", "3"].map((id) => `![image.png](${upload(id)})`).join("\n"),
    );
    expect(files.map((f) => f.name)).toEqual(["image.png", "image-2.png", "IMAGE-3.png"]);
  });

  it("reports a refused download instead of leaving it out", async () => {
    fetchWith(file(Buffer.from("no"), "text/plain", undefined, { status: 401 }));
    const [riv] = await fetchAll(`[cashout.riv](${upload("x")})`);
    expect(riv).toMatchObject({ label: "cashout.riv", error: "the server answered HTTP 401" });
    expect(riv.data).toBeUndefined();
  });

  it("reports a download that timed out", async () => {
    fetchWith(Object.assign(new Error("aborted due to timeout"), { name: "TimeoutError" }));
    const [riv] = await fetchAll(`[cashout.riv](${upload("x")})`);
    expect(riv.error).toBe("timed out after 30s");
  });

  it("stops an oversized file on the bytes it streams, whatever Content-Length says", async () => {
    fetchWith(streamed(26, MB), file(new Uint8Array(1), "image/png", "x.png"));
    const files = await fetchAll(`[big.riv](${upload("big")}) ![x.png](${upload("small")})`);
    expect(files.map((f) => [f.label, f.error])).toEqual([
      ["big.riv", `larger than ${25 * MB} bytes`],
      ["x.png", undefined],
    ]);
  });

  it("caps the bytes and the number of files per run, naming each file it leaves out", async () => {
    const fetchMock = fetchWith(streamed(25, MB), streamed(25, MB));
    const files = await fetchAll(
      Array.from({ length: 21 }, (_, i) => `[f${i}.bin](${upload(`f${i}`)})`).join("\n"),
    );
    expect(files).toHaveLength(21);
    expect(files.slice(0, 2).map((f) => f.data?.length)).toEqual([25 * MB, 25 * MB]);
    expect(files[2].error).toBe(`over the limit of ${50 * MB} bytes of attachments per run`);
    expect(files[20].error).toBe("over the limit of 20 attachments per run");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("follows a redirect within uploads.linear.app, and never takes the key anywhere else", async () => {
    const fetchMock = fetchWith(
      new Response(null, { status: 302, headers: { location: "/org/moved/file" } }),
      file(rive, "application/octet-stream", "a.riv"),
      new Response(null, {
        status: 302,
        headers: { location: "https://storage.example.com/x?sig=1" },
      }),
    );

    const files = await fetchAll(`[a.riv](${upload("a")}) [b.riv](${upload("b")})`);

    expect(String(fetchMock.mock.calls[1][0])).toBe("https://uploads.linear.app/org/moved/file");
    expect(files[0].sha256).toBe(sha(rive));
    expect(files[1].error).toBe(
      "redirected to storage.example.com, which Optio doesn't download from",
    );
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("needs no API key for a text without uploads", async () => {
    await expect(
      new LinearTicketProvider().fetchTicketAttachments("https://example.com/x.png", {}),
    ).resolves.toEqual([]);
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
