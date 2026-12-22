/** The booking and payout-account models `scrubUser` counts and updates, answering as for a user with nothing held. */
export function quietBookingModels() {
  const none = () => jest.fn(async () => ({ count: 0 }));
  return {
    payoutAccount: { updateMany: none() },
    learnerProfile: { updateMany: none() },
    trial: { updateMany: none(), count: jest.fn(async () => 0) },
    consultation: { updateMany: none(), count: jest.fn(async () => 0) },
    mentorship: { count: jest.fn(async () => 0) },
    appointment: { count: jest.fn(async () => 0) },
    // An ended collaboration marks the plan's chats in the scrub's transaction.
    chatChannelDirtyMark: { createMany: jest.fn() },
  };
}

/** The collaborator model for a user on one webinar team: the scrub ends the row as REMOVED. */
export function endedCollaboratorModel() {
  return {
    findMany: jest.fn(async () => [{ id: "c-1" }]),
    updateManyAndReturn: jest.fn(async () => [
      {
        id: "c-1",
        expertProfileId: "cp-1",
        webinarPlanId: "wp-1",
        classPlanId: null,
        status: "REMOVED",
        acceptedAt: new Date("2026-11-01T00:00:00Z"),
      },
    ]),
  };
}

/** The client `scrubUser` is handed: it opens one transaction on `tx` and reads the user, memberships and payout accounts as an unerased user's. */
export function erasureClient<Outbox>(
  tx: unknown,
  streamRevocationOutbox: Outbox,
  userRow: Record<string, unknown> = {},
) {
  return {
    user: {
      findUnique: jest.fn(async () => ({
        id: "u1",
        erasedAt: null,
        pseudonymousId: null,
        ...userRow,
      })),
    },
    orgMembership: { findMany: jest.fn(async () => []) },
    payoutAccount: { findMany: jest.fn(async () => []) },
    streamRevocationOutbox,
    $transaction: jest.fn(async (fn: (t: unknown) => Promise<unknown>) =>
      fn(tx),
    ),
  };
}

/** A transaction's raw reads: the scrub's membership lock finds none, any other lock read finds its row. */
export function lockReads() {
  return jest.fn(async (sql: TemplateStringsArray, ..._values: unknown[]) =>
    sql.join("").includes('"OrgMembership"') ? [] : [{ ready: true }],
  );
}
