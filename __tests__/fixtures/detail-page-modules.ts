/**
 * Module stand-ins for rendering the appointment detail page from a stored
 * row, each used as a `jest.mock` factory through `jest.requireActual`. The
 * test sets {@link detailWorld} before it reads and renders.
 */

type Row = Record<string, unknown>;

/** What the stand-ins answer: the stored row, the page's query data, the viewer. */
export const detailWorld: { stored: Row; detail: unknown; viewerId: string } = {
  stored: {},
  detail: undefined,
  viewerId: "u-e",
};

/** `lib/prisma`: the detail query's one read, projected through its select. */
export function detailPrismaModule(): object {
  const { projectRow } = jest.requireActual("./prisma-projection") as {
    projectRow: (row: Row, args: Row) => unknown;
  };
  const findUnique = (args: Row) =>
    Promise.resolve(projectRow(detailWorld.stored, args));
  return { __esModule: true, default: { appointment: { findUnique } } };
}

/** `@tanstack/react-query`: the page's query already answered, every other read empty, no mutation running. */
export function detailQueryModule(): object {
  const answers: Record<string, () => unknown> = {
    "appointment-detail": () => detailWorld.detail,
    // Not read yet, so the page shows no extra sessions.
    "class-extra-sessions": () => undefined,
  };
  const answered = ({ queryKey }: { queryKey: readonly unknown[] }) => ({
    data: (answers[String(queryKey[0])] ?? (() => []))(),
    isLoading: false,
    error: null,
    refetch: jest.fn(),
  });
  return {
    useQuery: answered,
    useQueryClient: () => ({ invalidateQueries: jest.fn() }),
    useMutation: () => ({ mutate: jest.fn(), isPending: false }),
  };
}

/** `lib/auth-client`: the signed-in viewer, in no organisation. */
export function detailSessionModule(): object {
  const user = () => ({
    id: detailWorld.viewerId,
    name: "Viewer",
    organizationMemberships: [],
  });
  return { useSession: () => ({ data: { user: user() } }) };
}

/** `hooks/useSessionFeedback`: no ratings, nothing rateable. */
export function noSessionFeedbackModule(): object {
  const none = { ratings: {}, rateable: new Set<string>(), isError: false };
  return { useSessionFeedback: () => ({ ...none, retry: jest.fn() }) };
}
