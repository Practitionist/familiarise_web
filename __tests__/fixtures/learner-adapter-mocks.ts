/**
 * Module stand-ins for rendering the learner's appointments adapter as the
 * learner `u-l` on consultee `cee-1`, each used as a `jest.mock` factory
 * through `jest.requireActual`. Nothing here imports app code.
 */

/** `next/navigation` on the learner's appointments route. */
export function learnerNavigationModule(): object {
  return {
    useRouter: () => ({ push: jest.fn(), refresh: jest.fn() }),
    useParams: () => ({ consulteeId: "cee-1" }),
  };
}

/** `lib/auth-client`: the signed-in learner. */
export function learnerSessionModule(): object {
  return {
    useSession: () => ({
      data: { user: { id: "u-l", consulteeProfileId: "cee-1", role: "USER" } },
    }),
  };
}

/** `hooks/scheduling/useLazyJoinMeeting`: a join that does nothing. */
export function lazyJoinModule(): object {
  return { useLazyJoinMeeting: () => jest.fn() };
}

/** Rows each list model answers in {@link learnerListPrismaModule}, set by the test before it reads. */
export const learnerRows: Record<string, Record<string, unknown>[]> = {};

/** `lib/prisma` answering the learner's list reads from {@link learnerRows}, projected through each query's select. */
export function learnerListPrismaModule(): object {
  const { projectRow } = jest.requireActual("./prisma-projection") as {
    projectRow: (
      row: Record<string, unknown>,
      args: Record<string, unknown>,
    ) => unknown;
  };
  const find = (model: string) => (args: Record<string, unknown>) =>
    Promise.resolve(
      (learnerRows[model] ?? []).map((row) => projectRow(row, args)),
    );
  return {
    __esModule: true,
    default: {
      appointment: { findMany: () => Promise.resolve([]) },
      consulteeProfile: {
        findUnique: () => Promise.resolve({ userId: "u-l" }),
      },
      consultation: { findMany: find("consultation") },
      subscription: { findMany: find("subscription") },
      webinar: { findMany: find("webinar") },
      class: { findMany: find("class") },
      trial: { findMany: find("trial") },
    },
  };
}

/** The toast every learner adapter suite reads back. */
export const learnerToast = jest.fn();

/** `hooks/use-toast` answering {@link learnerToast}. */
export function learnerToastModule(): object {
  return { useToast: () => ({ toast: learnerToast }) };
}

/** `components/appointments/consultee/useEventActions`: a 1:1 cancel that does nothing. */
export function noEventActionsModule(): object {
  return {
    useEventActions: () => ({
      handleCancelConfirm: jest.fn(),
      isLoading: false,
    }),
  };
}

/** `lib/appointments/report-anomalies`: no anomalies, nothing reported. */
export function noAnomaliesModule(): object {
  return { bookingAnomalies: () => [], scheduleAnomalyReport: () => undefined };
}
