/**
 * One key per checkout attempt: a retry of what the page shows reuses it, and
 * a class page that shows other sessions starts a new attempt.
 */
import { expect, it } from "vitest";
import { renderHook } from "@testing-library/react";

import { useCheckoutAttemptKey } from "@/app/checkout/plans/utils";

const classSeat = (classSessionsShown: number[]) => ({
  appointmentType: "CLASS" as const,
  planId: "plan-1",
  eventId: "class-1",
  paymentGateway: "RAZORPAY" as const,
  classSessionsShown,
});

it("keeps the key for a retry that shows the same class sessions", () => {
  const { result } = renderHook(() => useCheckoutAttemptKey());

  const first = result.current(classSeat([2, 4]));

  expect(result.current(classSeat([2, 4]))).toBe(first);
  expect(result.current(classSeat([4, 2]))).toBe(first);
});

it("starts a new attempt when the buyer accepts another count of sessions without a time", () => {
  const { result } = renderHook(() => useCheckoutAttemptKey());
  const plan = {
    appointmentType: "MENTORSHIP" as const,
    planId: "plan-1",
    paymentGateway: "RAZORPAY" as const,
  };
  const keys = [undefined, 2, 6].map((acceptedUnplacedSessions) =>
    result.current({ ...plan, acceptedUnplacedSessions }),
  );
  expect(new Set(keys).size).toBe(3);
});

it("never sends the same key once the page shows other class sessions", () => {
  const { result } = renderHook(() => useCheckoutAttemptKey());

  const first = result.current(classSeat([2, 4]));
  const sameCount = result.current(classSeat([3, 4]));
  const fewer = result.current(classSeat([4]));

  expect(new Set([first, sameCount, fewer]).size).toBe(3);
});
