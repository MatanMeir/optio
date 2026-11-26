import { LinearClient, parseLinearError, type LinearErrorRaw } from "@linear/sdk";
import {
  TicketSource,
  DEFAULT_TICKET_LABEL,
  DEFAULT_MAX_TICKET_PAGES,
  type Ticket,
  type TicketComment,
  type TicketProviderConfig,
} from "@optio/shared";
import type { TicketAttachment, TicketProvider, TicketThread } from "./types.js";
import { downloadAttachment, safeFileName, sha256, uniqueFileName } from "./attachments.js";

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

const UPLOAD_HOST = "uploads.linear.app";
const LINEAR_UPLOAD_URL = /https:\/\/uploads\.linear\.app\/[^\s)"'<>\]]+/g;
const LABELED_UPLOAD = /\[([^\]\n]*)\]\((https:\/\/uploads\.linear\.app\/[^\s)"'<>\]]+)\)/g;
const MAX_ATTACHMENTS = 20;
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const MAX_TOTAL_ATTACHMENT_BYTES = 50 * 1024 * 1024;
const ATTACHMENT_TIMEOUT_MS = 30_000;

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

  /**
   * Every Linear upload `text` links to (images, Rive files, source and text
   * files alike), downloaded with the API key, which stays here. Upload URLs
   * have no extension: a file is named after the server's file name, else the
   * Markdown link's text, with an extension from its content type when the
   * name has none.
   */
  async fetchTicketAttachments(
    text: string,
    config: TicketProviderConfig,
  ): Promise<TicketAttachment[]> {
    const urls = [...new Set(text.match(LINEAR_UPLOAD_URL) ?? [])];
    if (urls.length === 0) return [];
    const { apiKey } = asLinearConfig(config);
    const labels = new Map<string, string>();
    for (const [, label, url] of text.matchAll(LABELED_UPLOAD)) {
      if (label.trim() && !labels.has(url)) labels.set(url, label.trim());
    }
    const taken = new Set<string>();
    let budget = MAX_TOTAL_ATTACHMENT_BYTES;
    const attachments: TicketAttachment[] = [];
    for (const [i, url] of urls.entries()) {
      const label = labels.get(url) ?? "";
      const failed = (error: string) =>
        attachments.push({ sourceUrl: url, label, name: safeFileName(label), error });
      if (i >= MAX_ATTACHMENTS) {
        failed(`over the limit of ${MAX_ATTACHMENTS} attachments per run`);
        continue;
      }
      if (budget <= 0) {
        failed(`over the limit of ${MAX_TOTAL_ATTACHMENT_BYTES} bytes of attachments per run`);
        continue;
      }
      try {
        const file = await downloadAttachment(
          url,
          { Authorization: apiKey },
          {
            host: UPLOAD_HOST,
            maxBytes: Math.min(MAX_ATTACHMENT_BYTES, budget),
            timeoutMs: ATTACHMENT_TIMEOUT_MS,
            maxRedirects: 3,
          },
        );
        budget -= file.data.length;
        attachments.push({
          sourceUrl: url,
          label: label || file.fileName || "",
          name: uniqueFileName(safeFileName(file.fileName || label, file.contentType), taken),
          contentType: file.contentType,
          data: file.data,
          sha256: sha256(file.data),
        });
      } catch (err) {
        failed((err as Error).message);
      }
    }
    return attachments;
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
