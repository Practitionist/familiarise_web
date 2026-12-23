/**
 * Review round 1 on the people screens: a fee typed as a percentage is read
 * exactly into basis points, a pager follows a list that shrank, and the staff
 * support times carry their UTC reading on hover.
 */

import { expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { render, renderHook, screen } from "@testing-library/react";

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

import {
  makerOrSystem,
  parseFeePercent,
} from "@/components/dashboard/backoffice/pricing/FeeScheduleTab";
import { OperatorTime } from "@/lib/time/operator-time";
import { usePageWithinTotal } from "@/components/dashboard/shared/paged-list-filters";
import { SupportBubble } from "@/components/support/SupportBubble";
import { OPERATOR_ZONE } from "@/lib/time/operator-zone";
import { DisplayZoneProvider } from "@/lib/time/zoned-format";

const read = (rel: string) => readFileSync(join(process.cwd(), rel), "utf8");

it.each([
  ["15", 1500],
  ["0", 0],
  ["12.5", 1250],
  ["12.55", 1255],
  ["50", 5000],
  ["1e3", null],
  ["12.555", null],
  ["", null],
  ["50.01", null],
  ["-1", null],
])('reads the fee "$0"% as $1 basis points', (raw, expected) => {
  expect(parseFeePercent(raw)).toBe(expected);
});

it("moves a pager back to the last page when the list shrinks under it", () => {
  const setPage = vi.fn();
  const { rerender } = renderHook(
    ({ total }) => usePageWithinTotal(2, setPage, total, 20),
    { initialProps: { total: 21 } },
  );
  expect(setPage).not.toHaveBeenCalled();
  rerender({ total: 20 });
  expect(setPage).toHaveBeenCalledWith(1);
  setPage.mockClear();
  rerender({ total: 0 });
  expect(setPage).toHaveBeenCalledWith(1);
});

it("names a fee schedule written by no user System, never Removed user", () => {
  expect(makerOrSystem({ id: "system-seed", name: null, email: null })).toEqual(
    {
      id: "system-seed",
      name: "System",
      email: null,
    },
  );
  const person = { id: "u-1", name: "Maria Brown", email: "m@example.test" };
  expect(makerOrSystem(person)).toBe(person);
});

it("a date-only operator cell says its day is the IST day on hover", () => {
  render(<OperatorTime value="2026-10-23T22:23:00Z" kind="date" />);
  const cell = screen.getByText("24 Oct 2026");
  expect(cell.getAttribute("title")).toMatch(/^IST day · /);
});

it("a staff chat time reads IST with its UTC reading on hover", () => {
  render(
    <DisplayZoneProvider zone={OPERATOR_ZONE}>
      <SupportBubble
        author="AGENT"
        body="Refund sent"
        at="2026-11-16T12:45:00.000Z"
        perspective="staff"
      />
    </DisplayZoneProvider>,
  );
  const time = screen.getByText(/6:15\s?pm IST/i);
  expect(time.getAttribute("title")).toMatch(/12:45\s?pm UTC/i);
});

it.each([
  "components/dashboard/backoffice/support/CaseWorkspace.tsx",
  "components/dashboard/backoffice/support/CaseDetails.tsx",
  "components/dashboard/backoffice/support/CaseChatPanel.tsx",
  "components/dashboard/backoffice/support/CaseChatTranscript.tsx",
  "components/dashboard/backoffice/support/CaseChatIntervention.tsx",
  "components/support/resolution/StaffCaseResolution.tsx",
  "components/support/resolution/FinancialPanel.tsx",
])("%s prints exact instants through OperatorTime", (file) => {
  const src = read(file);
  expect(src).toContain("<OperatorTime");
  expect(src).not.toContain("formatOperatorInstant(");
});
