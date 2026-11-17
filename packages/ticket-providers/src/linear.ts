import { LinearClient } from "@linear/sdk";
import {
  TicketSource,
  DEFAULT_TICKET_LABEL,
  DEFAULT_MAX_TICKET_PAGES,
  type Ticket,
  type TicketComment,
  type TicketProviderConfig,
} from "@optio/shared";
import type { TicketImage, TicketProvider } from "./types.js";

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
    const linearConfig = asLinearConfig(config);
    const client = new LinearClient({ apiKey: linearConfig.apiKey });

    const issue = await this.findIssueByIdentifier(client, ticketId);
    if (!issue) return [];

    const comments = await issue.comments({ first: 30 });
    const results: TicketComment[] = [];

    for (const c of comments.nodes) {
      const user = await c.user;
      results.push({
        author: user?.name ?? user?.displayName ?? "unknown",
        body: c.body,
        createdAt: typeof c.createdAt === "string" ? c.createdAt : c.createdAt.toISOString(),
      });
    }

    return results;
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
    // Search by the identifier string (e.g., "ENG-123")
    const results = await client.issueSearch({
      query: identifier,
      first: 5,
    });
    return results.nodes.find((issue) => issue.identifier === identifier) ?? null;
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

  async addComment(ticketId: string, comment: string, config: TicketProviderConfig): Promise<void> {
    const linearConfig = asLinearConfig(config);
    const client = new LinearClient({ apiKey: linearConfig.apiKey });

    const issue = await this.findIssueByIdentifier(client, ticketId);
    if (!issue) return;

    await client.createComment({
      issueId: issue.id,
      body: comment,
    });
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
