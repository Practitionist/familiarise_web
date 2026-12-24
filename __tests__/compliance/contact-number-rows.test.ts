import { describe, expect, it } from "vitest";
import { contactNumberRows, getTelLink } from "../../app/(pages)/constants";

describe("contact number rows", () => {
  it("omits an empty number and keeps the others in landline then mobile order", () => {
    expect(
      contactNumberRows({ email: "a@b.c", landline: "", mobile: "" }),
    ).toEqual([]);
    expect(
      contactNumberRows({
        email: "a@b.c",
        landline: "0124 4000000",
        mobile: "+91 98100 00000",
      }),
    ).toEqual([
      { label: "Landline", value: "0124 4000000" },
      { label: "Mobile", value: "+91 98100 00000" },
    ]);
    expect(
      contactNumberRows({
        email: "a@b.c",
        landline: "",
        mobile: "+919810000000",
      }),
    ).toEqual([{ label: "Mobile", value: "+919810000000" }]);
  });

  it("builds a dialable tel link without spaces or separators", () => {
    expect(getTelLink("+91 (98100) 000-00")).toBe("tel:+919810000000");
  });
});
