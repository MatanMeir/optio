import type { Ticket, TicketComment, TicketSource, TicketProviderConfig } from "@optio/shared";

export interface TicketImage {
  name: string;
  sourceUrl: string;
  data: Buffer;
}

export interface TicketThread {
  /** Whether the ticket still matches the sync filter (label, not done or canceled). */
  actionable: boolean;
  /** Every comment, replies included, with ids and parents. */
  comments: TicketComment[];
}

export interface TicketProvider {
  readonly source: TicketSource;

  /** Fetch tickets that match the configured filters */
  fetchActionableTickets(config: TicketProviderConfig): Promise<Ticket[]>;

  /** Fetch comments for a single ticket */
  fetchTicketComments(ticketId: string, config: TicketProviderConfig): Promise<TicketComment[]>;

  /** One ticket's comments and whether it is still actionable; null when it doesn't exist. */
  fetchTicketThread?(ticketId: string, config: TicketProviderConfig): Promise<TicketThread | null>;

  /**
   * Post a comment on a ticket, under `parentId` on providers with threads.
   * Resolves to the new comment's id where the provider returns one.
   */
  addComment(
    ticketId: string,
    comment: string,
    config: TicketProviderConfig,
    parentId?: string,
  ): Promise<string | void>;

  /**
   * Where one ticket stands, for a badge: open / in progress / done /
   * canceled. Providers whose API has no cheap single-ticket read leave it out.
   */
  fetchTicketState?(
    ticketId: string,
    config: TicketProviderConfig,
  ): Promise<"open" | "in_progress" | "done" | "canceled">;

  /**
   * The images a ticket body links to that need the provider's credentials to
   * open, downloaded so an agent without them can see the images. Best-effort:
   * an image that can't be downloaded is left out.
   */
  fetchTicketImages?(body: string, config: TicketProviderConfig): Promise<TicketImage[]>;

  /** Update ticket state */
  updateState(
    ticketId: string,
    state: "open" | "closed",
    config: TicketProviderConfig,
  ): Promise<void>;
}
