import { describe, it, expect, vi, beforeEach } from "vitest";

// The sync claims each ticket in `ticket_sync_claims` before creating its
// task (an insert that returns a row) and records the task id after.
vi.mock("../db/client.js", () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    execute: vi.fn(async () => [{ ticket_external_id: "claimed" }]),
    update: vi.fn(() => ({ set: () => ({ where: async () => undefined }) })),
    delete: vi.fn(() => ({ where: async () => undefined })),
  },
}));

vi.mock("../db/schema.js", () => ({
  ticketSyncClaims: {
    ticketSource: "ticket_sync_claims.ticket_source",
    ticketExternalId: "ticket_sync_claims.ticket_external_id",
    repoUrl: "ticket_sync_claims.repo_url",
    taskId: "ticket_sync_claims.task_id",
  },
  ticketProviders: {
    enabled: "ticket_providers.enabled",
    id: "ticket_providers.id",
    lastError: "ticket_providers.last_error",
    lastErrorAt: "ticket_providers.last_error_at",
    consecutiveFailures: "ticket_providers.consecutive_failures",
  },
  repos: {
    repoUrl: "repos.repoUrl",
  },
  tasks: {
    id: "repo_tasks.id",
  },
  ticketReplies: {},
}));

vi.mock("@optio/ticket-providers", () => ({
  getTicketProvider: vi.fn(),
}));

vi.mock("./ticket-replies.js", () => ({
  followTicketReplies: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("./task-service.js", () => ({
  createTask: vi.fn(),
  transitionTask: vi.fn(),
  listTasks: vi.fn(),
  getTask: vi.fn(),
}));

vi.mock("../workers/task-worker.js", () => ({
  taskQueue: {
    add: vi.fn(),
  },
}));

vi.mock("./repo-service.js", () => ({
  getRepoByUrl: vi.fn().mockResolvedValue(null),
}));

vi.mock("./secret-service.js", () => ({
  retrieveSecret: vi.fn(),
}));

vi.mock("./github-token-service.js", () => ({
  getGitHubToken: vi.fn(),
}));

vi.mock("../logger.js", () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

import { db } from "../db/client.js";
import { ticketProviders, repos } from "../db/schema.js";
import { getTicketProvider } from "@optio/ticket-providers";
import * as taskService from "./task-service.js";
import { taskQueue } from "../workers/task-worker.js";
import { retrieveSecret } from "./secret-service.js";
import { getGitHubToken } from "./github-token-service.js";
import { getRepoByUrl } from "./repo-service.js";
import {
  announcePrOnTicket,
  askOnTicket,
  fetchTaskTicketAttachments,
  redactSecrets,
  syncAllTickets,
  ticketCallConfig,
} from "./ticket-sync-service.js";
import { logger } from "../logger.js";
import { followTicketReplies } from "./ticket-replies.js";

/** The keys a metadata update merges into the row (`metadata || patch`). */
const mergedPatch = (set: { metadata: { queryChunks: unknown[] } }) =>
  JSON.parse(set.metadata.queryChunks.find((c) => typeof c === "string") as string);

/**
 * Mock db.select() to handle two query patterns, matching on the .from() argument:
 * - db.select().from(ticketProviders).where(...) — returns providers
 * - db.select({...}).from(repos) — returns configured repos (no .where())
 */
function mockDbSelect(providers: any[], configuredRepos: any[] = []) {
  (db.select as any) = vi.fn().mockImplementation(() => ({
    from: vi.fn().mockImplementation((table: any) => {
      if (table === ticketProviders) {
        return {
          where: vi.fn().mockResolvedValue(providers),
        };
      }
      if (table === repos) {
        return Promise.resolve(configuredRepos);
      }
      return { where: vi.fn().mockResolvedValue([]) };
    }),
  }));
}

/** Mock db.update() — captures the set/where calls for assertions. */
function mockDbUpdate() {
  const updateState = { setCalls: [] as any[], whereCalls: [] as any[] };
  (db.update as any) = vi.fn().mockImplementation(() => ({
    set: vi.fn().mockImplementation((values: any) => {
      updateState.setCalls.push(values);
      return {
        where: vi.fn().mockImplementation((clause: any) => {
          updateState.whereCalls.push(clause);
          return Promise.resolve();
        }),
      };
    }),
  }));
  return updateState;
}

describe("ticket-sync-service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Default: no secrets stored
    vi.mocked(retrieveSecret).mockRejectedValue(new Error("Secret not found"));
    // Default: no GitHub App / PAT available (triggers warn but doesn't throw)
    vi.mocked(getGitHubToken).mockRejectedValue(new Error("No GitHub token available"));
  });

  it("syncs new tickets and creates tasks", async () => {
    mockDbSelect([
      {
        id: "p1",
        source: "github",
        config: { repoUrl: "https://github.com/o/r" },
        enabled: true,
        initialSyncAt: new Date("2026-01-01"),
      },
    ]);

    const mockProvider = {
      fetchActionableTickets: vi.fn().mockResolvedValue([
        {
          title: "Fix bug",
          body: "Description",
          source: "github",
          externalId: "123",
          url: "https://github.com/o/r/issues/123",
          labels: [],
          repo: null,
        },
      ]),
      fetchTicketComments: vi.fn().mockResolvedValue([]),
      addComment: vi.fn().mockResolvedValue(undefined),
    };
    vi.mocked(getTicketProvider).mockReturnValue(mockProvider as any);

    // No existing tasks
    vi.mocked(taskService.listTasks).mockResolvedValue([]);

    vi.mocked(taskService.createTask).mockResolvedValue({
      id: "task-1",
      maxRetries: 3,
    } as any);

    const count = await syncAllTickets();

    expect(count).toBe(1);
    expect(taskService.createTask).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Fix bug",
        repoUrl: "https://github.com/o/r",
        agentType: "claude-code",
        ticketSource: "github",
        ticketExternalId: "123",
        metadata: { ticketUrl: "https://github.com/o/r/issues/123", ticketProviderId: "p1" },
      }),
    );
    expect(taskService.transitionTask).toHaveBeenCalledWith("task-1", "queued", "ticket_sync");
    expect(taskQueue.add).toHaveBeenCalled();
    expect(mockProvider.addComment).toHaveBeenCalled();
  });

  it("stamps created tasks with the repo's workspaceId (issue #544)", async () => {
    mockDbSelect([
      {
        id: "p1",
        source: "github",
        config: { repoUrl: "https://github.com/o/r" },
        enabled: true,
        initialSyncAt: new Date("2026-01-01"),
      },
    ]);

    // Repo is configured in a workspace — webhook/poll-created tasks must
    // inherit it or the workspace-scoped UI filters them out.
    vi.mocked(getRepoByUrl).mockResolvedValueOnce({
      id: "repo-1",
      workspaceId: "ws-1",
      defaultAgentType: null,
    } as any);

    vi.mocked(getTicketProvider).mockReturnValue({
      fetchActionableTickets: vi.fn().mockResolvedValue([
        {
          title: "Labeled issue",
          body: "Body",
          source: "github",
          externalId: "321",
          url: "https://github.com/o/r/issues/321",
          labels: ["optio"],
          repo: null,
        },
      ]),
      fetchTicketComments: vi.fn().mockResolvedValue([]),
      addComment: vi.fn().mockResolvedValue(undefined),
    } as any);

    vi.mocked(taskService.listTasks).mockResolvedValue([]);
    vi.mocked(taskService.createTask).mockResolvedValue({ id: "task-1", maxRetries: 3 } as any);

    await syncAllTickets();

    expect(taskService.createTask).toHaveBeenCalledWith(
      expect.objectContaining({
        repoUrl: "https://github.com/o/r",
        workspaceId: "ws-1",
      }),
    );
  });

  it("falls back to a NULL workspaceId when the repo is not configured", async () => {
    mockDbSelect([
      {
        id: "p1",
        source: "github",
        config: { repoUrl: "https://github.com/o/r" },
        enabled: true,
        initialSyncAt: new Date("2026-01-01"),
      },
    ]);

    // getRepoByUrl default mock resolves null (unknown repo)
    vi.mocked(getTicketProvider).mockReturnValue({
      fetchActionableTickets: vi.fn().mockResolvedValue([
        {
          title: "Unknown repo issue",
          body: "",
          source: "github",
          externalId: "654",
          url: "",
          labels: [],
          repo: null,
        },
      ]),
      fetchTicketComments: vi.fn().mockResolvedValue([]),
      addComment: vi.fn().mockResolvedValue(undefined),
    } as any);

    vi.mocked(taskService.listTasks).mockResolvedValue([]);
    vi.mocked(taskService.createTask).mockResolvedValue({ id: "task-2", maxRetries: 3 } as any);

    await syncAllTickets();

    expect(taskService.createTask).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: null }),
    );
  });

  it("skips tickets that already have tasks", async () => {
    mockDbSelect([
      {
        id: "p1",
        source: "github",
        config: { repoUrl: "https://github.com/o/r" },
        enabled: true,
        initialSyncAt: new Date("2026-01-01"),
      },
    ]);

    vi.mocked(getTicketProvider).mockReturnValue({
      fetchActionableTickets: vi.fn().mockResolvedValue([
        {
          title: "Existing",
          body: "",
          source: "github",
          externalId: "123",
          url: "",
          labels: [],
          repo: null,
        },
      ]),
      addComment: vi.fn(),
    } as any);

    // Existing task matches (must include repoUrl for repo-scoped dedup)
    vi.mocked(taskService.listTasks).mockResolvedValue([
      { ticketSource: "github", ticketExternalId: "123", repoUrl: "https://github.com/o/r" },
    ] as any);

    const count = await syncAllTickets();
    expect(count).toBe(0);
    expect(taskService.createTask).not.toHaveBeenCalled();
  });

  it("uses codex agent type when ticket has codex label", async () => {
    mockDbSelect([
      {
        id: "p1",
        source: "github",
        config: { repoUrl: "https://github.com/o/r" },
        enabled: true,
        initialSyncAt: new Date("2026-01-01"),
      },
    ]);

    vi.mocked(getTicketProvider).mockReturnValue({
      fetchActionableTickets: vi.fn().mockResolvedValue([
        {
          title: "Codex task",
          body: "",
          source: "github",
          externalId: "456",
          url: "",
          labels: ["codex"],
          repo: null,
        },
      ]),
      fetchTicketComments: vi.fn().mockResolvedValue([]),
      addComment: vi.fn(),
    } as any);

    vi.mocked(taskService.listTasks).mockResolvedValue([]);
    vi.mocked(taskService.createTask).mockResolvedValue({ id: "t-1", maxRetries: 3 } as any);

    await syncAllTickets();

    expect(taskService.createTask).toHaveBeenCalledWith(
      expect.objectContaining({ agentType: "codex" }),
    );
  });

  it("uses ticket repo URL when available", async () => {
    mockDbSelect(
      [
        {
          id: "p1",
          source: "github",
          config: { repoUrl: "https://github.com/fallback/repo" },
          enabled: true,
          initialSyncAt: new Date("2026-01-01"),
        },
      ],
      [{ repoUrl: "https://github.com/owner/specific-repo" }],
    );

    vi.mocked(getTicketProvider).mockReturnValue({
      fetchActionableTickets: vi.fn().mockResolvedValue([
        {
          title: "Task",
          body: "",
          source: "github",
          externalId: "789",
          url: "",
          labels: [],
          repo: "owner/specific-repo",
        },
      ]),
      fetchTicketComments: vi.fn().mockResolvedValue([]),
      addComment: vi.fn(),
    } as any);

    vi.mocked(taskService.listTasks).mockResolvedValue([]);
    vi.mocked(taskService.createTask).mockResolvedValue({ id: "t-1", maxRetries: 3 } as any);

    await syncAllTickets();

    expect(taskService.createTask).toHaveBeenCalledWith(
      expect.objectContaining({
        repoUrl: "https://github.com/owner/specific-repo",
      }),
    );
  });

  it("skips tickets without repo URL", async () => {
    mockDbSelect([
      {
        id: "p1",
        source: "github",
        config: {},
        enabled: true,
        initialSyncAt: new Date("2026-01-01"),
      },
    ]);

    vi.mocked(getTicketProvider).mockReturnValue({
      fetchActionableTickets: vi.fn().mockResolvedValue([
        {
          title: "No repo",
          body: "",
          source: "github",
          externalId: "999",
          url: "",
          labels: [],
          repo: null,
        },
      ]),
      addComment: vi.fn(),
    } as any);

    vi.mocked(taskService.listTasks).mockResolvedValue([]);

    const count = await syncAllTickets();
    expect(count).toBe(0);
    expect(taskService.createTask).not.toHaveBeenCalled();
  });

  it("handles provider errors gracefully", async () => {
    mockDbSelect([
      { id: "p1", source: "github", config: {}, enabled: true, consecutiveFailures: 0 },
    ]);
    mockDbUpdate();

    vi.mocked(getTicketProvider).mockReturnValue({
      fetchActionableTickets: vi.fn().mockRejectedValue(new Error("API error")),
    } as any);

    const count = await syncAllTickets();
    expect(count).toBe(0);
  });

  it("continues syncing when comment fails", async () => {
    mockDbSelect([
      {
        id: "p1",
        source: "github",
        config: { repoUrl: "https://github.com/o/r" },
        enabled: true,
        initialSyncAt: new Date("2026-01-01"),
      },
    ]);

    vi.mocked(getTicketProvider).mockReturnValue({
      fetchActionableTickets: vi.fn().mockResolvedValue([
        {
          title: "Task",
          body: "",
          source: "github",
          externalId: "111",
          url: "",
          labels: [],
          repo: null,
        },
      ]),
      fetchTicketComments: vi.fn().mockResolvedValue([]),
      addComment: vi.fn().mockRejectedValue(new Error("comment failed")),
    } as any);

    vi.mocked(taskService.listTasks).mockResolvedValue([]);
    vi.mocked(taskService.createTask).mockResolvedValue({ id: "t-1", maxRetries: 3 } as any);

    const count = await syncAllTickets();
    expect(count).toBe(1); // Task still synced despite comment failure
  });

  it("queues the task, and keeps sweeping, when recording it on its claim fails", async () => {
    mockDbSelect([
      {
        id: "p1",
        source: "github",
        config: { repoUrl: "https://github.com/o/r" },
        enabled: true,
        initialSyncAt: new Date("2026-01-01"),
      },
    ]);
    (db.update as any) = vi.fn(() => ({
      set: () => ({ where: () => Promise.reject(new Error("connection reset")) }),
    }));
    const ticket = (externalId: string) => ({
      title: `Task ${externalId}`,
      body: "",
      source: "github",
      externalId,
      url: "",
      labels: [],
      repo: null,
    });
    vi.mocked(getTicketProvider).mockReturnValue({
      fetchActionableTickets: vi.fn().mockResolvedValue([ticket("201"), ticket("202")]),
      fetchTicketComments: vi.fn().mockResolvedValue([]),
      addComment: vi.fn().mockResolvedValue(undefined),
    } as any);
    vi.mocked(taskService.listTasks).mockResolvedValue([]);
    vi.mocked(taskService.createTask)
      .mockResolvedValueOnce({ id: "t-201", maxRetries: 3 } as any)
      .mockResolvedValueOnce({ id: "t-202", maxRetries: 3 } as any);

    expect(await syncAllTickets()).toBe(2);
    expect(taskService.transitionTask).toHaveBeenCalledWith("t-201", "queued", "ticket_sync");
    expect(taskService.transitionTask).toHaveBeenCalledWith("t-202", "queued", "ticket_sync");
  });

  it("queries configuredRepos only once even with multiple providers", async () => {
    mockDbSelect(
      [
        {
          id: "p1",
          source: "github",
          config: { repoUrl: "https://github.com/o/r" },
          enabled: true,
          initialSyncAt: new Date("2026-01-01"),
        },
        {
          id: "p2",
          source: "jira",
          config: { baseUrl: "https://j.example.com", email: "a@b.com" },
          enabled: true,
          initialSyncAt: new Date("2026-01-01"),
        },
      ],
      [{ repoUrl: "https://github.com/o/r" }],
    );

    vi.mocked(getTicketProvider).mockReturnValue({
      fetchActionableTickets: vi.fn().mockResolvedValue([]),
    } as any);

    await syncAllTickets();

    // db.select() should be called exactly twice:
    // 1. providers query (from ticketProviders)
    // 2. configuredRepos query (from repos) — only once, not per provider
    expect(db.select).toHaveBeenCalledTimes(2);
  });

  it("uses provider config baseUrl for GitLab instead of hardcoded default", async () => {
    mockDbSelect(
      [
        {
          id: "p1",
          source: "gitlab",
          config: { baseUrl: "https://gitlab.corp.example.com" },
          enabled: true,
          initialSyncAt: new Date("2026-01-01"),
        },
      ],
      [], // no configured repos — forces URL construction fallback
    );

    vi.mocked(getTicketProvider).mockReturnValue({
      fetchActionableTickets: vi.fn().mockResolvedValue([
        {
          title: "GL task",
          body: "",
          source: "gitlab",
          externalId: "42",
          url: "",
          labels: [],
          repo: "team/project",
        },
      ]),
      fetchTicketComments: vi.fn().mockResolvedValue([]),
      addComment: vi.fn(),
    } as any);

    vi.mocked(taskService.listTasks).mockResolvedValue([]);
    vi.mocked(taskService.createTask).mockResolvedValue({ id: "t-1", maxRetries: 3 } as any);

    await syncAllTickets();

    expect(taskService.createTask).toHaveBeenCalledWith(
      expect.objectContaining({
        repoUrl: "https://gitlab.corp.example.com/team/project",
      }),
    );
  });

  it("merges encrypted credentials from secrets store into provider config", async () => {
    mockDbSelect([
      {
        id: "p1",
        source: "jira",
        config: { baseUrl: "https://j.example.com", email: "a@b.com", label: "optio" },
        enabled: true,
        initialSyncAt: new Date("2026-01-01"),
      },
    ]);

    // Secret contains the sensitive credentials
    vi.mocked(retrieveSecret).mockResolvedValue(JSON.stringify({ apiToken: "secret-token" }));

    vi.mocked(getTicketProvider).mockReturnValue({
      fetchActionableTickets: vi.fn().mockResolvedValue([]),
    } as any);

    await syncAllTickets();

    // The provider should receive the merged config with credentials
    const provider = vi.mocked(getTicketProvider).mock.results[0].value;
    const configPassedToProvider = provider.fetchActionableTickets.mock.calls[0][0];
    expect(configPassedToProvider.apiToken).toBe("secret-token");
    expect(configPassedToProvider.baseUrl).toBe("https://j.example.com");

    // Secret should be retrieved with the provider ID
    expect(retrieveSecret).toHaveBeenCalledWith("ticket-provider:p1", "ticket-provider");
  });

  it("persists last_error and increments consecutive_failures on provider error", async () => {
    mockDbSelect([
      {
        id: "p1",
        source: "github",
        config: { repoUrl: "https://github.com/o/r" },
        enabled: true,
        initialSyncAt: new Date("2026-01-01"),
        consecutiveFailures: 0,
      },
    ]);
    const updateState = mockDbUpdate();

    vi.mocked(getTicketProvider).mockReturnValue({
      fetchActionableTickets: vi.fn().mockRejectedValue(new Error("Bad credentials")),
    } as any);

    await syncAllTickets();

    // Should have called db.update to persist the error
    expect(db.update).toHaveBeenCalled();
    expect(updateState.setCalls[0]).toEqual(
      expect.objectContaining({
        lastError: "Bad credentials",
        consecutiveFailures: 1,
      }),
    );
  });

  it("clears error fields on successful provider sync", async () => {
    mockDbSelect([
      {
        id: "p1",
        source: "github",
        config: { repoUrl: "https://github.com/o/r" },
        enabled: true,
        initialSyncAt: new Date("2026-01-01"),
        consecutiveFailures: 3,
        lastError: "Bad credentials",
        lastErrorAt: new Date(),
      },
    ]);
    const updateState = mockDbUpdate();

    vi.mocked(getTicketProvider).mockReturnValue({
      fetchActionableTickets: vi.fn().mockResolvedValue([]),
    } as any);

    await syncAllTickets();

    // Should reset error fields on success
    expect(db.update).toHaveBeenCalled();
    expect(updateState.setCalls[0]).toEqual(
      expect.objectContaining({
        lastError: null,
        lastErrorAt: null,
        consecutiveFailures: 0,
      }),
    );
  });

  it("auto-disables provider after 5 consecutive failures", async () => {
    mockDbSelect([
      {
        id: "p1",
        source: "github",
        config: { repoUrl: "https://github.com/o/r" },
        enabled: true,
        initialSyncAt: new Date("2026-01-01"),
        consecutiveFailures: 4, // one more will hit 5
      },
    ]);
    const updateState = mockDbUpdate();

    vi.mocked(getTicketProvider).mockReturnValue({
      fetchActionableTickets: vi.fn().mockRejectedValue(new Error("Bad credentials")),
    } as any);

    await syncAllTickets();

    // Should have disabled the provider (enabled: false) on the 5th failure
    expect(db.update).toHaveBeenCalled();
    expect(updateState.setCalls[0]).toEqual(
      expect.objectContaining({
        consecutiveFailures: 5,
        enabled: false,
      }),
    );
  });

  it("falls back to getGitHubToken for GitHub providers without a configured token", async () => {
    mockDbSelect([
      {
        id: "p1",
        source: "github",
        config: { owner: "o", repo: "r" },
        enabled: true,
        initialSyncAt: new Date("2026-01-01"),
      },
    ]);

    vi.mocked(getGitHubToken).mockResolvedValue("ghs_app_installation_token");

    const mockProvider = {
      fetchActionableTickets: vi.fn().mockResolvedValue([]),
    };
    vi.mocked(getTicketProvider).mockReturnValue(mockProvider as any);

    await syncAllTickets();

    expect(getGitHubToken).toHaveBeenCalledWith({ server: true });
    const configPassedToProvider = mockProvider.fetchActionableTickets.mock.calls[0][0];
    expect(configPassedToProvider.token).toBe("ghs_app_installation_token");
  });

  it("does not call getGitHubToken when a token is already supplied via config", async () => {
    mockDbSelect([
      {
        id: "p1",
        source: "github",
        config: { owner: "o", repo: "r", token: "inline-token" },
        enabled: true,
        initialSyncAt: new Date("2026-01-01"),
      },
    ]);

    vi.mocked(getTicketProvider).mockReturnValue({
      fetchActionableTickets: vi.fn().mockResolvedValue([]),
    } as any);

    await syncAllTickets();

    expect(getGitHubToken).not.toHaveBeenCalled();
  });

  it("does not call getGitHubToken when a token is supplied via provider secret", async () => {
    mockDbSelect([
      {
        id: "p1",
        source: "github",
        config: { owner: "o", repo: "r" },
        enabled: true,
        initialSyncAt: new Date("2026-01-01"),
      },
    ]);
    vi.mocked(retrieveSecret).mockResolvedValue(JSON.stringify({ token: "secret-token" }));

    vi.mocked(getTicketProvider).mockReturnValue({
      fetchActionableTickets: vi.fn().mockResolvedValue([]),
    } as any);

    await syncAllTickets();

    expect(getGitHubToken).not.toHaveBeenCalled();
  });

  it("does not call getGitHubToken for non-github providers", async () => {
    mockDbSelect([
      {
        id: "p1",
        source: "jira",
        config: { baseUrl: "https://j.example.com", email: "a@b.com" },
        enabled: true,
        initialSyncAt: new Date("2026-01-01"),
      },
    ]);

    vi.mocked(getTicketProvider).mockReturnValue({
      fetchActionableTickets: vi.fn().mockResolvedValue([]),
    } as any);

    await syncAllTickets();

    expect(getGitHubToken).not.toHaveBeenCalled();
  });

  it("downgrades repeated sync errors to debug level", async () => {
    mockDbSelect([
      {
        id: "p1",
        source: "github",
        config: { repoUrl: "https://github.com/o/r" },
        enabled: true,
        initialSyncAt: new Date("2026-01-01"),
        consecutiveFailures: 2,
        lastError: "Bad credentials",
      },
    ]);
    mockDbUpdate();

    vi.mocked(getTicketProvider).mockReturnValue({
      fetchActionableTickets: vi.fn().mockRejectedValue(new Error("Bad credentials")),
    } as any);

    await syncAllTickets();

    // Repeated failure with same message — should log at debug, not error
    expect(logger.debug).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "github" }),
      expect.stringContaining("sync tickets"),
    );
    // Should NOT have logged at error level
    expect(logger.error).not.toHaveBeenCalled();
  });

  describe("initial sync backfill (issue #579)", () => {
    const backfillTicket = {
      title: "Pre-existing ticket",
      body: "was labeled before the provider was configured",
      source: "github",
      externalId: "42",
      url: "https://github.com/o/r/issues/42",
      labels: [],
      repo: null,
    };

    function mockProviderWithTicket() {
      const provider = {
        fetchActionableTickets: vi.fn().mockResolvedValue([backfillTicket]),
        fetchTicketComments: vi.fn().mockResolvedValue([]),
        addComment: vi.fn().mockResolvedValue(undefined),
      };
      vi.mocked(getTicketProvider).mockReturnValue(provider as any);
      return provider;
    }

    it("first sync creates backfill tasks pending, without queueing or commenting", async () => {
      // initialSyncAt is null → this is the provider's first sweep
      mockDbSelect([
        {
          id: "p1",
          source: "github",
          config: { repoUrl: "https://github.com/o/r" },
          enabled: true,
          initialSyncAt: null,
        },
      ]);
      const updates = mockDbUpdate();
      const provider = mockProviderWithTicket();
      vi.mocked(taskService.listTasks).mockResolvedValue([]);
      vi.mocked(taskService.createTask).mockResolvedValue({ id: "t1", maxRetries: 2 } as any);

      const count = await syncAllTickets();

      // The task exists (visible for review) but was never started …
      expect(count).toBe(1);
      expect(taskService.createTask).toHaveBeenCalledTimes(1);
      expect(taskService.transitionTask).not.toHaveBeenCalled();
      expect(taskQueue.add).not.toHaveBeenCalled();
      // … nothing was announced on the ticket …
      expect(provider.addComment).not.toHaveBeenCalled();
      // … and the sweep stamped initial_sync_at so the next sync auto-queues.
      expect(updates.setCalls.some((s) => s.initialSyncAt instanceof Date)).toBe(true);
    });

    it("stamps initial_sync_at even when the first sweep matches nothing", async () => {
      mockDbSelect([
        {
          id: "p1",
          source: "github",
          config: { repoUrl: "https://github.com/o/r" },
          enabled: true,
          initialSyncAt: null,
        },
      ]);
      const updates = mockDbUpdate();
      vi.mocked(getTicketProvider).mockReturnValue({
        fetchActionableTickets: vi.fn().mockResolvedValue([]),
      } as any);

      const count = await syncAllTickets();

      expect(count).toBe(0);
      expect(updates.setCalls.some((s) => s.initialSyncAt instanceof Date)).toBe(true);
    });

    it("does not stamp initial_sync_at when the first sweep fails", async () => {
      mockDbSelect([
        {
          id: "p1",
          source: "github",
          config: { repoUrl: "https://github.com/o/r" },
          enabled: true,
          initialSyncAt: null,
          consecutiveFailures: 0,
        },
      ]);
      const updates = mockDbUpdate();
      vi.mocked(getTicketProvider).mockReturnValue({
        fetchActionableTickets: vi.fn().mockRejectedValue(new Error("API error")),
      } as any);

      await syncAllTickets();

      // The failure bookkeeping ran, but no initialSyncAt stamp — the next
      // successful sync is still treated as the initial backfill sweep.
      expect(updates.setCalls.every((s) => !("initialSyncAt" in s))).toBe(true);
    });

    it("syncs after the initial sweep queue tasks as before", async () => {
      mockDbSelect([
        {
          id: "p1",
          source: "github",
          config: { repoUrl: "https://github.com/o/r" },
          enabled: true,
          initialSyncAt: new Date("2026-01-01"),
        },
      ]);
      mockDbUpdate();
      const provider = mockProviderWithTicket();
      vi.mocked(taskService.listTasks).mockResolvedValue([]);
      vi.mocked(taskService.createTask).mockResolvedValue({ id: "t1", maxRetries: 2 } as any);

      const count = await syncAllTickets();

      expect(count).toBe(1);
      expect(taskService.transitionTask).toHaveBeenCalledWith("t1", "queued", "ticket_sync");
      expect(taskQueue.add).toHaveBeenCalledTimes(1);
      expect(provider.addComment).toHaveBeenCalledTimes(1);
    });
  });
});

describe("GitLab group ticket calls", () => {
  it("sends a group's ticket calls to the ticket's own project", () => {
    expect(
      ticketCallConfig({ source: "gitlab", repo: "platform/tools/app" }, { groupPath: "platform" }),
    ).toEqual({ groupPath: "platform", projectPath: "platform/tools/app" });
    const projectConfig = { projectPath: "g/p" };
    expect(ticketCallConfig({ source: "gitlab", repo: "g/p" }, projectConfig)).toBe(projectConfig);
    expect(ticketCallConfig({ source: "github", repo: "a/b" }, {})).toEqual({});
  });
});

describe("fetchTaskTicketAttachments", () => {
  const linearProvider = { id: "p1", source: "linear", config: { teamId: "t" }, enabled: true };
  const task = {
    prompt: "Fix it [cashout (new).riv](https://uploads.linear.app/o/1/f)",
    ticketSource: "linear",
    metadata: { ticketUrl: "https://linear.app/o/issue/DS-1", ticketProviderId: "p1" },
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("downloads with the credentials of the provider the task came from, from its prompt and the run's", async () => {
    mockDbSelect([linearProvider]);
    vi.mocked(retrieveSecret).mockResolvedValueOnce(JSON.stringify({ apiKey: "lin_key" }));
    const riv = {
      label: "cashout (new).riv",
      name: "cashout-new.riv",
      sourceUrl: "https://uploads.linear.app/o/1/f",
      data: Buffer.from("RIVE"),
    };
    const fetchTicketAttachments = vi.fn().mockResolvedValue([riv]);
    vi.mocked(getTicketProvider).mockReturnValue({ fetchTicketAttachments } as any);
    const reply = "#### Reply c9 by Frida\n> New file: [v2.riv](https://uploads.linear.app/o/2/g)";

    await expect(fetchTaskTicketAttachments(task, reply)).resolves.toEqual([riv]);
    expect(retrieveSecret).toHaveBeenCalledWith("ticket-provider:p1", "ticket-provider");
    expect(fetchTicketAttachments).toHaveBeenCalledWith(`${task.prompt}\n\n${reply}`, {
      teamId: "t",
      apiKey: "lin_key",
    });
  });

  it("is empty for a task that did not come from a provider", async () => {
    mockDbSelect([linearProvider]);
    await expect(fetchTaskTicketAttachments({ ...task, metadata: {} })).resolves.toEqual([]);
    expect(db.select).not.toHaveBeenCalled();
  });

  it("is empty when the provider is gone or another source, and says so when reading fails", async () => {
    mockDbSelect([]);
    await expect(fetchTaskTicketAttachments(task)).resolves.toEqual([]);

    mockDbSelect([{ ...linearProvider, source: "jira" }]);
    await expect(fetchTaskTicketAttachments(task)).resolves.toEqual([]);

    mockDbSelect([linearProvider]);
    vi.mocked(retrieveSecret).mockResolvedValueOnce(JSON.stringify({ apiKey: "lin_key" }));
    vi.mocked(getTicketProvider).mockReturnValue({
      fetchTicketAttachments: vi.fn().mockRejectedValue(new Error("network down")),
    } as any);
    await expect(fetchTaskTicketAttachments(task)).resolves.toEqual([
      {
        sourceUrl: "",
        label: "the ticket's attachments",
        name: "",
        error: "couldn't be read: network down",
      },
    ]);
    expect(logger.warn).toHaveBeenCalled();
  });
});

describe("asking on the ticket and continuing on its answer", () => {
  const linearProvider = {
    id: "p1",
    source: "linear",
    config: { repoUrl: "https://github.com/o/r" },
    enabled: true,
    initialSyncAt: new Date("2026-01-01"),
  };
  const askedAt = "2026-11-17T21:30:00.000Z";
  const waitingTask = {
    id: "t1",
    ticketSource: "linear",
    ticketExternalId: "DS-1",
    repoUrl: "https://github.com/o/r",
    state: "needs_attention",
    resultSummary: "Not a simple task: FR3 is open.",
    metadata: { ticketProviderId: "p1", ticketQuestionAt: askedAt, ticketQuestionRounds: 1 },
  };
  const ticket = {
    title: "Track the prompt result",
    body: "",
    source: "linear",
    externalId: "DS-1",
    url: "https://linear.app/o/issue/DS-1",
    labels: ["optio"],
    repo: null,
  };

  function mockLinear(comments: { author: string; body: string; createdAt: string }[]) {
    const provider = {
      fetchActionableTickets: vi.fn().mockResolvedValue([ticket]),
      fetchTicketComments: vi.fn().mockResolvedValue(comments),
      addComment: vi.fn().mockResolvedValue(undefined),
    };
    vi.mocked(getTicketProvider).mockReturnValue(provider as any);
    return provider;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(retrieveSecret).mockRejectedValue(new Error("Secret not found"));
    vi.mocked(getGitHubToken).mockRejectedValue(new Error("No GitHub token available"));
  });

  it("redacts the token formats an agent pod can hold", () => {
    expect(
      redactSecrets("a github_pat_11AB_cd b sk-ant-oat01-x_Y-z c lin_api_Q1 d xoxb-1234567890-abc"),
    ).toBe("a [redacted] b [redacted] c [redacted] d [redacted]");
  });

  it("posts the report without secrets and waits for an answer", async () => {
    mockDbSelect([linearProvider]);
    const updates = mockDbUpdate();
    const provider = mockLinear([]);
    vi.mocked(taskService.getTask).mockResolvedValue({
      ...waitingTask,
      metadata: { ticketProviderId: "p1" },
    } as any);

    await askOnTicket("t1", "Not a simple task. Found github_pat_11ABCdef in env.");

    const [ticketId, body] = provider.addComment.mock.calls[0];
    expect(ticketId).toBe("DS-1");
    expect(body).toContain("[redacted]");
    expect(body).not.toContain("github_pat_");
    expect(body).toContain("Reply on this ticket");
    expect(updates.setCalls.map(mergedPatch)).toEqual([
      { ticketQuestionAt: expect.any(String), ticketQuestionRounds: 1 },
    ]);
  });

  it("stops waiting for answers after the last round", async () => {
    mockDbSelect([linearProvider]);
    const updates = mockDbUpdate();
    const provider = mockLinear([]);
    vi.mocked(taskService.getTask).mockResolvedValue({
      ...waitingTask,
      metadata: { ticketProviderId: "p1", ticketQuestionRounds: 3 },
    } as any);

    await askOnTicket("t1", "Still not simple.");

    expect(provider.addComment.mock.calls[0][1]).toContain("will not continue on its own");
    expect(updates.setCalls).toEqual([]);
  });

  it("follows the replies of linked tasks itself, not through the import's ticket list", async () => {
    mockDbSelect([linearProvider]);
    const provider = mockLinear([]);
    vi.mocked(taskService.listTasks).mockResolvedValue([waitingTask] as any);

    await syncAllTickets();

    expect(taskService.createTask).not.toHaveBeenCalled();
    expect(provider.fetchTicketComments).not.toHaveBeenCalled();
    expect(taskService.transitionTask).not.toHaveBeenCalled();
    expect(followTicketReplies).toHaveBeenCalledWith(
      linearProvider,
      { provider, config: linearProvider.config },
      new Set(["DS-1"]),
    );

    vi.mocked(followTicketReplies).mockClear();
    provider.fetchActionableTickets.mockRejectedValue(new Error("Linear is down"));
    await syncAllTickets();
    expect(followTicketReplies).toHaveBeenCalledWith(
      linearProvider,
      { provider, config: linearProvider.config },
      new Set(),
    );
  });

  const prUrl = "https://github.com/o/r/pull/7";

  it("announces the opened PR on the ticket with the report, without secrets", async () => {
    mockDbSelect([linearProvider]);
    const updates = mockDbUpdate();
    const provider = mockLinear([]);
    vi.mocked(taskService.getTask).mockResolvedValue({
      ...waitingTask,
      state: "pr_opened",
      metadata: { ticketProviderId: "p1" },
    } as any);

    await announcePrOnTicket(
      "t1",
      prUrl,
      "Sign-off needed: Rewards impact. Saw ghp_abcdefghijklmnopqrstuvwxyz0123",
    );

    const [ticketId, body] = provider.addComment.mock.calls[0];
    expect(ticketId).toBe("DS-1");
    expect(body.startsWith("🤖 **Optio** opened a pull request")).toBe(true);
    expect(body).toContain(prUrl);
    expect(body).toContain("Rewards impact");
    expect(body).not.toContain("ghp_");
    expect(body).toContain("Reply in this thread to ask for a change");
    expect(updates.setCalls.map(mergedPatch)).toEqual([{ ticketPrAlertUrl: prUrl }]);
  });

  it("announces each PR once, and only for tasks that came from a ticket", async () => {
    mockDbSelect([linearProvider]);
    const updates = mockDbUpdate();
    const provider = mockLinear([]);
    vi.mocked(taskService.getTask).mockResolvedValueOnce({
      ...waitingTask,
      metadata: { ticketProviderId: "p1", ticketPrAlertUrl: prUrl },
    } as any);
    vi.mocked(taskService.getTask).mockResolvedValueOnce({
      ...waitingTask,
      ticketExternalId: null,
    } as any);

    await announcePrOnTicket("t1", prUrl, "Fix pushed.");
    await announcePrOnTicket("t1", prUrl, "Fix pushed.");

    expect(provider.addComment).not.toHaveBeenCalled();
    expect(updates.setCalls).toEqual([]);
  });

  it("names the attachments Optio couldn't use when it asks, and when a PR opens without them", async () => {
    mockDbSelect([linearProvider]);
    mockDbUpdate();
    const provider = mockLinear([]);
    const ticketAttachmentsMissing = [
      {
        name: "cashout-new.riv",
        label: "cashout (new).riv",
        reason: "the server answered HTTP 401",
      },
    ];
    vi.mocked(taskService.getTask).mockResolvedValue({
      ...waitingTask,
      metadata: { ticketProviderId: "p1", ticketAttachmentsMissing },
    } as any);

    await askOnTicket("t1", "Blocked: the ticket's cashout (new).riv couldn't be downloaded.");
    await announcePrOnTicket("t1", prUrl, "Built the rest.");

    for (const [, body] of provider.addComment.mock.calls) {
      expect(body).toContain(
        "**Attachments Optio couldn't use:** `cashout (new).riv` (the server answered HTTP 401).",
      );
    }
    expect(provider.addComment).toHaveBeenCalledTimes(2);
  });
});
