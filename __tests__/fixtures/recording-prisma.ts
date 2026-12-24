/**
 * A `lib/prisma` double that records every call's model, method and args and
 * answers from `rows` (keyed `model.method`), else an empty result. Use it as
 * `vi.mock("@/lib/prisma", async () => (await vi.importActual(<this>)).recordingPrismaModule)`.
 */

import { expect } from "vitest";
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
  default: new Proxy(
    {},
    {
      get: (_target, name: string) => {
        // Raw queries are tagged templates the marker/conditional-GET reads
        // use; answer an empty result set unless a row is seeded.
        if (typeof name === "string" && name.startsWith("$")) {
          return async (...args: unknown[]) => {
            calls.push({
              model: name,
              method: name,
              args: (args[0] ?? {}) as Record<string, unknown>,
            });
            return rows[name] ?? [];
          };
        }
        return model(name);
      },
    },
  ),
};

/** Clears the recorded calls and the seeded answers. */
export function resetRecording(): void {
  calls.length = 0;
  for (const key of Object.keys(rows)) delete rows[key];
}

/** The recorded calls to one model's method. */
export const callsTo = (name: string, method: string): PrismaCall[] =>
  calls.filter((c) => c.model === name && c.method === method);

/** Awaits a handler, swallowing its error: the recorded calls are the assertion. */
export async function settled(run: Promise<unknown>): Promise<void> {
  await run.catch(() => undefined);
}

/** Asserts every recorded call to a model method passed the join strategy. */
export function expectJoinedCalls(
  model: string,
  method: string,
  keep: (args: Record<string, unknown>) => boolean = () => true,
): number {
  const matching = callsTo(model, method).filter((c) => keep(c.args));
  expect(matching.length).toBeGreaterThan(0);
  for (const call of matching) {
    expect(call.args).toEqual(
      expect.objectContaining({ relationLoadStrategy: "join" }),
    );
  }
  return matching.length;
}
