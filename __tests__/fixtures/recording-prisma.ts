/**
 * A `lib/prisma` double that records every call's model, method and args and
 * answers from `rows` (keyed `model.method`), else an empty result. Use it as
 * `jest.mock("@/lib/prisma", () => jest.requireActual(<this>).recordingPrismaModule)`.
 */

export type PrismaCall = {
  model: string;
  method: string;
  args: Record<string, unknown>;
};

export const calls: PrismaCall[] = [];
export const rows: Record<string, unknown> = {};

const EMPTY: Record<string, unknown> = {
  findMany: [],
  findFirst: null,
  findUnique: null,
  count: 0,
  groupBy: [],
};

const model = (name: string) =>
  new Proxy(
    {},
    {
      get:
        (_target, method: string) => async (args: Record<string, unknown>) => {
          calls.push({ model: name, method, args });
          return rows[`${name}.${method}`] ?? EMPTY[method] ?? null;
        },
    },
  );

export const recordingPrismaModule = {
  __esModule: true,
  default: new Proxy({}, { get: (_target, name: string) => model(name) }),
};

/** Clears the recorded calls and the seeded answers. */
export function resetRecording(): void {
  calls.length = 0;
  for (const key of Object.keys(rows)) delete rows[key];
}

/** The recorded calls to one model's method. */
export const callsTo = (name: string, method: string): PrismaCall[] =>
  calls.filter((c) => c.model === name && c.method === method);
