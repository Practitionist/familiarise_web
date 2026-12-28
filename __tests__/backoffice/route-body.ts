/**
 * What an audited route accepts, for a control's contract test: import this
 * before the route, then parse the body the control sent with `bodyOf(POST)`.
 */
import { vi } from "vitest";
import { z } from "zod";

const doors = await vi.hoisted(async () => {
  // A route module needs the web streams jsdom leaves out.
  Object.assign(globalThis, await import("node:stream/web"));
  return new Map<unknown, unknown>();
});

vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {},
  ALLOCATION_TX_MAX_WAIT_MS: 0,
  ALLOCATION_TX_TIMEOUT_MS: 0,
}));
vi.mock("@/lib/backoffice/ops-action-log", async (importOriginal) => {
  const { z: zod } = await import("zod");
  const { opsReasonSchema } = await import("@/lib/backoffice/ops-reason");
  return {
    ...(await importOriginal<object>()),
    withOpsAction: (
      _surface: string,
      _action: unknown,
      shape: z.ZodRawShape,
    ) => {
      const handler = () => undefined;
      doors.set(
        handler,
        zod.object(shape).extend({ reason: opsReasonSchema }).strict(),
      );
      return handler;
    },
  };
});

/** The body schema of a `withOpsAction` route, refusing any key it does not name. */
export function bodyOf(route: unknown): z.ZodType {
  const schema = doors.get(route);
  if (!(schema instanceof z.ZodType)) throw new Error("not an audited route");
  return schema;
}

/** The same, for a door its route keeps to itself: the one whose body names `key`. */
export function bodyNaming(key: string): z.ZodType {
  for (const schema of doors.values())
    if (schema instanceof z.ZodObject && key in schema.shape) return schema;
  throw new Error(`no audited route takes ${key}`);
}
