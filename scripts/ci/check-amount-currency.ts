/**
 * Every JSON answer under `app/` names its currency beside each amount.
 * With the type checker, each `NextResponse.json` / `Response.json` body is walked,
 * and an object holding a number-like `…Paise` key with no `currency` key fails.
 * A body typed `any`, `unknown` or a bare type parameter is not seen, so a shared
 * helper that sends one stamps it itself (`withAmountCurrency`). Docs:
 * `docs/finance/10-money-in/04-razorpay-gateway-and-currency.md`.
 */
import path from "path";
import ts from "typescript";

const ROOT = path.join(__dirname, "..", "..");

/** Route files still sending an amount without a currency, with why they wait. */
const WAITING: Record<string, string> = {
  "app/api/appointments/[appointmentId]/cancel/route.ts":
    "changed by the open pricing and member-refund work",
  "app/api/checkout/own-open-order/route.ts":
    "changed by the open parallel-plans work",
  "app/api/organizations/[orgId]/billing/route.ts":
    "changed by the open practice-bookings work",
  "app/api/organizations/[orgId]/earnings/route.ts":
    "changed by the open practice-bookings work",
  "app/api/plans/consultations/[consultationPlanId]/route.ts":
    "changed by the open pricing work",
  "app/api/user/experts/route.ts": "changed by the open explore speed work",
};

const AMOUNT_KEY = /Paise$/;
const SKIPPED_OBJECTS = new Set(["Date", "Map", "Set", "Buffer", "Uint8Array"]);
const MAX_DEPTH = 8;

const configPath = path.join(ROOT, "tsconfig.json");
const config = ts.readConfigFile(configPath, ts.sys.readFile);
const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, ROOT);
const sources = parsed.fileNames.filter((f) =>
  f.startsWith(path.join(ROOT, "app") + path.sep),
);
const program = ts.createProgram(sources, { ...parsed.options, noEmit: true });
const checker = program.getTypeChecker();

function typeOfProperty(symbol: ts.Symbol): ts.Type {
  const decl = symbol.valueDeclaration ?? symbol.declarations?.[0];
  return decl
    ? checker.getTypeOfSymbolAtLocation(symbol, decl)
    : checker.getTypeOfSymbol(symbol);
}

function isAmount(symbol: ts.Symbol): boolean {
  if (!AMOUNT_KEY.test(symbol.getName())) return false;
  const type = typeOfProperty(symbol);
  const parts = type.isUnion() ? type.types : [type];
  return parts.some(
    (p) =>
      (p.flags &
        (ts.TypeFlags.NumberLike |
          ts.TypeFlags.BigIntLike |
          ts.TypeFlags.StringLike)) !==
      0,
  );
}

function walk(
  type: ts.Type,
  at: string,
  seen: Set<ts.Type>,
  found: string[],
  depth: number,
): void {
  if (depth > MAX_DEPTH || seen.has(type)) return;
  if (type.isUnion()) {
    for (const part of type.types) walk(part, at, seen, found, depth);
    return;
  }
  if (checker.isArrayType(type) || checker.isTupleType(type)) {
    for (const item of checker.getTypeArguments(type as ts.TypeReference)) {
      walk(item, `${at}[]`, seen, found, depth + 1);
    }
    return;
  }
  if ((type.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection)) === 0) {
    return;
  }
  const name = type.getSymbol()?.getName();
  if (name && SKIPPED_OBJECTS.has(name)) return;
  seen.add(type);
  const props = checker.getPropertiesOfType(type);
  const amounts = props.filter(isAmount).map((p) => p.getName());
  if (amounts.length && !props.some((p) => p.getName() === "currency")) {
    found.push(`${at || "<body>"} { ${amounts.join(", ")} }`);
  }
  for (const prop of props) {
    walk(
      typeOfProperty(prop),
      `${at}.${prop.getName()}`,
      seen,
      found,
      depth + 1,
    );
  }
  seen.delete(type);
}

const offenders = new Map<string, string[]>();
for (const sf of program.getSourceFiles()) {
  if (!sources.includes(sf.fileName)) continue;
  const rel = path.relative(ROOT, sf.fileName).split(path.sep).join("/");
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.arguments[0]) {
      const callee = node.expression.getText(sf);
      if (callee === "NextResponse.json" || callee === "Response.json") {
        const found: string[] = [];
        walk(
          checker.getTypeAtLocation(node.arguments[0]),
          "",
          new Set(),
          found,
          0,
        );
        if (found.length) {
          const line =
            sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          const list = offenders.get(rel) ?? [];
          list.push(...found.map((f) => `line ${line}: ${f}`));
          offenders.set(rel, list);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

const failures: string[] = [];
for (const [file, found] of offenders) {
  if (file in WAITING) continue;
  failures.push(`${file}\n${found.map((f) => `    ${f}`).join("\n")}`);
}
const stale = Object.keys(WAITING).filter((file) => !offenders.has(file));

if (failures.length) {
  console.error(
    "Amounts sent without a currency beside them. Wrap the body in withAmountCurrency (lib/payments/settlement-currency.ts):\n" +
      failures.map((f) => `  - ${f}`).join("\n"),
  );
}
if (stale.length) {
  console.error(
    "These files now name their currency; delete them from WAITING in scripts/ci/check-amount-currency.ts:\n" +
      stale.map((f) => `  - ${f}`).join("\n"),
  );
}
if (failures.length || stale.length) process.exit(1);
console.log(`Every amount in ${sources.length} app files names its currency.`);
