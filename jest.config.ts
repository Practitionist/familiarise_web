/**
 * For a detailed explanation regarding each configuration property, visit:
 * https://jestjs.io/docs/configuration
 */

import type { Config } from "jest";
import nextJest from "next/jest.js";

// The database tier (`jest.db.config.ts`): its suites plus their guard, seed and
// harness helpers. Only CI's disposable Postgres runs them, so this config skips them.
export const DB_TIER_PATTERNS = [
  String.raw`\.db\.test\.ts$`,
  String.raw`/__tests__/db/(guard|seed|pg-queue-guard)\.ts$`,
  String.raw`/__tests__/db/.*harness[^/]*\.ts$`,
];

const createJestConfig = nextJest({
  // Provide the path to your Next.js app to load next.config.js and .env files in your test environment
  dir: "./",
});

const config: Config = {
  // All imported modules in your tests should be mocked automatically
  // automock: false,

  // Stop running tests after `n` failures
  // bail: 0,

  // The directory where Jest should store its cached dependency information
  // cacheDirectory: "/private/var/folders/1l/n1kj9bdj0ds6117tflwzmk8m0000gq/T/jest_dz",

  // Automatically clear mock calls, instances, contexts and results before every test
  clearMocks: true,

  // Indicates whether the coverage information should be collected while executing the test
  collectCoverage: true,

  // An array of glob patterns indicating a set of files for which coverage information should be collected
  // collectCoverageFrom: undefined,

  // The directory where Jest should output its coverage files
  coverageDirectory: "coverage",

  // An array of regexp pattern strings used to skip coverage collection
  // coveragePathIgnorePatterns: [
  //   "/node_modules/"
  // ],

  // Indicates which provider should be used to instrument code for coverage
  coverageProvider: "v8",

  // A list of reporter names that Jest uses when writing coverage reports
  // coverageReporters: [
  //   "json",
  //   "text",
  //   "lcov",
  //   "clover"
  // ],

  // Minimum threshold enforcement for full-suite coverage runs
  coverageThreshold: {
    global: {
      branches: 60,
    },
  },

  // A path to a custom dependency extractor
  // dependencyExtractor: undefined,

  // Make calling deprecated APIs throw helpful error messages
  // errorOnDeprecated: false,

  // The default configuration for fake timers
  // fakeTimers: {
  //   "enableGlobally": false
  // },

  // Force coverage collection from ignored files using an array of glob patterns
  // forceCoverageMatch: [],

  // A path to a module which exports an async function that is triggered once before all test suites
  // globalSetup: undefined,

  // A path to a module which exports an async function that is triggered once after all test suites
  // globalTeardown: undefined,

  // A set of global variables that need to be available in all test environments
  // globals: {},

  // The maximum amount of workers used to run your tests. Can be specified as % or a number. E.g. maxWorkers: 10% will use 10% of your CPU amount + 1 as the maximum worker number. maxWorkers: 2 will use a maximum of 2 workers.
  // maxWorkers: "50%",

  // An array of directory names to be searched recursively up from the requiring module's location
  // moduleDirectories: [
  //   "node_modules"
  // ],

  // An array of file extensions your modules use
  // moduleFileExtensions: [
  //   "js",
  //   "mjs",
  //   "cjs",
  //   "jsx",
  //   "ts",
  //   "tsx",
  //   "json",
  //   "node"
  // ],

  // A map from regular expressions to module names or to arrays of module names that allow to stub out resources with a single module
  // moduleNameMapper: {},

  // An array of regexp pattern strings, matched against all module paths before considered 'visible' to the module loader
  // Why: pairs with `testPathIgnorePatterns` to keep Jest's haste map from
  // indexing the agent-worktree copies under `.claude/worktrees/`. Without
  // this, jest warns "files share their name; please delete one of them"
  // on every run even though the duplicate tests are skipped.
  modulePathIgnorePatterns: ["/\\.claude/worktrees/"],

  // Activates notifications for test results
  // notify: false,

  // An enum that specifies notification mode. Requires { notify: true }
  // notifyMode: "failure-change",

  // A preset that is used as a base for Jest's configuration
  // preset: undefined,

  // Run tests from one or more projects
  // projects: undefined,

  // Use this configuration option to add custom reporters to Jest
  // reporters: undefined,

  // Automatically reset mock state before every test
  // resetMocks: false,

  // Reset the module registry before running each individual test
  // resetModules: false,

  // A path to a custom resolver
  // resolver: undefined,

  // Automatically restore mock state and implementation before every test
  // restoreMocks: false,

  // The root directory that Jest should scan for tests and modules within
  // rootDir: undefined,

  // A list of paths to directories that Jest should use to search for files in
  // roots: [
  //   "<rootDir>"
  // ],

  // Allows you to use a custom runner instead of Jest's default test runner
  // runner: "jest-runner",

  // The paths to modules that run some code to configure or set up the testing environment before each test
  // setupFiles: [],

  // A list of paths to modules that run some code to configure or set up the testing framework before each test
  // setupFilesAfterEnv: [],
  setupFilesAfterEnv: ["<rootDir>/jest.setup.ts"],

  // The number of seconds after which a test is considered as slow and reported as such in the results.
  // slowTestThreshold: 5,

  // A list of paths to snapshot serializer modules Jest should use for snapshot testing
  // snapshotSerializers: [],

  // The test environment that will be used for testing
  testEnvironment: "jsdom",

  // Options that will be passed to the testEnvironment
  // testEnvironmentOptions: {},

  // Adds a location field to test results
  // testLocationInResults: false,

  // The glob patterns Jest uses to detect test files
  // testMatch: [
  //   "**/__tests__/**/*.[jt]s?(x)",
  //   "**/?(*.)+(spec|test).[tj]s?(x)"
  // ],

  // An array of regexp pattern strings that are matched against all test paths, matched tests are skipped
  // Why: `.claude/worktrees/` holds short-lived agent-spawned working copies
  // (gitignored). Their stale, unfinished test files would otherwise be crawled
  // by Jest's default matcher and run against the canonical `node_modules`,
  // producing duplicate failures unrelated to the live tree.
  //
  // `__tests__/fixtures/` houses shared test fixtures that export helpers
  // but contain no `describe()` blocks themselves — Jest's default pattern
  // would try to run them as tests and emit "your test suite must contain
  // at least one test" failures. Excluding the dir keeps them as plain
  // modules other test files import.
  testPathIgnorePatterns: [
    "/node_modules/",
    "/__mocks__/",
    "/setup\\.ts$",
    "/\\.claude/worktrees/",
    "/__tests__/fixtures/",
    // Playwright journeys (`playwright.config.ts`).
    "<rootDir>/tests/e2e/",
    // Vitest suites and helpers (`vitest.config.mts`).
    String.raw`\.vt(\.test)?\.tsx?$`,
    ...DB_TIER_PATTERNS,
  ],

  // The regexp pattern or array of patterns that Jest uses to detect test files
  // testRegex: [],

  // This option allows the use of a custom results processor
  // testResultsProcessor: undefined,

  // This option allows use of a custom test runner
  // testRunner: "jest-circus/runner",

  // A map from regular expressions to paths to transformers
  // transform: undefined,

  // An array of regexp pattern strings that are matched against all source file paths, matched files will skip transformation
  // transformIgnorePatterns: [
  //   "/node_modules/",
  //   "\\.pnp\\.[^\\/]+$"
  // ],

  // An array of regexp pattern strings that are matched against all modules before the module loader will automatically return a mock for them
  // unmockedModulePathPatterns: undefined,

  // Indicates whether each individual test should be reported during the run
  // verbose: undefined,

  // An array of regexp patterns that are matched against all source file paths before re-running tests in watch mode
  // watchPathIgnorePatterns: [],

  // Whether to use watchman for file crawling
  // watchman: true,
};

// ESM-only packages that __tests__/sso/oidc-round-trip.test.ts loads for real
// (better-auth, @better-auth/sso, the mock IdP and their ESM-only
// dependencies). next/jest leaves node_modules untransformed, and jest's CJS
// runtime cannot `require` them, so they are added to the lookahead next/jest
// already uses for `transpilePackages`.
const ESM_ONLY_PACKAGES = [
  "better-auth",
  "@better-auth",
  "better-call",
  "@better-fetch",
  "jose",
  "oauth2-mock-server",
  "basic-auth",
  "kysely",
  "rou3",
  "@noble",
  // react-markdown and rehype-sanitize, which the product description tests render for real.
  "react-markdown",
  "rehype-sanitize",
  "remark-parse",
  "remark-rehype",
  "unified",
  "bail",
  "trough",
  "devlop",
  "is-plain-obj",
  "vfile[^/]*",
  "unist-util-[^/]+",
  "mdast-util-(?:from-markdown|mdx-expression|mdx-jsx|mdxjs-esm|phrasing|to-hast|to-markdown|to-string)",
  "hast-util-(?:sanitize|to-jsx-runtime|whitespace)",
  "micromark",
  "micromark-core-commonmark",
  "micromark-(?:factory|util)-[^/]+",
  "decode-named-character-reference",
  "character-entities[^/]*",
  "character-reference-invalid",
  "is-(?:alphabetical|alphanumerical|decimal|hexadecimal)",
  "parse-entities",
  "longest-streak",
  "property-information",
  "space-separated-tokens",
  "comma-separated-tokens",
  "html-url-attributes",
  "estree-util-is-identifier-name",
  "trim-lines",
  "ccount",
  "zwitch",
  "stringify-entities",
];

export default async (): Promise<Config> => {
  const resolved = await createJestConfig(config)();
  const NODE_MODULES_LOOKAHEAD = "/node_modules/(?!.pnpm)(?!(";
  const patterns = resolved.transformIgnorePatterns ?? [];
  if (!patterns.some((p) => p.startsWith(NODE_MODULES_LOOKAHEAD))) {
    // Fail loudly if a next/jest upgrade changes the pattern shape, rather
    // than silently skipping the transform and breaking the OIDC test.
    throw new Error(
      "jest.config.ts: next/jest transformIgnorePatterns changed shape",
    );
  }
  return {
    ...resolved,
    moduleNameMapper: {
      "^@/lib/redis-edge$": "<rootDir>/__mocks__/redis-edge.ts",
      "(?:^|/)lib/redis-edge$": "<rootDir>/__mocks__/redis-edge.ts",
      "^\\./redis-edge$": "<rootDir>/__mocks__/redis-edge.ts",
      ...resolved.moduleNameMapper,
      // Worktrees share dependencies; resolve source aliases in the current checkout.
      "^@/(.*)$": "<rootDir>/$1",
    },
    transformIgnorePatterns: patterns.map((p) =>
      p.startsWith(NODE_MODULES_LOOKAHEAD)
        ? p.replace(
            NODE_MODULES_LOOKAHEAD,
            `${NODE_MODULES_LOOKAHEAD}${ESM_ONLY_PACKAGES.join("|")}|`,
          )
        : p,
    ),
  };
};
