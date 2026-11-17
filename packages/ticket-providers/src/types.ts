import type { Ticket, TicketComment, TicketSource, TicketProviderConfig } from "@optio/shared";

export interface TicketImage {
  name: string;
  sourceUrl: string;
  data: Buffer;
}

export interface TicketProvider {
  readonly source: TicketSource;

  /** Fetch tickets that match the configured filters */
  fetchActionableTickets(config: TicketProviderConfig): Promise<Ticket[]>;

  /** Fetch comments for a single ticket */
  fetchTicketComments(ticketId: string, config: TicketProviderConfig): Promise<TicketComment[]>;

  /** Post a comment on a ticket */
  addComment(ticketId: string, comment: string, config: TicketProviderConfig): Promise<void>;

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
