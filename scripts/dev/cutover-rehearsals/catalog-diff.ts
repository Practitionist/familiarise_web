/**
 * Diffs the full catalogs (every non-system schema, with grants) of two local databases, using
 * rehearsal 2's twelve categories. Exit 1 on any difference. Localhost URLs only.
 *
 * Usage: tsx scripts/dev/cutover-rehearsals/catalog-diff.ts <url-a> <url-b>
 */
import {
  type Catalog,
  diffCatalogs,
  readCatalog,
  rehearsalServer,
  withClient,
} from "../../db/cutover-rehearsal";

/**
 * An owner-only table ACL is the default, and `pg_dump` leaves a default ACL out of the archive, so the
 * restore holds NULL where a database that once revoked a grant holds an explicit owner entry.
 */
function normalise(catalog: Catalog): Catalog {
  const ownerOnly = /acl=\{postgres=arwdDxtm\/postgres\}/g;
  return Object.fromEntries(
    Object.entries(catalog).map(([category, lines]) => [
      category,
      lines.map((line) => line.replace(ownerOnly, "acl=-")),
    ]),
  );
}

async function main(): Promise<void> {
  const [a, b] = process.argv.slice(2);
  if (!a || !b) throw new Error("usage: catalog-diff.ts <url-a> <url-b>");
  rehearsalServer(a);
  rehearsalServer(b);
  const [rawLeft, rawRight] = await Promise.all([
    withClient(a, readCatalog),
    withClient(b, readCatalog),
  ]);
  const left = normalise(rawLeft);
  const right = normalise(rawRight);
  const diff = diffCatalogs(left, right, []);
  const sizes = Object.entries(left)
    .map(([k, v]) => `${k} ${v.length}`)
    .join(", ");
  console.log(`catalog: ${sizes}`);
  for (const line of diff.unexpected) console.log(line);
  console.log(`catalog diff: ${diff.unexpected.length} differences`);
  if (diff.unexpected.length > 0) process.exit(1);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
