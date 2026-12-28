import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const mockToast = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));

import { BackofficeCapabilityProvider } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { ExportCsvButton } from "@/components/dashboard/backoffice/ExportCsvButton";
import {
  resolveBackofficeCapability,
  type BackofficeTree,
} from "@/lib/backoffice/capability";

const originalFetch = global.fetch;
const originalCreate = URL.createObjectURL;
const originalRevoke = URL.revokeObjectURL;
let downloads: { href: string; name: string }[];

beforeEach(() => {
  mockToast.mockReset();
  downloads = [];
  URL.createObjectURL = vi.fn(() => "blob:export");
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(
    function click(this: HTMLAnchorElement) {
      downloads.push({ href: this.href, name: this.download });
    },
  );
});

afterEach(() => {
  global.fetch = originalFetch;
  URL.createObjectURL = originalCreate;
  URL.revokeObjectURL = originalRevoke;
  vi.restoreAllMocks();
});

function answer(headers: Record<string, string>, ok = true) {
  const fetchMock = vi.fn().mockResolvedValue({
    ok,
    status: ok ? 200 : 500,
    headers: new Headers(headers),
    blob: async () => new Blob(["Name\r\n"], { type: "text/csv" }),
  });
  global.fetch = fetchMock;
  return fetchMock;
}

function renderFor(role: "ADMIN" | "STAFF", tree: BackofficeTree) {
  const capability = resolveBackofficeCapability(role, tree);
  if (!capability) throw new Error(`${role} cannot open the ${tree} tree`);
  render(
    <BackofficeCapabilityProvider value={capability} viewerId="op-1">
      <ExportCsvButton
        endpoint="/api/admin/payments"
        filters={
          new URLSearchParams({ status: "SUCCEEDED", search: "a@b.test" })
        }
      />
    </BackofficeCapabilityProvider>,
  );
}

function renderButton() {
  renderFor("ADMIN", "admin");
  fireEvent.click(screen.getByRole("button", { name: "Download CSV" }));
}

describe("ExportCsvButton", () => {
  it.each(["STAFF", "ADMIN"] as const)(
    "is not offered to %s in the staff tree",
    (role) => {
      renderFor(role, "staff");
      expect(screen.queryByRole("button")).not.toBeInTheDocument();
    },
  );

  it("asks the list's endpoint for its filters as CSV and saves the file under the server's name", async () => {
    const fetchMock = answer({
      "Content-Disposition": 'attachment; filename="payments-2026-11-02.csv"',
    });
    renderButton();
    await waitFor(() => expect(downloads).toHaveLength(1));

    const url = new URL(String(fetchMock.mock.calls[0][0]), "http://test");
    expect(url.pathname).toBe("/api/admin/payments");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      status: "SUCCEEDED",
      search: "a@b.test",
      format: "csv",
    });
    expect(downloads[0]).toEqual({
      href: "blob:export",
      name: "payments-2026-11-02.csv",
    });
    expect(mockToast).not.toHaveBeenCalled();
  });

  it("tells the operator when the export stopped at the row cap", async () => {
    answer({
      "Content-Disposition": 'attachment; filename="payments-2026-11-02.csv"',
      "X-Export-Truncated": "1",
    });
    renderButton();
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith({
        title:
          "Exported the first 5,000 rows. Narrow the filters to export the rest.",
      }),
    );
    expect(downloads).toHaveLength(1);
  });

  it("saves nothing and says so when the export fails", async () => {
    answer({}, false);
    renderButton();
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({ variant: "destructive" }),
      ),
    );
    expect(downloads).toHaveLength(0);
    expect(screen.getByRole("button", { name: "Download CSV" })).toBeEnabled();
  });
});
