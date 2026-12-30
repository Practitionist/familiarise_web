import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

import { describe, expect, it, vi } from "vitest";

import {
  installedClients,
  KEEPS_PING,
  LOSES_PING,
  pingHandlingInChunk,
  withPingKept,
} from "@/scripts/ci/next-react-ping";

const REACT = "next/dist/compiled/react";
const nodeRequire = createRequire(import.meta.url);
// The production client works only with the production React, whatever NODE_ENV says.
const load = (id: string): unknown =>
  nodeRequire(id === REACT ? `${REACT}/cjs/react.production.js` : id);
const React = load(REACT) as typeof import("react") & {
  use: (thenable: unknown) => string;
};

type Client = {
  createRoot: (container: Element) => {
    render: (node: unknown) => void;
    unmount: () => void;
  };
};

const client = installedClients().find((file) =>
  file.endsWith("react-dom/cjs/react-dom-client.production.js"),
)!;
const patched = withPingKept(readFileSync(client, "utf8"), client);

function evaluate(source: string): Client {
  const exports = {};
  new Function("require", "exports", source)(load, exports);
  return exports as Client;
}

/** Data that calls its listeners the moment it arrives, as the router's own data does. */
function arrivingData() {
  const listeners: (() => void)[] = [];
  return {
    status: "pending",
    value: "",
    then(onArrived: () => void) {
      if (this.status === "fulfilled") onArrived();
      else listeners.push(onArrived);
    },
    arrive(value: string) {
      this.status = "fulfilled";
      this.value = value;
      for (const listener of listeners.splice(0)) listener();
    },
  };
}

/** Changes the page to one whose data arrives while React is drawing it, and returns what is shown. */
async function shownAfterPageChange({ createRoot }: Client): Promise<string> {
  const data = arrivingData();
  const Waits = () => React.use(data);
  const Delivers = () => {
    if (data.status === "pending") data.arrive("new page");
    return null;
  };
  let open = (_page: string) => {};
  const App = () => {
    const [page, setPage] = React.useState("old");
    open = setPage;
    if (page === "old") return "old page";
    return [
      React.createElement(Waits, { key: "waits" }),
      React.createElement(Delivers, { key: "delivers" }),
    ];
  };
  const container = document.createElement("div");
  const root = createRoot(container);
  root.render(React.createElement(App));
  await vi.waitFor(() => expect(container.textContent).toBe("old page"));
  React.startTransition(() => open("new"));
  await vi.waitFor(() => expect(data.status).toBe("fulfilled"));
  await new Promise((resolve) => setTimeout(resolve, 300));
  const shown = container.textContent ?? "";
  root.unmount();
  return shown;
}

describe("React's wake-up of a suspended page change", () => {
  it("reaches the page when the data arrives while React is drawing", async () => {
    expect(await shownAfterPageChange(evaluate(patched))).toBe("new page");
  });

  it("is lost without the fix, so the fix is still needed", async () => {
    const original = patched.replace(KEEPS_PING, LOSES_PING);
    expect(await shownAfterPageChange(evaluate(original))).toBe("old page");
  });

  it("is kept in every installed production copy", () => {
    const files = installedClients();
    expect(files.length).toBeGreaterThanOrEqual(4);
    for (const file of files)
      expect(withPingKept(readFileSync(file, "utf8"), file)).toContain(
        KEEPS_PING,
      );
  });

  it("stops the build when the line has changed", () => {
    expect(() =>
      withPingKept("function pingSuspendedRoot(root) {}", "a.js"),
    ).toThrow(/a\.js: .*remove the script/);
  });

  it("is recognised in minified chunks", () => {
    const start = "e.warmLanes&=~n,iM===e&&(iF&n)===n&&";
    const slow = "4===iB||3===iB&&(0x3c00000&iF)===iF&&300>el()-iJ";
    expect(
      pingHandlingInChunk(`${start}(${slow}?0==(2&iL)&&sc(e,0):iQ|=n,iX=0)`),
    ).toBe("loses");
    expect(
      pingHandlingInChunk(`${start}((${slow})&&0==(2&iL)?sc(e,0):iQ|=n,iX=0)`),
    ).toBe("keeps");
    expect(pingHandlingInChunk(`${start}other()`)).toBe("unknown");
    expect(pingHandlingInChunk("no React here")).toBeNull();
  });
});
