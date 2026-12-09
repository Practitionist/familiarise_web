/**
 * #780 drift guard — every BigInt column in the schema must appear in the
 * lib/prisma-extensions.ts result-extension map. A new money column left out of it
 * would leak `bigint` past the JS boundary (JSON.stringify throws, arithmetic
 * silently mixes types). Source-parses both files so the check needs no DB.
 */
import fs from "fs";
import path from "path";
import { moneyResultExtensions } from "@/lib/prisma-extensions";

const root = path.join(__dirname, "..", "..");
const schema = fs.readFileSync(
  path.join(root, "prisma", "schema.prisma"),
  "utf8",
);
const client = fs.readFileSync(
  path.join(root, "lib", "prisma-extensions.ts"),
  "utf8",
);

function bigIntFields(): Array<{ model: string; field: string }> {
  const out: Array<{ model: string; field: string }> = [];
  const modelRe = /^model\s+(\w+)\s*\{([\s\S]*?)^\}/gm;
  let m: RegExpExecArray | null;
  while ((m = modelRe.exec(schema))) {
    const [, name, body] = m;
    const fieldRe = /^\s*(\w+)\s+BigInt\??/gm;
    let f: RegExpExecArray | null;
    while ((f = fieldRe.exec(body))) out.push({ model: name, field: f[1] });
  }
  return out;
}

// Prisma client model property = model name with the first letter lowered
// (TDSRecord → tDSRecord).
const clientKey = (model: string) => model[0].toLowerCase() + model.slice(1);

describe("#780 money-boundary extension drift", () => {
  it("finds BigInt columns in the schema at all", () => {
    expect(bigIntFields().length).toBeGreaterThanOrEqual(84);
  });

  it("maps no field that is not a BigInt column of its model", () => {
    const columns = new Set(
      bigIntFields().map(({ model, field }) => `${clientKey(model)}.${field}`),
    );
    const mapped = Object.entries(moneyResultExtensions).flatMap(
      ([model, fields]) => Object.keys(fields).map((f) => `${model}.${f}`),
    );
    expect(mapped.filter((key) => !columns.has(key))).toEqual([]);
  });

  it("covers every BigInt column in the extension map", () => {
    const missing = bigIntFields().filter(({ model, field }) => {
      const entry = new RegExp(
        `${clientKey(model)}:\\s*\\{[^}]*\\b${field}:\\s*fn?\\("${field}"\\)`,
      );
      return !entry.test(client);
    });
    expect(missing).toEqual([]);
  });

  it("names the four plan prices, the trial prices and the discount cap ...Paise on the unchanged columns", () => {
    const body = (model: string) =>
      new RegExp(`^model ${model} \\{([\\s\\S]*?)^\\}`, "m").exec(
        schema,
      )?.[1] ?? "";
    for (const model of [
      "ConsultationPlan",
      "MentorshipPlan",
      "WebinarPlan",
      "ClassPlan",
    ]) {
      expect(body(model)).toMatch(/^\s*pricePaise\s+BigInt\s+@map\("price"\)/m);
      expect(body(model)).not.toMatch(/^\s*price\s+BigInt/m);
    }
    expect(body("MentorshipPlan")).toMatch(
      /^\s*trialPricePaise\s+BigInt\s+@default\(0\)\s+@map\("trialPriceInPaise"\)/m,
    );
    expect(body("PlatformPricingConfig")).toMatch(
      /^\s*minTrialPricePaise\s+BigInt\s+@default\(0\)\s+@map\("minTrialPriceInPaise"\)/m,
    );
    expect(body("DiscountCode")).toMatch(
      /^\s*maxDiscountPaise\s+BigInt\?\s+@map\("maxDiscount"\)/m,
    );
    expect(body("DiscountCode")).not.toMatch(/^\s*maxDiscount\s+BigInt/m);
  });

  it("names Payment's charged amount amountPaise on the unchanged amount column", () => {
    const payment = /^model Payment \{([\s\S]*?)^\}/m.exec(schema)?.[1] ?? "";
    expect(payment).toMatch(/^\s*amountPaise\s+BigInt\s+@map\("amount"\)/m);
    expect(payment).not.toMatch(/^\s*amount\s+BigInt/m);
    expect(client).toMatch(/payment:\s*\{\s*amountPaise:\s*f\("amountPaise"\)/);
  });

  it("names the referral money fields ...Paise on the unchanged columns", () => {
    const body = (model: string) =>
      new RegExp(`^model ${model} \\{([\\s\\S]*?)^\\}`, "m").exec(
        schema,
      )?.[1] ?? "";
    const mapped: Record<string, string[]> = {
      ReferralCode: ["referrerReward", "refereeReward", "totalEarned"],
      Referral: ["referrerRewardAmount", "refereeRewardAmount"],
      ReferralCredit: ["amount", "usedAmount", "remainingAmount"],
      ReferralCreditUsage: ["amount", "originalAmount", "restoredAmount"],
    };
    for (const [model, columns] of Object.entries(mapped)) {
      for (const column of columns) {
        expect(body(model)).toMatch(
          new RegExp(
            `^\\s*${column}Paise\\s+BigInt\\??.*@map\\("${column}"\\)`,
            "m",
          ),
        );
        expect(body(model)).not.toMatch(
          new RegExp(`^\\s*${column}\\s+BigInt`, "m"),
        );
      }
    }
    expect(client).toMatch(
      /referralCredit:\s*\{\s*amountPaise:\s*f\("amountPaise"\)/,
    );
  });

  it("names Payment's list price and GST ...Paise on the unchanged columns", () => {
    const payment = /^model Payment \{([\s\S]*?)^\}/m.exec(schema)?.[1] ?? "";
    expect(payment).toMatch(
      /^\s*originalAmountPaise\s+BigInt\s+@map\("originalAmount"\)/m,
    );
    expect(payment).toMatch(
      /^\s*taxAmountPaise\s+BigInt\s+@default\(0\)\s+@map\("taxAmount"\)/m,
    );
    expect(payment).not.toMatch(/^\s*(originalAmount|taxAmount)\s+BigInt/m);
    expect(client).toMatch(
      /originalAmountPaise:\s*f\("originalAmountPaise"\),\s*taxAmountPaise:\s*f\("taxAmountPaise"\)/,
    );
  });

  it("names BillingAccount's wallet balance and credit limit ...Paise on the unchanged columns", () => {
    const account =
      /^model BillingAccount \{([\s\S]*?)^\}/m.exec(schema)?.[1] ?? "";
    expect(account).toMatch(
      /^\s*walletBalancePaise\s+BigInt\?\s+@map\("walletBalance"\)/m,
    );
    expect(account).toMatch(
      /^\s*creditLimitPaise\s+BigInt\?\s+@map\("creditLimit"\)/m,
    );
    expect(account).not.toMatch(/^\s*(walletBalance|creditLimit)\s+BigInt/m);
    expect(client).toMatch(
      /billingAccount:\s*\{\s*walletBalancePaise:\s*fn\("walletBalancePaise"\),\s*creditLimitPaise:\s*fn\("creditLimitPaise"\)/,
    );
  });
});
