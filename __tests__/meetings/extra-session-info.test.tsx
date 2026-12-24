/** The meeting page shapes its room from `roomType`, and still names the booking for what it is. */
import { expect, it, vi } from "vitest";
import { renderHook } from "@testing-library/react";

const room = vi.hoisted(() => ({ custom: {} as Record<string, unknown> }));
vi.mock("@stream-io/video-react-sdk", () => ({
  useCallStateHooks: () => ({ useCallCustomData: () => room.custom }),
}));
vi.mock("@/lib/auth-client", () => ({ useSession: () => ({ data: null }) }));

import { useSessionInfo } from "@/app/meetings/[id]/session-info";

it.each([
  [{ appointmentType: "EXTRA_SESSION", roomType: "CLASS" }, "CLASS", true],
  [{ appointmentType: "WEBINAR" }, "WEBINAR", false],
])("reads %o", (custom, shape, isExtra) => {
  room.custom = custom;
  const { result } = renderHook(() => useSessionInfo("host"));

  expect(result.current.appointmentType).toBe(shape);
  expect(result.current.isExtraSession).toBe(isExtra);
});
