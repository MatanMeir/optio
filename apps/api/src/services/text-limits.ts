export const TEXT_LIMITS = {
  reviewSummary: 1000,
  reviewComment: 400,
  reviewComments: 5,
  reply: 400,
  prAlert: 600,
  ticketReport: 1500,
};

/** Text over `max` characters, cut back to its last full line or sentence. */
export function clip(text: string, max: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  const head = trimmed.slice(0, max - 1);
  const cut = Math.max(head.lastIndexOf("\n"), head.lastIndexOf(". ") + 1);
  return `${(cut >= max / 2 ? head.slice(0, cut) : head).trimEnd()}…`;
}
