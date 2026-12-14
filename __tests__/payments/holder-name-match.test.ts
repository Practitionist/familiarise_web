/**
 * The bank's holder name against the PAN name: each vector lands in its band, and the
 * band decides the name check.
 */
import {
  decideHolderNameCheck,
  holderNameScore,
} from "../../lib/payments/payouts/holder-name-match";
import { validationFields } from "../../lib/payments/payouts/payout-account-name-check";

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
  ["Rajesh Kumar", "RAJESH KUMAR ENTERPRISES", REFUSED],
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

it("pairs the words for the best total, so the PAN name's word order does not change the score", () => {
  expect(holderNameScore("RAM RAJ KUMAR", "R RAMESH KUMAR")).toBe(67);
  expect(holderNameScore("RAJ RAM KUMAR", "R RAMESH KUMAR")).toBe(67);
});

/** Every order of a name's words. */
function orders(name: string): string[] {
  const words = name.split(" ");
  if (words.length === 1) return words;
  return words.flatMap((word, i) =>
    orders([...words.slice(0, i), ...words.slice(i + 1)].join(" ")).map(
      (rest) => `${word} ${rest}`,
    ),
  );
}

it.each([
  ["RAM RAJ KUMAR", "R RAMESH KUMAR"],
  ["Rajesh Kumar Sharma", "R K SHARMA"],
  ["Mohammed Irfan Khan", "MOHD I KHAN"],
  ["Sunita Devi Rao", "SUNITA D RAO"],
  ["Rajesh Kumar", "RAKESH KUMAAR"],
  ["Rajesh Kumar", "RA JESH KUMAR"],
  ["Rajesh Kumar Sharma", "RAJESHKUMAR SHARMA"],
  ["Rajesh Kumar", "MR RAJESH KUMAR"],
  ["Sunita Devi", "SMT SUNITA DEVI W/O RAJESH"],
])("no order of the words of %s or %s changes their score", (pan, bank) => {
  const scores = new Set(
    orders(pan).flatMap((p) => orders(bank).map((b) => holderNameScore(p, b))),
  );
  expect([...scores]).toEqual([holderNameScore(pan, bank)]);
});

it("scores two names of over twelve words each as unpaired unless they hold the same words, in any order", () => {
  const words =
    "Anand Bala Chandra Dev Esha Farid Gita Hari Indu Jaya Kiran Lata Mohan".split(
      " ",
    );
  const long = words.join(" ");
  expect(holderNameScore(long, long.toUpperCase())).toBe(100);
  expect(holderNameScore(long, [...words].reverse().join(" "))).toBe(100);
  expect(holderNameScore(long, [...words.slice(1), "Nisha"].join(" "))).toBe(0);
});

describe("a joint name or a bank word the PAN lacks is never verified without a person", () => {
  const PAN = "RAJESH DEV KUMAR SHARMA";
  it.each([
    [PAN, "RAJESH DEV KUMAR SHARMA / ASHA", "REFUSED"],
    ["Rajesh Kumar & Asha", "RAJESH KUMAR & ASHA", "REFUSED"],
    ["Sunita Devi", "SUNITA DEVI W/O RAJESH KUMAR", "REFUSED"],
    [PAN, "RAJESH DEV KUMAR SHARMA TEXTILES", "NEEDS_REVIEW"],
    [PAN, "RAJESH DEV KUMAR SHARMA DEVI", "NEEDS_REVIEW"],
    [PAN, "RAJESH SHARMA", "NEEDS_REVIEW"],
    [PAN, "RAJESH DEV KUMAR SHARMA", "MATCHED"],
    ["Rajesh Kumar", "R KUMAR", "NEEDS_REVIEW"],
    ["Rajesh Kumar", "RAJESH KUMAAR", "MATCHED"],
  ] as const)(
    "PAN %s, bank %s, the ₹1 from the account received: %s",
    (pan, bank, nameCheck) => {
      const fields = validationFields(
        pan,
        { valid: true, registeredName: bank },
        true,
      );
      expect(fields.nameCheck).toBe(nameCheck);
      expect(fields.isVerified).toBe(nameCheck === "MATCHED");
    },
  );
});

it.each([
  ["Rajesh Kumar", "RAJESH KUMAR"],
  ["Rajesh Kumar", "RAAJESH KUMAR"],
])(
  "a typed account the bank holds under %s's exact or near name, %s, waits for a person with its score",
  (pan, bank) => {
    const fields = validationFields(
      pan,
      { valid: true, registeredName: bank },
      false,
    );
    expect(fields).toMatchObject({
      nameCheck: "NEEDS_REVIEW",
      isVerified: false,
      nameMatchScore: holderNameScore(pan, bank),
    });
    expect(
      validationFields(pan, { valid: true, registeredName: bank }, true),
    ).toMatchObject({ nameCheck: "MATCHED", isVerified: true });
  },
);

it.each([
  ["Rajesh Kumar", "RA JESH KUMAR"],
  ["Rajesh Kumar", "KUMAR RA JESH"],
  ["Rajesh Kumar", "KUMARRAJESH"],
  ["Rajesh Kumar", "RAJESH KUMAR MR"],
])(
  "PAN %s against bank %s, a name split, run together or with an honorific anywhere, is matched",
  (pan, bank) => {
    expect(holderNameScore(pan, bank)).toBe(100);
    expect(decideHolderNameCheck(pan, bank).nameCheck).toBe("MATCHED");
  },
);

it.each([
  ["Rajesh Kumar", "RAJESH KUMAR ＆", "REFUSED"],
  ["Rajesh Kumar", "RAJESH KUMAR／ASHA", "REFUSED"],
  ["Rajesh Kumar", "RAJESH KUMAR ﹠ ASHA", "REFUSED"],
  ["Rajesh Kumar", "RAJESH KUMAR", "MATCHED"],
  ["Rajesh Kumar", "ＲＡＪＥＳＨ KUMAR", "MATCHED"],
])(
  "PAN %s against bank %j, a Unicode form of a sign or a space, decides %s as its ASCII form does",
  (pan, bank, nameCheck) => {
    expect(decideHolderNameCheck(pan, bank).nameCheck).toBe(nameCheck);
  },
);

/** The name with its spaces as no-break or ideographic spaces and its letters full width. */
const unicodeForms = (name: string) => [
  name.replace(/ /g, " "),
  name.replace(/ /g, "　"),
  name.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0)),
  name.replace(/&/g, "＆").replace(/\//g, "／"),
];

it.each([
  ["Rajesh Kumar", "RAJESH KUMAR & ASHA"],
  ["Rajesh Kumar", "RAJESH KUMAR / ASHA"],
  ["Rajesh Kumar Sharma", "R K SHARMA"],
  ["Rajesh Kumar", "RA JESH KUMAR"],
])("no Unicode form of %s's bank name %s changes its score", (pan, bank) => {
  const scores = new Set(
    unicodeForms(bank).map((form) => holderNameScore(pan, form)),
  );
  expect([...scores]).toEqual([holderNameScore(pan, bank)]);
});

it.each([
  ["Amit Sharma", "AMITA SHARMA"],
  ["Amita Sharma", "AMIT SHARMA"],
  ["Arun Kumar", "ARUNA KUMAR"],
  ["Aruna Kumar", "ARUN KUMAR"],
  ["Krishn Rao", "KRISHNA RAO"],
  ["Krishna Rao", "KRISHN RAO"],
  ["Shiv Kumar", "SHIVA KUMAR"],
  ["Shiva Kumar", "SHIV KUMAR"],
])(
  "PAN %s against bank %s, a word that differs only by a final vowel, waits for a person even with the ₹1",
  (pan, bank) => {
    expect(holderNameScore(pan, bank)).toBe(84);
    expect(
      validationFields(pan, { valid: true, registeredName: bank }, true),
    ).toMatchObject({ nameCheck: "NEEDS_REVIEW", isVerified: false });
  },
);

it.each([
  ["Rajesh Kumar", "RAAJESH KUMAR"],
  ["Rajesh Kumar", "RAJESH KUMAAR"],
])(
  "PAN %s against bank %s, a vowel added inside a word, still passes",
  (pan, bank) => {
    expect(holderNameScore(pan, bank)).toBe(95);
    expect(decideHolderNameCheck(pan, bank).nameCheck).toBe("MATCHED");
  },
);

it.each([
  ["Sunita Devi", "SUNEETA DEVI"],
  ["Suneeta Devi", "SUNITA DEVI"],
  ["Gita Rao", "GEETA RAO"],
  ["Geeta Rao", "GITA RAO"],
  ["Dipak Shah", "DEEPAK SHAH"],
  ["Deepak Shah", "DIPAK SHAH"],
  ["Puja Shah", "POOJA SHAH"],
  ["Pooja Shah", "PUJA SHAH"],
])(
  "PAN %s against bank %s, EE for I or OO for U inside a word, is the same name and verifies with the ₹1",
  (pan, bank) => {
    expect(holderNameScore(pan, bank)).toBe(95);
    expect(
      validationFields(pan, { valid: true, registeredName: bank }, true),
    ).toMatchObject({ nameCheck: "MATCHED", isVerified: true });
  },
);

it.each([
  ["Ravi Kumar", "RAVEE KUMAR"],
  ["Ravee Kumar", "RAVI KUMAR"],
  ["Raju Kumar", "RAJOO KUMAR"],
  ["Rajoo Kumar", "RAJU KUMAR"],
])(
  "PAN %s against bank %s, EE for I or OO for U at the end of a word, is a final vowel's change and waits for a person",
  (pan, bank) => {
    expect(holderNameScore(pan, bank)).toBe(84);
    expect(decideHolderNameCheck(pan, bank).nameCheck).toBe("NEEDS_REVIEW");
  },
);

it.each([
  ["Rup Sen", "ARUP SEN"],
  ["Arup Sen", "RUP SEN"],
  ["Nil Sen", "ANIL SEN"],
  ["Anil Sen", "NIL SEN"],
  ["Mit Shah", "AMIT SHAH"],
  ["Amit Shah", "MIT SHAH"],
])(
  "PAN %s against bank %s, a vowel added or dropped at the front of a word, waits for a person even with the ₹1",
  (pan, bank) => {
    expect(holderNameScore(pan, bank)).toBe(84);
    expect(
      validationFields(pan, { valid: true, registeredName: bank }, true),
    ).toMatchObject({ nameCheck: "NEEDS_REVIEW", isVerified: false });
  },
);

it.each([
  ["Ana Rao", "ANNA RAO"],
  ["Anna Rao", "ANA RAO"],
  ["Mohamed Irfan", "MOHAMMED IRFAN"],
  ["Mohammed Irfan", "MOHAMED IRFAN"],
])("PAN %s against bank %s, a doubled consonant, still passes", (pan, bank) => {
  expect(holderNameScore(pan, bank)).toBe(95);
  expect(decideHolderNameCheck(pan, bank).nameCheck).toBe("MATCHED");
});

it.each([
  ["Amir Khan", "AAMIR KHAN"],
  ["Aamir Khan", "AMIR KHAN"],
  ["Asha Rao", "AASHA RAO"],
  ["Aasha Rao", "ASHA RAO"],
  ["Anand Rao", "AANAND RAO"],
  ["Aanand Rao", "ANAND RAO"],
])(
  "PAN %s against bank %s, a doubled first vowel, is the same name and verifies with the ₹1",
  (pan, bank) => {
    expect(holderNameScore(pan, bank)).toBe(95);
    expect(
      validationFields(pan, { valid: true, registeredName: bank }, true),
    ).toMatchObject({ nameCheck: "MATCHED", isVerified: true });
  },
);

it.each([
  ["Amit Rao", "AMIT RAO HUF"],
  ["Amit Rao", "AMIT RAO PVT LTD"],
  ["Amit Rao", "AMIT RAO LTD"],
  ["Amit Rao", "AMIT RAO LLP"],
  ["Amit Rao", "AMIT RAO ENTERPRISES"],
  ["Amit Rao", "AMIT RAO TRADERS"],
  ["Amit Rao", "AMIT RAO CO"],
  ["Amit Rao", "AMIT RAO SONS"],
  ["Amit Rao", "AMIT RAO AND SONS"],
  ["Amit Rao", "AMIT RAO & CO"],
  ["Amit Kumar Rao HUF", "AMIT KUMAR RAO"],
  ["Amit Kumar Sharma Rao HUF", "AMIT KUMAR SHARMA RAO"],
])(
  "PAN %s against bank %s, a business or family entity on one side only, needs a document",
  (pan, bank) => {
    expect(holderNameScore(pan, bank)).toBeLessThan(60);
    expect(decideHolderNameCheck(pan, bank).nameCheck).toBe("REFUSED");
  },
);

it("a business name both sides carry is matched", () => {
  expect(holderNameScore("RK Enterprises", "RK ENTERPRISES")).toBe(100);
});

it.each([
  ["Ravi Kumar Sharma Gupta", "RANI KUMAR SHARMA GUPTA"],
  ["Rani Kumar Sharma Gupta", "RAVI KUMAR SHARMA GUPTA"],
  ["Om Kumar Sharma Gupta", "OMA KUMAR SHARMA GUPTA"],
  ["Oma Kumar Sharma Gupta", "OM KUMAR SHARMA GUPTA"],
])(
  "PAN %s against bank %s, two different given names in a long name, does not verify even with the ₹1",
  (pan, bank) => {
    expect(holderNameScore(pan, bank)).toBeLessThan(85);
    expect(
      validationFields(pan, { valid: true, registeredName: bank }, true),
    ).toMatchObject({ isVerified: false });
  },
);

it.each([
  ["Amit Das", "AMIT ∕ DAS"],
  ["Amit Das", "AMIT ／ DAS"],
  ["Amit Das", "AMIT DAS ∕ ASHA DAS"],
])(
  "PAN %s against bank %j, a slash in any form, is a joint account and needs a document",
  (pan, bank) => {
    expect(holderNameScore(pan, bank)).toBeLessThan(60);
    expect(
      validationFields(pan, { valid: true, registeredName: bank }, true),
    ).toMatchObject({ isVerified: false });
  },
);

/** Each pair both ways. */
const bothWays = (pairs: [string, string][]) =>
  pairs.flatMap(([a, b]): [string, string][] => [
    [a, b.toUpperCase()],
    [b, a.toUpperCase()],
  ]);

it.each(
  bothWays([
    ["Ravi Kumar Sharma Gupta Rao", "Rani Kumar Sharma Gupta Rao"],
    ["Ram Kumar Sharma Gupta", "Ramesh Kumar Sharma Gupta"],
    ["Sita Kumari Sharma Gupta", "Savita Kumari Sharma Gupta"],
    ["Ravi Kumar Sharma Gupta", "R Kumar Sharma Gupta"],
    ["Ravi Kumar Sharma Gupta", "Kumar Sharma Gupta"],
    ["Ravi Kumar Sharma Gupta", "Ravi Gupta"],
    ["Ravi Kumar Sharma Gupta Rao", "Kumar Sharma Gupta Rao"],
    ["Mona Sharma", "Moana Sharma"],
    ["Rajesh Kumar", "R Kumar"],
    ["Rajesh Kumar", "Rajesh K"],
    ["Rajesh Kumar Sharma", "R K Sharma"],
    ["Sunita Devi Rao", "Sunita D Rao"],
    ["Amit Sharma", "Amita Sharma"],
    ["Nil Sen", "Anil Sen"],
  ]),
)(
  "PAN %s against bank %s, a close name but not the same, goes to a person even with the ₹1",
  (pan, bank) => {
    expect(decideHolderNameCheck(pan, bank).nameCheck).not.toBe("MATCHED");
    expect(
      validationFields(pan, { valid: true, registeredName: bank }, true),
    ).toMatchObject({ isVerified: false });
  },
);

it.each(
  bothWays([
    ["Amit Das", "Amit + Das"],
    ["Amit Das", "Amit, Das"],
    ["Amit Das", "Amit Das · Asha Das"],
    ["Amit Das", "Amit Das ⁄ Asha Das"],
    ["Amit Das", "Amit Das + Asha Das"],
    ["Amit Das", "Amit Das, Asha Das"],
    ["Amit Rao", "Amit Rao Brothers"],
    ["Amit Rao", "Amit Rao Bros"],
  ]),
)(
  "PAN %s against bank %s, a joint sign or a business on either side, needs a document",
  (pan, bank) => {
    expect(holderNameScore(pan, bank)).toBeLessThan(60);
    expect(
      validationFields(pan, { valid: true, registeredName: bank }, true),
    ).toMatchObject({ isVerified: false });
  },
);

it.each(
  bothWays([
    ["Rajesh Kumar", "Rajesh Kumar"],
    ["Rajesh Kumar", "Kumar Rajesh"],
    ["Rajesh Kumar", "Raajesh Kumar"],
    ["Sunita Devi", "Suneeta Devi"],
    ["Puja Shah", "Pooja Shah"],
    ["Amir Khan", "Aamir Khan"],
    ["Rajesh Kumar", "Rajeshkumar"],
    ["Rajesh Kumar", "Ra Jesh Kumar"],
    ["Rajesh Kumar", "Kumar Ra Jesh"],
    ["Anita D'Souza", "Anita DSouza"],
    ["Anita D'Souza", "Anita D’Souza"],
    ["Rajesh Kumar", "Rajesh-Kumar"],
    ["Omar Al-Hassan", "Omar Al Hassan"],
  ]),
)(
  "PAN %s against bank %s, the same name or a listed spelling of it, verifies with the ₹1",
  (pan, bank) => {
    expect(holderNameScore(pan, bank)).toBeGreaterThanOrEqual(85);
    expect(
      validationFields(pan, { valid: true, registeredName: bank }, true),
    ).toMatchObject({ nameCheck: "MATCHED", isVerified: true });
  },
);
