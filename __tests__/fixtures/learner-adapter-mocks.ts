/**
 * Module stand-ins for rendering the learner's appointments adapter as the
 * learner `u-l` on learner `cee-1`, each used as a `vi.mock` factory
 * through `vi.importActual`. Nothing here imports app code.
 */

import { vi } from "vitest";
/** `next/navigation` on the learner's appointments route; {@link learnerRouter} holds what the page asked of it. */
export const learnerRouter = { push: vi.fn(), refresh: vi.fn() };
export function learnerNavigationModule(): object {
  return {
    useRouter: () => learnerRouter,
    useParams: () => ({ learnerId: "cee-1" }),
  };
}

/** `lib/auth-client`: the signed-in learner. */
export function learnerSessionModule(): object {
  return {
    useSession: () => ({
      data: { user: { id: "u-l", learnerProfileId: "cee-1", role: "USER" } },
    }),
  };
}

/** `hooks/scheduling/useLazyJoinMeeting`: a join that does nothing. */
export function lazyJoinModule(): object {
  return { useLazyJoinMeeting: () => vi.fn() };
}

/** Rows each list model answers in {@link learnerListPrismaModule}, set by the test before it reads. */
export const learnerRows: Record<string, Record<string, unknown>[]> = {};

/** `lib/prisma` answering the learner's list reads from {@link learnerRows}, projected through each query's select. */
export async function learnerListPrismaModule(): Promise<object> {
  const { projectRow } = (await vi.importActual<
    typeof import("./prisma-projection")
  >("./prisma-projection")) as {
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
      learnerProfile: {
        findUnique: () => Promise.resolve({ userId: "u-l" }),
      },
      consultation: { findMany: find("consultation") },
      mentorship: { findMany: find("mentorship") },
      webinar: { findMany: find("webinar") },
      class: { findMany: find("class") },
      trial: { findMany: find("trial") },
    },
  };
}

/** The toast every learner adapter suite reads back. */
export const learnerToast = vi.fn();

/** `hooks/use-toast` answering {@link learnerToast}. */
export function learnerToastModule(): object {
  return { useToast: () => ({ toast: learnerToast }) };
}

/** `components/appointments/learner/useEventActions`: a 1:1 cancel that does nothing. */
export function noEventActionsModule(): object {
  return {
    useEventActions: () => ({
      handleCancelConfirm: vi.fn(),
      isLoading: false,
    }),
  };
}

/** `lib/appointments/report-anomalies`: no anomalies, nothing reported. */
export function noAnomaliesModule(): object {
  return { bookingAnomalies: () => [], scheduleAnomalyReport: () => undefined };
}
