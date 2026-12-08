import type { OverageBehavior } from "@prisma/client";

/** The programs form's commercial fields as the program routes take them: rupees typed by an admin, paise on the wire. */
function rupeesToPaise(rupees: string): number | null {
  const trimmed = rupees.trim();
  if (trimmed === "") return null;
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n * 100);
}

export interface ValidatedCommercialFields {
  priceCapPerEngagementPaise: number | null;
  maxOveragePerCyclePaise: number | null;
  overageSurchargeBps: number | null;
  ratePerSeatPaise?: number;
  coveredEngagementsPerCycle?: number | null;
  creditBudgetPaise?: number;
}

export function validateProgramCommercialFields(params: {
  programType: "LICENSED_SEAT" | "CREDIT_POOL";
  overageBehavior: OverageBehavior;
  priceCapPerEngagementRupees: string;
  maxOveragePerCycleRupees: string;
  overageSurchargePct: string;
  ratePerSeatRupees: string;
  coveredEngagementsPerCycle: string;
  creditsPerCycle: string;
}):
  | { ok: true; value: ValidatedCommercialFields }
  | { ok: false; error: string } {
  let priceCapPerEngagementPaise: number | null = null;
  if (params.priceCapPerEngagementRupees.trim() !== "") {
    const parsedCap = rupeesToPaise(params.priceCapPerEngagementRupees);
    if (parsedCap === null || parsedCap < 1) {
      return {
        ok: false,
        error:
          "Price cap per engagement must be blank or a positive rupee amount.",
      };
    }
    priceCapPerEngagementPaise = parsedCap;
  }

  let maxOveragePerCyclePaise: number | null = null;
  let overageSurchargeBps: number | null = null;
  if (params.overageBehavior !== "BLOCK") {
    if (
      params.programType === "LICENSED_SEAT" &&
      params.coveredEngagementsPerCycle.trim() === ""
    ) {
      return {
        ok: false,
        error:
          "Overage settings have no effect when sessions per cycle is unlimited. Either enter a positive cap or switch overage behaviour to Block.",
      };
    }
    const parsed = rupeesToPaise(params.maxOveragePerCycleRupees);
    if (parsed === null || parsed < 1) {
      return {
        ok: false,
        error:
          "Max overage per cycle is required when overage charges the org/member — enter a positive rupee ceiling.",
      };
    }
    maxOveragePerCyclePaise = parsed;

    if (params.overageSurchargePct.trim() !== "") {
      const pct = parseFloat(params.overageSurchargePct);
      if (!Number.isFinite(pct) || pct < 0) {
        return {
          ok: false,
          error:
            "Overage surcharge must be blank or a non-negative percentage.",
        };
      }
      overageSurchargeBps = Math.round(pct * 100);
    }
  }

  if (params.programType === "LICENSED_SEAT") {
    const ratePaise = rupeesToPaise(params.ratePerSeatRupees);
    if (ratePaise === null) {
      return {
        ok: false,
        error: "Rate per seat must be a non-negative number (in rupees).",
      };
    }
    const cap =
      params.coveredEngagementsPerCycle.trim() === ""
        ? null
        : parseInt(params.coveredEngagementsPerCycle, 10);
    if (cap !== null && (!Number.isFinite(cap) || cap < 1)) {
      return {
        ok: false,
        error:
          "Covered engagements per cycle must be blank or a positive integer.",
      };
    }
    return {
      ok: true,
      value: {
        priceCapPerEngagementPaise,
        maxOveragePerCyclePaise,
        overageSurchargeBps,
        ratePerSeatPaise: ratePaise,
        coveredEngagementsPerCycle: cap,
      },
    };
  }

  const credits = Number(params.creditsPerCycle.trim());
  if (!Number.isFinite(credits) || credits < 1 || !Number.isInteger(credits)) {
    return {
      ok: false,
      error: "Credits per cycle must be a positive integer.",
    };
  }

  return {
    ok: true,
    value: {
      priceCapPerEngagementPaise,
      maxOveragePerCyclePaise,
      overageSurchargeBps,
      creditBudgetPaise: credits * 100,
    },
  };
}
