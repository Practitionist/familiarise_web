/**
 * The bulk staging calls a suite's `lib/email/deliver` mock must answer, routed through the
 * suite's own per-message `stage` spy so its assertions read each staged message as before.
 */
type StageSpy = (
  message: never,
  emailType: string,
  opts: { tx: unknown; entityRef: string },
) => Promise<unknown>;

export function bulkStagingVia(stage: StageSpy) {
  return {
    screenForStaging: async (messages: unknown[]) =>
      messages.map((message) => ({ message, verdict: {} })),
    stageScreened: async (
      tx: unknown,
      screened: { message: never }[],
      emailType: string,
      entityRef: string,
    ) => {
      const staged: unknown[] = [];
      for (const { message } of screened) {
        staged.push(await stage(message, emailType, { tx, entityRef }));
      }
      return staged;
    },
  };
}
