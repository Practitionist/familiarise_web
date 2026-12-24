/**
 * @vitest-environment node
 */

/**
 * An unknown path under a back-office tree reaches the tree's own not-found
 * inside the operator shell: a catch-all page throws notFound(), and it can
 * shadow no real page because every other child of [tree] is a static folder.
 */
import { expect, it, vi } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";

import BackofficeNotFound from "@/app/dashboard/(backoffice)/[tree]/not-found";
import BackofficeUnknownPath from "@/app/dashboard/(backoffice)/[tree]/[...rest]/page";

const mockPathname: { value: string | null } = vi.hoisted(() => ({
  value: null,
}));
vi.mock("next/headers", () => ({
  headers: async () =>
    new Headers(mockPathname.value ? { "x-pathname": mockPathname.value } : {}),
}));

const TREE = join(process.cwd(), "app/dashboard/(backoffice)/[tree]");

/** The server-rendered boundary for a missing path, as the middleware stamps it. */
async function notFoundAt(pathname: string | null) {
  mockPathname.value = pathname;
  return renderToStaticMarkup(await BackofficeNotFound());
}

it("renders a not-found without a nested <main>", async () => {
  const html = await notFoundAt("/dashboard/admin/nope");
  expect(html).toContain("Page not found");
  expect(html).not.toContain("<main");
});

it("links an admin back to Home, in the admin tree", async () => {
  const html = await notFoundAt("/dashboard/admin/stuck-work?x=1");
  expect(html).toContain('href="/dashboard/admin/home"');
  expect(html).toContain("Back to Home");
});

it("links the staff tree back to the Support inbox", async () => {
  const html = await notFoundAt("/dashboard/staff/leads");
  expect(html).toContain('href="/dashboard/staff/support"');
  expect(html).toContain("Back to the Support inbox");
});

it("never links to a customer dashboard; with no path to read, the role router decides", async () => {
  const html = await notFoundAt(null);
  expect(html).toContain('href="/dashboard"');
  expect(html).toContain("Back to the back office");
});

it("has no client hook, so the server and the browser print the same page", () => {
  const source = readFileSync(join(TREE, "not-found.tsx"), "utf8");
  expect(source).not.toContain("use client");
});

it("the catch-all page throws notFound()", () => {
  expect(() => BackofficeUnknownPath()).toThrow(
    expect.objectContaining({ digest: expect.stringContaining("404") }),
  );
});

it("the catch-all is the only dynamic child of [tree]", () => {
  const folders = readdirSync(TREE).filter((name) =>
    statSync(join(TREE, name)).isDirectory(),
  );
  expect(folders.filter((name) => name.startsWith("["))).toEqual(["[...rest]"]);
  expect(folders.length).toBeGreaterThan(20);
});
