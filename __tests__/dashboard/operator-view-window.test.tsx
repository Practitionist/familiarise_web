/**
 * An operator already inside someone's dashboard is asked again once their
 * recorded hour ends, on the page that is open or the next one they open; the
 * whole route is refetched, so the layout's guard runs.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";

const mockRefresh = vi.hoisted(() => vi.fn());
const mockRouter = vi.hoisted(() => ({ refresh: () => mockRefresh() }));
let mockPath = vi.hoisted(() => "/dashboard/expert/e-1/home");
vi.mock("next/navigation", () => ({
  useRouter: () => mockRouter,
  usePathname: () => mockPath,
}));

import { OperatorViewWindow } from "@/components/dashboard/OperatorViewWindow";

const ENDS_AT = "2026-12-26T10:00:00.000Z";

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-12-26T09:59:00.000Z") });
  mockRefresh.mockClear();
  mockPath = "/dashboard/expert/e-1/home";
});
afterEach(() => vi.useRealTimers());

it("refetches the route on the first page opened after the hour, not before", () => {
  const view = render(<OperatorViewWindow endsAt={ENDS_AT} />);
  mockPath = "/dashboard/expert/e-1/reviews";
  view.rerender(<OperatorViewWindow endsAt={ENDS_AT} />);
  expect(mockRefresh).not.toHaveBeenCalled();

  vi.setSystemTime(new Date("2026-12-26T10:00:00.000Z"));
  mockPath = "/dashboard/expert/e-1/messages";
  view.rerender(<OperatorViewWindow endsAt={ENDS_AT} />);
  expect(mockRefresh).toHaveBeenCalledTimes(1);
});

it("refetches the page left open when the hour ends, and not once it is closed", () => {
  const view = render(<OperatorViewWindow endsAt={ENDS_AT} />);
  vi.advanceTimersByTime(59_999);
  expect(mockRefresh).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(mockRefresh).toHaveBeenCalledTimes(1);

  view.unmount();
  vi.setSystemTime(new Date("2026-12-26T09:59:00.000Z"));
  render(<OperatorViewWindow endsAt={ENDS_AT} />).unmount();
  vi.advanceTimersByTime(60_000);
  expect(mockRefresh).toHaveBeenCalledTimes(1);
});
