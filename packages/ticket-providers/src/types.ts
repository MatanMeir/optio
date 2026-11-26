import type { Ticket, TicketComment, TicketSource, TicketProviderConfig } from "@optio/shared";

/** A file a ticket links to: downloaded with the provider's credentials, or why it couldn't be. */
export interface TicketAttachment {
  /** The link as the ticket has it. */
  sourceUrl: string;
  /** What the ticket calls the file: the link's text, else the server's file name. */
  label: string;
  /** Path-safe and unique among the run's attachments, with an extension. */
  name: string;
  contentType?: string;
  data?: Buffer;
  sha256?: string;
  error?: string;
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
   * The files `text` links to that need the provider's credentials to open,
   * downloaded so an agent without them can use them. One entry per file; a
   * file that can't be downloaded says why instead of being left out.
   */
  fetchTicketAttachments?(text: string, config: TicketProviderConfig): Promise<TicketAttachment[]>;

  /** Update ticket state */
  updateState(
    ticketId: string,
    state: "open" | "closed",
    config: TicketProviderConfig,
  ): Promise<void>;
}
