import { LinearClient, parseLinearError, type LinearErrorRaw } from "@linear/sdk";
import {
  TicketSource,
  DEFAULT_TICKET_LABEL,
  DEFAULT_MAX_TICKET_PAGES,
  type Ticket,
  type TicketComment,
  type TicketProviderConfig,
} from "@optio/shared";
import type { TicketImage, TicketProvider, TicketThread } from "./types.js";

const MAX_COMMENT_PAGES = 20;
const THREAD_QUERY = `query OptioTicketThread($id: String!, $after: String) {
  issue(id: $id) {
    state { type }
    labels { nodes { name } }
    comments(first: 100, after: $after) {
      nodes { id body createdAt parent { id } user { name displayName } }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;
const COMMENT_CREATE = `mutation OptioComment($input: CommentCreateInput!) {
  commentCreate(input: $input) { comment { id } }
}`;

interface ThreadPage {
  issue: {
    state: { type: string } | null;
    labels: { nodes: { name: string }[] };
    comments: {
      nodes: {
        id: string;
        body: string;
        createdAt: string;
        parent: { id: string } | null;
        user: { name?: string; displayName?: string } | null;
      }[];
      pageInfo: { hasNextPage: boolean; endCursor?: string };
    };
  };
}

const LINEAR_UPLOAD_URL = /https:\/\/uploads\.linear\.app\/[^\s)"'<>\]]+/g;
const MAX_TICKET_IMAGES = 10;
const MAX_TICKET_IMAGE_BYTES = 5 * 1024 * 1024;
const IMAGE_EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
};

export interface LinearProviderConfig extends TicketProviderConfig {
  apiKey: string;
  teamId?: string;
  projectId?: string;
  label?: string;
  /** Max pages to fetch (default: DEFAULT_MAX_TICKET_PAGES). Set to prevent runaway pagination. */
  maxPages?: number;
}

/** A raw GraphQL call, its errors typed the way the SDK's own calls type them. */
async function request<T>(
  client: LinearClient,
  query: string,
  variables: Record<string, unknown>,
): Promise<T> {
  try {
    return await client.client.request<T, Record<string, unknown>>(query, variables);
  } catch (err) {
    throw parseLinearError(err as LinearErrorRaw);
  }
}

function asLinearConfig(config: TicketProviderConfig): LinearProviderConfig {
  const c = config as LinearProviderConfig;
  if (!c.apiKey) {
    throw new Error("Linear provider requires apiKey in config");
  }
  return c;
}

export class LinearTicketProvider implements TicketProvider {
  readonly source = TicketSource.LINEAR;

  async fetchActionableTickets(config: TicketProviderConfig): Promise<Ticket[]> {
    const linearConfig = asLinearConfig(config);
    const client = new LinearClient({ apiKey: linearConfig.apiKey });
    const label = linearConfig.label ?? DEFAULT_TICKET_LABEL;
    const maxPages = linearConfig.maxPages ?? DEFAULT_MAX_TICKET_PAGES;

    const filter = {
      labels: { name: { eq: label } },
      state: { type: { nin: ["completed", "canceled"] } },
      ...(linearConfig.teamId ? { team: { id: { eq: linearConfig.teamId } } } : {}),
    };

    const allTickets: Ticket[] = [];
    let afterCursor: string | undefined;
    let pageCount = 0;

    while (pageCount < maxPages) {
      const issues = await client.issues({
        filter,
        first: 50,
        ...(afterCursor ? { after: afterCursor } : {}),
      });

      for (const issue of issues.nodes) {
        allTickets.push({
          externalId: issue.identifier,
          source: TicketSource.LINEAR,
          title: issue.title,
          body: issue.description ?? "",
          url: issue.url,
          labels: [],
          assignee: undefined,
          repo: undefined,
          metadata: {
            id: issue.id,
            identifier: issue.identifier,
            priority: issue.priority,
            createdAt: issue.createdAt,
          },
        });
      }

      if (!issues.pageInfo.hasNextPage) break;
      afterCursor = issues.pageInfo.endCursor;
      pageCount++;
    }

    return allTickets;
  }

  async fetchTicketComments(
    ticketId: string,
    config: TicketProviderConfig,
  ): Promise<TicketComment[]> {
    return (await this.fetchTicketThread(ticketId, config))?.comments ?? [];
  }

  async fetchTicketThread(
    ticketId: string,
    config: TicketProviderConfig,
  ): Promise<TicketThread | null> {
    const linearConfig = asLinearConfig(config);
    const client = new LinearClient({ apiKey: linearConfig.apiKey });
    const label = linearConfig.label ?? DEFAULT_TICKET_LABEL;
    const comments: TicketComment[] = [];
    let actionable = false;
    let after: string | undefined;
    for (let page = 0; page < MAX_COMMENT_PAGES; page++) {
      let data: ThreadPage;
      try {
        data = await request<ThreadPage>(client, THREAD_QUERY, { id: ticketId, after });
      } catch (err) {
        if ((err as { type?: string }).type === "InvalidInput") return null;
        throw err;
      }
      const { issue } = data;
      if (page === 0) {
        actionable =
          issue.labels.nodes.some((l) => l.name === label) &&
          !["completed", "canceled"].includes(issue.state?.type ?? "");
      }
      for (const c of issue.comments.nodes) {
        comments.push({
          id: c.id,
          parentId: c.parent?.id,
          author: c.user?.name ?? c.user?.displayName ?? "unknown",
          body: c.body,
          createdAt: c.createdAt,
        });
      }
      if (!issue.comments.pageInfo.hasNextPage) return { actionable, comments };
      after = issue.comments.pageInfo.endCursor;
    }
    throw new Error(`Linear issue ${ticketId} has more than ${MAX_COMMENT_PAGES * 100} comments`);
  }

  async fetchTicketState(
    ticketId: string,
    config: TicketProviderConfig,
  ): Promise<"open" | "in_progress" | "done" | "canceled"> {
    const linearConfig = asLinearConfig(config);
    const client = new LinearClient({ apiKey: linearConfig.apiKey });
    const issue = await this.findIssueByIdentifier(client, ticketId);
    if (!issue) throw new Error(`Linear issue ${ticketId} not found`);
    const state = await issue.state;
    switch (state?.type) {
      case "started":
        return "in_progress";
      case "completed":
        return "done";
      case "canceled":
        return "canceled";
      default:
        return "open";
    }
  }

  private async findIssueByIdentifier(client: LinearClient, identifier: string) {
    try {
      return await client.issue(identifier);
    } catch (err) {
      if ((err as { type?: string }).type === "InvalidInput") return null;
      throw err;
    }
  }

  async fetchTicketImages(body: string, config: TicketProviderConfig): Promise<TicketImage[]> {
    const { apiKey } = asLinearConfig(config);
    const urls = [...new Set(body.match(LINEAR_UPLOAD_URL) ?? [])].slice(0, MAX_TICKET_IMAGES);
    const images: TicketImage[] = [];
    for (const url of urls) {
      try {
        const res = await fetch(url, {
          headers: { Authorization: apiKey },
          signal: AbortSignal.timeout(15_000),
        });
        const type = res.headers.get("content-type")?.split(";")[0].trim() ?? "";
        const ext = IMAGE_EXTENSIONS[type];
        if (!res.ok || !ext || Number(res.headers.get("content-length")) > MAX_TICKET_IMAGE_BYTES) {
          continue;
        }
        const data = Buffer.from(await res.arrayBuffer());
        if (data.length > MAX_TICKET_IMAGE_BYTES) continue;
        images.push({ name: `${images.length + 1}.${ext}`, sourceUrl: url, data });
      } catch {
        continue;
      }
    }
    return images;
  }

  async addComment(
    ticketId: string,
    comment: string,
    config: TicketProviderConfig,
    parentId?: string,
  ): Promise<string | void> {
    const linearConfig = asLinearConfig(config);
    const client = new LinearClient({ apiKey: linearConfig.apiKey });

    const issue = await this.findIssueByIdentifier(client, ticketId);
    if (!issue) return;

    const data = await request<{ commentCreate: { comment: { id: string } } }>(
      client,
      COMMENT_CREATE,
      { input: { issueId: issue.id, body: comment, ...(parentId ? { parentId } : {}) } },
    );
    return data.commentCreate.comment.id;
  }

  async updateState(
    ticketId: string,
    state: "open" | "closed",
    config: TicketProviderConfig,
  ): Promise<void> {
    const linearConfig = asLinearConfig(config);
    const client = new LinearClient({ apiKey: linearConfig.apiKey });

    const issue = await this.findIssueByIdentifier(client, ticketId);
    if (!issue) return;

    if (state === "closed") {
      // Find the "Done" state for the team
      const team = await issue.team;
      if (team) {
        const states = await team.states();
        const doneState = states.nodes.find((s) => s.type === "completed");
        if (doneState) {
          await issue.update({ stateId: doneState.id });
        }
      }
    }
  }
}
