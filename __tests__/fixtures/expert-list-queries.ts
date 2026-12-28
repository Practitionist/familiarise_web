/** The expert appointments list's queries, answered from the rows a test pushes. */
export const expertListQueries = (rows: unknown[]) => ({
  createExpertQueries: () => ({
    appointments: {
      queryKey: ["list"],
      queryFn: async () => rows,
      staleTime: Infinity,
      initialData: rows,
    },
    appointmentsOlder: {
      queryKey: ["older"],
      queryFn: async () => ({ rows: [] }),
      initialPageParam: null,
      getNextPageParam: () => null,
    },
  }),
});
