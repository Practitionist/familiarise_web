/**
 * @vitest-environment node
 */

/**
 * "Get paid now" shows "This payout" between Available and the TDS estimate only when the cap per payout
 * leaves part of the balance for a later payout; the TDS and the net are the preview's, priced on this payout.
 */
import { expect, it } from "vitest";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { GetPaidNowRows } from "@/app/dashboard/consultant/[consultantId]/(features)/earnings/GetPaidNowSheet";
import { formatCurrencyAmount } from "@/utils/formatting";

const inr = (rupees: number) => formatCurrencyAmount(rupees * 100, "INR");

/** Each row's label and amount, in the order the sheet shows them. */
function rows(markup: string): Array<[string, string]> {
  return [...markup.matchAll(/<dt[^>]*>(.*?)<\/dt><dd[^>]*>(.*?)<\/dd>/g)].map(
    ([, label, amount]) => [label, amount.replace(/<!-- -->/g, "")],
  );
}

it("₹3,000, ₹1,500 and ₹1,000 under a ₹5,000 cap: Available, This payout, TDS on the ₹4,500, To your bank", () => {
  const markup = renderToStaticMarkup(
    <GetPaidNowRows
      preview={{
        readyPaise: 550_000,
        payoutPaise: 450_000,
        tdsEstimatePaise: 22_500,
        recoveryPaise: 0,
        netPaise: 427_500,
      }}
    />,
  );
  expect(rows(markup)).toEqual([
    ["Available", inr(5_500)],
    ["This payout", inr(4_500)],
    ["TDS (estimate)", `−${inr(225)}`],
    ["To your bank", inr(4_275)],
  ]);
});

it("the whole balance goes: no This payout row", () => {
  const markup = renderToStaticMarkup(
    <GetPaidNowRows
      preview={{
        readyPaise: 450_000,
        payoutPaise: 450_000,
        tdsEstimatePaise: 22_500,
        recoveryPaise: 0,
        netPaise: 427_500,
      }}
    />,
  );
  expect(rows(markup)).toEqual([
    ["Available", inr(4_500)],
    ["TDS (estimate)", `−${inr(225)}`],
    ["To your bank", inr(4_275)],
  ]);
});
