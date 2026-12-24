/** The journeys' own connection to the throwaway database, for the rows behind each screen. */
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@prisma/client";

import { assertLocalTargets, databaseUrl } from "./local-env";

export function openDatabase(): PrismaClient {
  assertLocalTargets();
  return new PrismaClient({
    adapter: new PrismaPg({ connectionString: databaseUrl() }),
  });
}
