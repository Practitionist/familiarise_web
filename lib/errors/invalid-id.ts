import { Refusal } from "./refusal";

/**
 * The 400 a malformed id answers with when a `uuid` column refused it (`isInvalidUuidInput`),
 * the same code and copy as `malformedIdResponse`.
 */
export function invalidIdRefusal(): Refusal {
  return new Refusal({
    code: "INVALID_ID",
    httpStatus: 400,
    userMessage: "Invalid id",
  });
}
