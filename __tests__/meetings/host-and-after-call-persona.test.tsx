/**
 * Host controls come from the call's own host data, never the platform role,
 * and leaving a call lands on the home of the viewer's side in that call.
 */

import { describe, expect, it, vi } from "vitest";
import { renderHook } from "@testing-library/react";

import { afterCallHref } from "../../app/meetings/[id]/after-call-href";

let mockCustom: Record<string, unknown> = vi.hoisted(() => ({}));
let mockUser: Record<string, unknown> | null = vi.hoisted(() => null);

vi.mock("@stream-io/video-react-sdk", () => ({
  useCallStateHooks: () => ({ useCallCustomData: () => mockCustom }),
}));
vi.mock("../../lib/auth-client", () => ({
  useSession: () => ({ data: mockUser ? { user: mockUser } : null }),
}));

import { useSessionInfo } from "../../app/meetings/[id]/session-info";

const dual = {
  id: "u1",
  role: "LEARNER",
  expertProfileId: "cp-1",
  learnerProfileId: "ce-1",
};

describe("useSessionInfo host fallback", () => {
  it("grants no host controls to an expert when the call carries no host data", () => {
    mockCustom = {};
    mockUser = { ...dual, role: "CONSULTANT" };
    const { result } = renderHook(() => useSessionInfo());
    expect(result.current.isHost).toBe(false);
  });

  it("still reads the call's host list", () => {
    mockCustom = { hostUserIds: ["u1"] };
    mockUser = dual;
    const { result } = renderHook(() => useSessionInfo());
    expect(result.current.isHost).toBe(true);
  });
});

describe("afterCallHref", () => {
  it("sends the host to the expert home and a participant to the learner home", () => {
    const call = { organizationId: null };
    expect(afterCallHref(dual, { ...call, isHost: true })).toBe(
      "/dashboard/consultant/cp-1/home",
    );
    expect(
      afterCallHref(
        { ...dual, role: "CONSULTANT" },
        { ...call, isHost: false },
      ),
    ).toBe("/dashboard/consultee/ce-1/home");
  });

  it("falls back to the persona the viewer holds when the call side has no home", () => {
    // An expert guest speaker joins as a participant and holds no learner profile.
    expect(
      afterCallHref(
        { role: "CONSULTANT", expertProfileId: "cp-2" },
        { isHost: false, organizationId: null },
      ),
    ).toBe("/dashboard/consultant/cp-2/home");
  });

  it("keeps the org call's appointments, the staff inbox and the signed-out root", () => {
    expect(afterCallHref(dual, { isHost: true, organizationId: "o1" })).toBe(
      "/dashboard/organization/o1/appointments",
    );
    expect(
      afterCallHref(
        { role: "STAFF", staffProfileId: "sp-1" },
        { isHost: false, organizationId: null },
      ),
    ).toBe("/dashboard/staff/support");
    expect(afterCallHref(null, { isHost: true, organizationId: null })).toBe(
      "/",
    );
  });
});
