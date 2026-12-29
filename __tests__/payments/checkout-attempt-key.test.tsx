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

it("never sends the same key once the page shows another total", () => {
  const { result } = renderHook(() => useCheckoutAttemptKey());
  const seat = (shownTotalPaise: number) =>
    result.current({ ...classSeat([2, 4]), shownTotalPaise });

  const first = seat(100_000);

  expect(seat(100_000)).toBe(first);
  expect(seat(90_000)).not.toBe(first);
});

it("never sends the same key once the page shows other class sessions", () => {
  const { result } = renderHook(() => useCheckoutAttemptKey());

  const first = result.current(classSeat([2, 4]));
  const sameCount = result.current(classSeat([3, 4]));
  const fewer = result.current(classSeat([4]));

  expect(new Set([first, sameCount, fewer]).size).toBe(3);
});
