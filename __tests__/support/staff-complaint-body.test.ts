/** @jest-environment node */
import {
  StaffComplaintSchema,
  staffComplaintBody,
} from "../../schemas/staff-complaint";

const form = {
  category: "GRIEVANCE" as const,
  channel: "EMAIL" as const,
  accountId: null,
  name: " Meera Iyer ",
  email: " meera@example.com ",
  subject: " Refund not received ",
  description: " She wrote that her refund has not arrived. ",
  clientIntakeId: "intake-1",
};

it("sends what the route accepts: the account when chosen, otherwise the stated name and email", () => {
  expect(StaffComplaintSchema.parse(staffComplaintBody(form))).toEqual({
    category: "GRIEVANCE",
    channel: "EMAIL",
    complainant: { name: "Meera Iyer", email: "meera@example.com" },
    subject: "Refund not received",
    description: "She wrote that her refund has not arrived.",
    clientIntakeId: "intake-1",
  });
  expect(
    StaffComplaintSchema.parse(
      staffComplaintBody({ ...form, accountId: "u-1" }),
    ).complainant,
  ).toEqual({ userId: "u-1" });
});

it("refuses a privacy complaint without the complainant's account", () => {
  expect(
    StaffComplaintSchema.safeParse(
      staffComplaintBody({ ...form, category: "PRIVACY_COMPLAINT" }),
    ).success,
  ).toBe(false);
});
