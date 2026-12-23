/**
 * @jest-environment node
 */

/** A host's recordings stay readable when the upload facts beside them cannot be read. */

const mockView = jest.fn();
const mockSlots = jest.fn();
const mockReport = jest.fn();
jest.mock("@/lib/auth-server", () => ({
  getSession: async () => ({ user: { id: "host-1" } }),
}));
jest.mock("@/lib/stream/recording-slots", () => ({
  loadRecordingView: (...a: unknown[]) => mockView(...a),
}));
jest.mock("@/lib/stream/recording-upload", () => ({
  loadUploadSlots: (...a: unknown[]) => mockSlots(...a),
}));
jest.mock("@/lib/observability/report", () => ({
  reportSentryError: (...a: unknown[]) => mockReport(...a),
}));

import { GET } from "@/app/api/appointments/[appointmentId]/recordings/route";

const params = { params: Promise.resolve({ appointmentId: "apt-1" }) };

beforeEach(() => jest.clearAllMocks());

describe("GET /api/appointments/[appointmentId]/recordings", () => {
  it("answers the host's recordings without upload controls when the upload lookup fails", async () => {
    mockView.mockResolvedValue({ viewerRole: "host", slots: [] });
    mockSlots.mockRejectedValue(new Error("connection reset"));

    const res = await GET(new Request("http://localhost"), params);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ viewerRole: "host", slots: [] });
    expect(mockReport).toHaveBeenCalledTimes(1);
  });

  it("adds the upload facts when they read", async () => {
    mockView.mockResolvedValue({ viewerRole: "host", slots: [] });
    mockSlots.mockResolvedValue([{ ordinal: 1 }]);

    const res = await GET(new Request("http://localhost"), params);

    expect(await res.json()).toEqual({
      viewerRole: "host",
      slots: [],
      uploads: [{ ordinal: 1 }],
    });
  });
});
