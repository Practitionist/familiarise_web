/**
 * The bank's holder name against the PAN name: each vector lands in its band, and the
 * band decides the name check.
 */
import {
  decideHolderNameCheck,
  holderNameScore,
} from "../../lib/payments/payouts/holder-name-match";

const AUTO = [85, 100];
const REVIEW = [60, 84];
const REFUSED = [0, 59];

it.each([
  ["Rajesh Kumar", "RAJESH KUMAR", [100, 100]],
  ["Rajesh Kumar", "KUMAR RAJESH", AUTO],
  ["Rajesh Kumar", "MR RAJESH KUMAR", AUTO],
  ["Rajesh Kumar", "R KUMAR", REVIEW],
  ["Rajesh Kumar", "RAJESH K", REVIEW],
  ["Rajesh Kumar Sharma", "RAJESH KUMAR", REVIEW],
  ["Rajesh Kumar", "RAJESH KUMAAR", AUTO],
  ["Rajesh Kumar", "SUNITA DEVI", REFUSED],
  ["Rajesh Kumar", "RAJESH KUMAR AND SUNITA DEVI", REFUSED],
  ["Rajesh Kumar", "RK ENTERPRISES", REFUSED],
  ["Rajesh Kumar", "RAJESHKUMAR", [100, 100]],
  ["Rajesh  Kumar.", "rajesh-kumar", [100, 100]],
  ["Smt. Sunita Devi", "SUNITA DEVI", [100, 100]],
  ["Rajesh Kumar", "SHRI RAJESH KUMAR", [100, 100]],
  ["Rajesh Kumar", "RAKESH KUMAR", REVIEW],
  ["Rajesh Kumar", "RAJ KUMAR", REVIEW],
  ["Rajesh Kumar", "RAJESH", REVIEW],
  ["Rajesh Kumar", "R K", REFUSED],
  ["Mohammed Irfan", "MOHD IRFAN", REVIEW],
  ["Sunita Devi", "SUNITA DEBI", REVIEW],
  ["Rajesh Kumar", "RAJESH KUMAR & SUNITA DEVI", REFUSED],
  ["Sunita Devi", "SUNITA DEVI W/O RAJESH KUMAR", REFUSED],
  ["Rajesh Kumar", "RAJESH KUMAR ENTERPRISES", REVIEW],
  ["RK Enterprises", "RK ENTERPRISES", [100, 100]],
])("%s against %s scores in %j", (pan, bank, [low, high]) => {
  const score = holderNameScore(pan, bank);
  expect(score).toBeGreaterThanOrEqual(low);
  expect(score).toBeLessThanOrEqual(high);
});

it.each([
  [null, "RAJESH KUMAR", "AWAITING_PAN_NAME", null],
  ["Rajesh Kumar", null, "NEEDS_REVIEW", null],
  ["Rajesh Kumar", " .", "NEEDS_REVIEW", null],
  ["Rajesh Kumar", "RAJESH KUMAR", "MATCHED", 100],
  ["Rajesh Kumar", "R KUMAR", "NEEDS_REVIEW", 75],
  ["Rajesh Kumar", "SUNITA DEVI", "REFUSED", 0],
])("PAN %s, bank %s decides %s", (pan, bank, nameCheck, nameMatchScore) => {
  expect(decideHolderNameCheck(pan, bank)).toEqual({
    nameCheck,
    nameMatchScore,
  });
});
