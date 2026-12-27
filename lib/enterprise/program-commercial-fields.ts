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
          "Leave the most one session can cost empty, or enter an amount above zero.",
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
          "With no limit on sessions, nobody runs out. Choose “Stop there” or set a number of sessions.",
      };
    }
    const parsed = rupeesToPaise(params.maxOveragePerCycleRupees);
    if (parsed === null || parsed < 1) {
      return {
        ok: false,
        error: "Set the most that can be paid for extra sessions.",
      };
    }
    maxOveragePerCyclePaise = parsed;

    if (params.overageSurchargePct.trim() !== "") {
      const pct = parseFloat(params.overageSurchargePct);
      if (!Number.isFinite(pct) || pct < 0) {
        return {
          ok: false,
          error:
            "Leave the extra charge empty, or enter a percentage of zero or more.",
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
        error: "Enter the price for each person.",
      };
    }
    const cap =
      params.coveredEngagementsPerCycle.trim() === ""
        ? null
        : Number(params.coveredEngagementsPerCycle);
    if (cap !== null && (!Number.isInteger(cap) || cap < 1)) {
      return {
        ok: false,
        error:
          "Sessions for each person must be a whole number above zero, or empty for no limit.",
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
      error: "Enter a whole number of rupees for each person.",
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
