/**
 * Sessions are UTC, and the check says so loudly when one is not. The second
 * client is a private pool whose own connection runs SET TIME ZONE, so the
 * shared pool never sees another zone.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";

import { Client, Pool, type PoolConfig } from "pg";

import { utcPoolConfig } from "../../lib/db/utc-session";
import prisma from "../../lib/prisma";
import { applySidecarStatements } from "../../scripts/db/apply-sidecar-statements";
import {
  readSessionTimeZone,
  sessionTimeZoneProblems,
} from "../../scripts/db/session-time-zone";
import { splitSqlStatements } from "../../scripts/db/sql-chunks";
import { seedUser } from "./seed";

const INSTANT = new Date("2026-12-02T10:00:00.000Z");
const KOLKATA_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;

let kolkataPool: Pool;
let kolkata: PrismaClient;

/** Every row this file creates, removed by id once it finishes. */
const fixtures = { users: new Set<string>(), feedback: new Set<string>() };

async function seedFixtureUser() {
  const seeded = await seedUser();
  fixtures.users.add(seeded.userId);
  return seeded;
}

/** Whether a backend with this pid is still connected, seen from a connection of its own. */
async function backendOpen(pid: number): Promise<boolean> {
  const observer = new Client({ connectionString: process.env.DATABASE_URL });
  await observer.connect();
  try {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const { rowCount } = await observer.query(
        "SELECT 1 FROM pg_stat_activity WHERE pid = $1",
        [pid],
      );
      if (rowCount === 0) return false;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return true;
  } finally {
    await observer.end();
  }
}

afterAll(async () => {
  const users = { id: { in: [...fixtures.users] } };
  const feedback = { id: { in: [...fixtures.feedback] } };
  let pid: number | undefined;
  try {
    await prisma.platformFeedback.deleteMany({ where: feedback });
    await prisma.user.deleteMany({ where: users });
    const left = {
      feedback: await prisma.platformFeedback.count({ where: feedback }),
      users: await prisma.user.count({ where: users }),
    };
    if (left.feedback + left.users > 0) {
      throw new Error(
        `fixture rows remain after cleanup: ${JSON.stringify(left)}`,
      );
    }
    [{ pid }] = await prisma.$queryRaw<
      { pid: number }[]
    >`SELECT pg_backend_pid() AS pid`;
  } finally {
    // The shared setup hook may already have disconnected; these queries reopened the pool.
    await prisma.$disconnect();
  }
  if (pid !== undefined && (await backendOpen(pid))) {
    throw new Error(`the cleanup's backend ${pid} is still open`);
  }
});

beforeAll(() => {
  kolkataPool = new Pool({
    connectionString: process.env.DATABASE_URL,
    max: 1,
  });
  kolkataPool.on("connect", (client) => {
    void client.query("SET TIME ZONE 'Asia/Kolkata'");
  });
  kolkata = new PrismaClient({ adapter: new PrismaPg(kolkataPool) });
});

afterAll(async () => {
  await kolkata.$disconnect();
  await kolkataPool.end();
});

/** The stored instants as epoch milliseconds, which no session zone changes. */
async function storedEpochs(userId: string) {
  const [row] = await prisma.$queryRaw<
    { banExpires: number; termsAcceptedAt: number }[]
  >`
    SELECT (extract(epoch FROM "banExpires") * 1000)::float8 AS "banExpires",
           (extract(epoch FROM "termsAcceptedAt") * 1000)::float8 AS "termsAcceptedAt"
    FROM "users" WHERE id = ${userId}`;
  return row;
}

describe("the application's Prisma client", () => {
  it("runs in UTC on a database whose own setting is UTC", async () => {
    const tz = await readSessionTimeZone((sql) => prisma.$queryRawUnsafe(sql));
    expect(tz.sessionZone).toMatch(/^(Etc\/)?UTC$/i);
    expect(tz.databaseZone).toMatch(/^(Etc\/)?UTC$/i);
    expect(sessionTimeZoneProblems(tz)).toEqual([]);
  });

  it("stores and reads back the same instant in a timestamptz and a timestamp column", async () => {
    const { userId } = await seedFixtureUser();
    await prisma.user.update({
      where: { id: userId },
      data: { banExpires: INSTANT, termsAcceptedAt: INSTANT },
    });

    const read = await prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { banExpires: true, termsAcceptedAt: true },
    });
    expect(read.banExpires?.toISOString()).toBe(INSTANT.toISOString());
    expect(read.termsAcceptedAt?.toISOString()).toBe(INSTANT.toISOString());
    expect(await storedEpochs(userId)).toEqual({
      banExpires: INSTANT.getTime(),
      termsAcceptedAt: INSTANT.getTime(),
    });
  });
});

it("the sidecar applies inside the applier's transaction and is idempotent", async () => {
  const statements = splitSqlStatements(
    readFileSync(
      path.join(process.cwd(), "prisma/sql/database-settings.sql"),
      "utf8",
    ),
  );
  await applySidecarStatements(prisma, statements);
  await applySidecarStatements(prisma, statements);
  const tz = await readSessionTimeZone((sql) => prisma.$queryRawUnsafe(sql));
  expect(tz.databaseZone).toBe("UTC");
});

it("PrismaPg hands its start-up options to the server", async () => {
  const client = new PrismaClient({
    adapter: new PrismaPg({
      connectionString: process.env.DATABASE_URL,
      max: 1,
      options: "-c timezone=Asia/Kolkata",
    }),
  });
  try {
    const tz = await readSessionTimeZone((sql) => client.$queryRawUnsafe(sql));
    expect(tz.sessionZone).toBe("Asia/Kolkata");
  } finally {
    await client.$disconnect();
  }
});

describe("a URL that carries its own start-up options", () => {
  /** DATABASE_URL with each value appended as its own `options` parameter. */
  const withOptions = (...values: string[]) => {
    const url = new URL(process.env.DATABASE_URL ?? "");
    for (const value of values) url.searchParams.append("options", value);
    return url.toString();
  };

  /** The session zone, its statement_timeout, and how a stored 10:00 UTC reads back. */
  async function sessionOf(config: PoolConfig) {
    const { userId } = await seedFixtureUser();
    await prisma.user.update({
      where: { id: userId },
      data: { banExpires: INSTANT },
    });
    const client = new PrismaClient({
      adapter: new PrismaPg({ ...config, max: 1 }),
    });
    try {
      const tz = await readSessionTimeZone((sql) =>
        client.$queryRawUnsafe(sql),
      );
      const [timeout] = await client.$queryRawUnsafe<
        { statement_timeout: string }[]
      >("SHOW statement_timeout");
      const read = await client.user.findUniqueOrThrow({
        where: { id: userId },
        select: { banExpires: true },
      });
      return {
        zone: tz.sessionZone,
        statementTimeout: timeout.statement_timeout,
        banExpires: read.banExpires?.toISOString(),
      };
    } finally {
      await client.$disconnect();
    }
  }

  it("replaces the configured UTC option when handed to the driver as it is", async () => {
    const session = await sessionOf({
      connectionString: withOptions("", "-c timezone=Asia/Kolkata"),
      options: "-c timezone=UTC",
    });
    expect(session.zone).toBe("Asia/Kolkata");
    expect(session.banExpires).toBe("2026-12-02T15:30:00.000Z");
  });

  it("is refused when an empty first options value hides another zone in the last", () => {
    expect(() =>
      utcPoolConfig({
        connectionString: withOptions("", "-c timezone=Asia/Kolkata"),
      }),
    ).toThrow('"Asia/Kolkata"');
  });

  it("opens a UTC session that keeps an unrelated option and round-trips an instant", async () => {
    const session = await sessionOf(
      utcPoolConfig({
        connectionString: withOptions("-c statement_timeout=5000"),
      }),
    );
    expect(session).toEqual({
      zone: "UTC",
      statementTimeout: "5s",
      banExpires: INSTANT.toISOString(),
    });
  });

  it("reads a stored 10:00 UTC as 10:00 when a nested connectionString asks for another zone", async () => {
    const outer = new URL(process.env.DATABASE_URL ?? "");
    outer.searchParams.set(
      "connectionString",
      withOptions("", "-c timezone=Asia/Kolkata"),
    );
    const session = await sessionOf(
      utcPoolConfig({ connectionString: outer.toString() }),
    );
    expect(session).toEqual(
      expect.objectContaining({
        zone: "UTC",
        banExpires: INSTANT.toISOString(),
      }),
    );
  });

  it("opens in another zone when a NUL in application_name adds a start-up field, handed to the driver as it is", async () => {
    const url = new URL(process.env.DATABASE_URL ?? "");
    url.searchParams.set("application_name", "review\0TimeZone\0Asia/Kolkata");
    const session = await sessionOf({
      connectionString: url.toString(),
      options: "-c timezone=UTC",
    });
    expect(session.zone).toBe("Asia/Kolkata");
    expect(session.banExpires).toBe("2026-12-02T15:30:00.000Z");
  });

  it("is refused when application_name or options carries a NUL", () => {
    for (const [key, value] of [
      ["application_name", "review\0TimeZone\0Asia/Kolkata"],
      ["options", "-c statement_timeout=5000\0TimeZone\0Asia/Kolkata"],
    ]) {
      const url = new URL(process.env.DATABASE_URL ?? "");
      url.searchParams.set(key, value);
      expect(() => utcPoolConfig({ connectionString: url.toString() })).toThrow(
        "NUL",
      );
    }
  });

  it("is refused when it names another zone", () => {
    expect(() =>
      utcPoolConfig({
        connectionString: withOptions("-c timezone=Asia/Kolkata"),
      }),
    ).toThrow('"Asia/Kolkata"');
  });
});

const NESTED_USER = {
  user: { select: { banExpires: true, termsAcceptedAt: true } },
} as const;
type Strategy = "join" | "query";
type NestedRow = {
  user: { banExpires: Date | null; termsAcceptedAt: Date | null };
};

/** A user nested under its feedback row, loaded with join (JSON) and query loading. */
async function nestedReads(
  userId: string,
  read: (id: string, relationLoadStrategy: Strategy) => Promise<NestedRow>,
) {
  const feedback = await prisma.platformFeedback.create({
    data: {
      userId,
      title: "Time zone",
      description: "Nested read",
      category: "GENERAL",
    },
    select: { id: true },
  });
  fixtures.feedback.add(feedback.id);
  const iso = (row: NestedRow) => [
    row.user.banExpires?.toISOString(),
    row.user.termsAcceptedAt?.toISOString(),
  ];
  return {
    join: iso(await read(feedback.id, "join")),
    query: iso(await read(feedback.id, "query")),
  };
}

it("join and query loading agree on nested instants only on a UTC session", async () => {
  const { userId } = await seedFixtureUser();
  await prisma.user.update({
    where: { id: userId },
    data: { banExpires: INSTANT, termsAcceptedAt: INSTANT },
  });
  const iso = INSTANT.toISOString();
  const late = new Date(INSTANT.getTime() + KOLKATA_OFFSET_MS).toISOString();

  expect(
    await nestedReads(userId, (id, relationLoadStrategy) =>
      prisma.platformFeedback.findUniqueOrThrow({
        where: { id },
        select: NESTED_USER,
        relationLoadStrategy,
      }),
    ),
  ).toEqual({
    join: [iso, iso],
    query: [iso, iso],
  });
  // Join loading parses the JSON offset; query loading drops it.
  expect(
    await nestedReads(userId, (id, relationLoadStrategy) =>
      kolkata.platformFeedback.findUniqueOrThrow({
        where: { id },
        select: NESTED_USER,
        relationLoadStrategy,
      }),
    ),
  ).toEqual({
    join: [iso, iso],
    query: [late, iso],
  });
});

describe("a session in Asia/Kolkata", () => {
  it("is reported by the check, naming its SET as the cause", async () => {
    const tz = await readSessionTimeZone((sql) => kolkata.$queryRawUnsafe(sql));
    expect(tz.sessionZone).toBe("Asia/Kolkata");
    expect(tz.sessionZoneSource).toBe("session");
    const problems = sessionTimeZoneProblems(tz);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('"Asia/Kolkata", not UTC');
    expect(problems[0]).toContain("SET");
  });

  it("reads a correctly stored timestamptz 5.5 hours late", async () => {
    const { userId } = await seedFixtureUser();
    await prisma.user.update({
      where: { id: userId },
      data: { banExpires: INSTANT, termsAcceptedAt: INSTANT },
    });

    const read = await kolkata.user.findUniqueOrThrow({
      where: { id: userId },
      select: { banExpires: true, termsAcceptedAt: true },
    });
    expect(read.banExpires?.getTime()).toBe(
      INSTANT.getTime() + KOLKATA_OFFSET_MS,
    );
    expect(read.termsAcceptedAt?.getTime()).toBe(INSTANT.getTime());
  });

  it("stores a timestamptz 5.5 hours early while reading its own write back unchanged", async () => {
    const { userId } = await seedFixtureUser();
    await kolkata.user.update({
      where: { id: userId },
      data: { banExpires: INSTANT, termsAcceptedAt: INSTANT },
    });

    const read = await kolkata.user.findUniqueOrThrow({
      where: { id: userId },
      select: { banExpires: true, termsAcceptedAt: true },
    });
    expect(read.banExpires?.toISOString()).toBe(INSTANT.toISOString());
    expect(read.termsAcceptedAt?.toISOString()).toBe(INSTANT.toISOString());
    expect(await storedEpochs(userId)).toEqual({
      banExpires: INSTANT.getTime() - KOLKATA_OFFSET_MS,
      termsAcceptedAt: INSTANT.getTime(),
    });
  });

  it("stores a Prisma-filled @default(now()) 5.5 hours early", async () => {
    const id = randomUUID();
    fixtures.users.add(id);
    const before = Date.now();
    await kolkata.user.create({
      data: { id, name: "Kolkata", email: `${id}@db-tier.example.invalid` },
    });
    const after = Date.now();
    const [{ createdAtMs }] = await prisma.$queryRaw<{ createdAtMs: number }[]>`
      SELECT (extract(epoch FROM "createdAt") * 1000)::float8 AS "createdAtMs"
      FROM "users" WHERE id = ${id}`;
    expect(createdAtMs).toBeGreaterThanOrEqual(before - KOLKATA_OFFSET_MS);
    expect(createdAtMs).toBeLessThanOrEqual(after - KOLKATA_OFFSET_MS);
  });

  it("compares a future plain timestamp with now() as already past", async () => {
    const { userId } = await seedFixtureUser();
    await prisma.user.update({
      where: { id: userId },
      data: { termsAcceptedAt: new Date(Date.now() + 60 * 60 * 1000) },
    });
    const past = (db: { $queryRawUnsafe: typeof prisma.$queryRawUnsafe }) =>
      db
        .$queryRawUnsafe<{ past: boolean }[]>(
          `SELECT "termsAcceptedAt" < now() AS "past" FROM "users" WHERE id = $1`,
          userId,
        )
        .then(([row]) => row.past);
    expect(await past(prisma)).toBe(false);
    expect(await past(kolkata)).toBe(true);
  });

  it("reads the database's now() 5.5 hours late", async () => {
    const select = (db: { $queryRawUnsafe: typeof prisma.$queryRawUnsafe }) =>
      db.$queryRawUnsafe<{ now: Date }[]>(`SELECT now() AS "now"`);
    const [utcRow] = await select(prisma);
    const [kolkataRow] = await select(kolkata);
    expect(Math.abs(utcRow.now.getTime() - Date.now())).toBeLessThan(60_000);
    expect(
      Math.abs(kolkataRow.now.getTime() - KOLKATA_OFFSET_MS - Date.now()),
    ).toBeLessThan(60_000);
  });
});

describe("a login role with its own time zone", () => {
  const role = `tz_probe_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const password = randomUUID();

  beforeAll(async () => {
    await prisma.$executeRawUnsafe(
      `CREATE ROLE "${role}" LOGIN PASSWORD '${password}'`,
    );
    await prisma.$executeRawUnsafe(
      `ALTER ROLE "${role}" SET timezone TO 'Asia/Kolkata'`,
    );
  });

  afterAll(async () => {
    await prisma.$executeRawUnsafe(`DROP ROLE IF EXISTS "${role}"`);
  });

  async function checkAs(options?: string) {
    const url = new URL(process.env.DATABASE_URL ?? "");
    url.username = role;
    url.password = password;
    const client = new Client({ connectionString: url.toString(), options });
    await client.connect();
    try {
      const tz = await readSessionTimeZone((sql) =>
        client.query(sql).then((r) => r.rows),
      );
      return { tz, problems: sessionTimeZoneProblems(tz) };
    } finally {
      await client.end();
    }
  }

  it("is reported when the start-up option hides it from the session", async () => {
    const { tz, problems } = await checkAs("-c timezone=UTC");
    expect(tz.sessionZone).toBe("UTC");
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`ALTER ROLE "${role}" RESET timezone`);
    expect(problems[0]).not.toContain("db:sidecars");
  });

  it("is reported, with the role reset as the fix, when the session takes it", async () => {
    const { tz, problems } = await checkAs();
    expect(tz.sessionZone).toBe("Asia/Kolkata");
    expect(problems).toHaveLength(2);
    for (const p of problems) expect(p).not.toContain("db:sidecars");
  });

  it("names a start-up option as the session's cause when the role's default here differs", async () => {
    const [{ database }] = await prisma.$queryRaw<{ database: string }[]>`
      SELECT current_database()::text AS "database"`;
    await prisma.$executeRawUnsafe(
      `ALTER ROLE "${role}" IN DATABASE "${database}" SET timezone TO 'Europe/Berlin'`,
    );
    try {
      const { tz, problems } = await checkAs("-c timezone=Asia/Kolkata");
      expect(tz.sessionZone).toBe("Asia/Kolkata");
      expect(tz.sessionZoneSource).toBe("client");
      expect(tz.roleDatabaseZone).toBe("Europe/Berlin");
      expect(problems[0]).toContain("start-up option");
      expect(problems[0]).not.toContain("role setting");
      expect(problems.join("\n")).toContain('"Europe/Berlin"');
    } finally {
      await prisma.$executeRawUnsafe(
        `ALTER ROLE "${role}" IN DATABASE "${database}" RESET timezone`,
      );
    }
  });
});
