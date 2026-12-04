/**
 * True when a mocked `$executeRaw` call is the statement that locks
 * `organizationId`'s row: a tagged template arrives as its SQL pieces, then
 * its values.
 */
export function isOrganisationRowLock(
  statement: readonly unknown[],
  organizationId: string,
): boolean {
  const [pieces, ...values] = statement;
  return (
    Array.isArray(pieces) &&
    pieces.join("").includes('FROM "organizations"') &&
    values.includes(organizationId)
  );
}
