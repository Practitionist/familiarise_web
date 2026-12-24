/**
 * @vitest-environment node
 *
 * What the Stuck work "Refund to source" dialog sends is what its route accepts: the row's gateway payment id and
 * a reason the dialog lets through, parsed by the route's own body and the reason every console door adds.
 */
import { expect, it } from "vitest";
import { z } from "zod";

import { parkedCaptureRefundRequest } from "@/components/dashboard/backoffice/ParkedCaptureRefundButton";
import { MIN_REASON_LENGTH } from "@/components/dashboard/backoffice/money/ReasonDialog";
import { opsReasonSchema } from "@/lib/backoffice/ops-reason";
import { typedConfirmShape } from "@/lib/backoffice/typed-confirm-door";
import { parkedCaptureRefundBody } from "@/lib/payments/operations/parked-capture-refund";

const routeBody = z
  .object({ ...parkedCaptureRefundBody, ...typedConfirmShape })
  .extend({ reason: opsReasonSchema });

it("accepts the dialog's body for a row's gateway payment with the shortest reason the dialog sends", () => {
  const body = parkedCaptureRefundRequest(
    "pay_Ab12Cd34Ef56Gh",
    "x".repeat(MIN_REASON_LENGTH),
  );

  expect(routeBody.parse(JSON.parse(JSON.stringify(body)))).toEqual(body);
});

it("carries the typed word the dialog asked for", () => {
  const body = parkedCaptureRefundRequest(
    "pay_Ab12Cd34Ef56Gh",
    "no booking behind this capture",
    "REFUND",
  );
  expect(routeBody.parse(JSON.parse(JSON.stringify(body)))).toEqual(body);
  expect(body.confirm).toBe("REFUND");
});

it("refuses a body that names no gateway payment, or a reason shorter than the dialog allows", () => {
  expect(
    routeBody.safeParse(
      parkedCaptureRefundRequest("order_X", "buyer paid twice"),
    ).success,
  ).toBe(false);
  expect(
    routeBody.safeParse(
      parkedCaptureRefundRequest(
        "pay_Ab12Cd34Ef56Gh",
        "x".repeat(MIN_REASON_LENGTH - 1),
      ),
    ).success,
  ).toBe(false);
});
