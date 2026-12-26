/**
 * A contract renewed early starts before the one it replaces ends, so its own
 * span is longer than a term. The term runs from the replaced contract's end.
 */
export function renewedEnd(
  contract: { effectiveFrom: Date; effectiveTo: Date },
  replacedEnd: Date | null | undefined,
): Date {
  const start =
    replacedEnd && replacedEnd > contract.effectiveFrom
      ? replacedEnd
      : contract.effectiveFrom;
  return new Date(
    contract.effectiveTo.getTime() +
      (contract.effectiveTo.getTime() - start.getTime()),
  );
}
