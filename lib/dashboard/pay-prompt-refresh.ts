/** How often a read that shows a pay prompt re-reads, while the tab is visible. */
export const AWAITING_PAYMENT_POLL_MS = 15_000;

/**
 * Refresh options for a read that can show a pay prompt: while it does, it
 * polls and refetches on every return, fresh or not, so a capture made
 * elsewhere replaces the prompt.
 */
export function payPromptRefresh<TData>(
  showsPayPrompt: (data: TData | undefined) => boolean,
): {
  refetchOnWindowFocus: (query: {
    state: { data: TData | undefined };
  }) => boolean | "always";
  refetchInterval: (query: {
    state: { data: TData | undefined };
  }) => number | false;
} {
  return {
    refetchOnWindowFocus: (query) =>
      showsPayPrompt(query.state.data) ? "always" : true,
    refetchInterval: (query) =>
      showsPayPrompt(query.state.data) ? AWAITING_PAYMENT_POLL_MS : false,
  };
}
