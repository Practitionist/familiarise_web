import { Prisma } from "@prisma/client";

/** The errors the `pg` adapter raises, as probed on Postgres 17 with Prisma 7.10.1. */
function driverError(
  code: "P2007" | "P2010",
  originalCode: string,
  originalMessage: string,
  modelName?: string,
): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError(
    `Invalid input value: ${originalMessage}`,
    {
      code,
      clientVersion: "7.10.1",
      meta: {
        ...(modelName ? { modelName } : {}),
        driverAdapterError: {
          name: "DriverAdapterError",
          cause: {
            originalCode,
            originalMessage,
            kind: "InvalidInputValue",
            message: originalMessage,
          },
        },
      },
    },
  );
}

/** `prisma.user.findUnique({ where: { id: "not-a-uuid" } })`. */
export const invalidUuidFindError = () =>
  driverError(
    "P2007",
    "22P02",
    'invalid input syntax for type uuid: "not-a-uuid"',
    "User",
  );

/** A raw query that binds a malformed id. */
export const invalidUuidRawError = () =>
  driverError("P2010", "22P02", 'invalid input syntax for type uuid: "nope"');

/** The same SQLSTATE for an enum: not a caller's id, so still a fault. */
export const invalidEnumError = () =>
  driverError(
    "P2010",
    "22P02",
    'invalid input value for enum "PaymentStatus": "PAID?"',
  );
