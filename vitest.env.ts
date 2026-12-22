// A VM pool gives each test file a fresh context but one `process` and one copy of each
// built-in module. Jest isolates some of that; this puts all of it back between files.
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import crypto from "node:crypto";
import timers from "node:timers";

import { afterAll } from "vitest";

type Snapshot = { target: object; properties: Map<string, unknown> };
const snapshot = (target: object): Snapshot => ({
  target,
  properties: new Map(Object.entries(target)),
});
function restore({ target, properties }: Snapshot) {
  for (const name of Object.keys(target)) {
    if (!properties.has(name)) Reflect.deleteProperty(target, name);
  }
  for (const [name, value] of properties) {
    if (Reflect.get(target, name) !== value) Reflect.set(target, name, value);
  }
}

const worker = process as NodeJS.Process & {
  pristine?: {
    env: NodeJS.ProcessEnv;
    shared: Snapshot[];
    nextTick: typeof process.nextTick;
    cwd: string;
  };
};
worker.pristine ??= {
  env: process.env,
  shared: [
    snapshot(process.env),
    ...[fs, fsp, crypto, globalThis.crypto, timers, http.globalAgent].map(
      snapshot,
    ),
  ],
  nextTick: process.nextTick,
  cwd: process.cwd(),
};
const { env, shared, nextTick, cwd } = worker.pristine;
process.env = env;
shared.forEach(restore);
process.nextTick = nextTick;
// A code a suite set would otherwise read as this file's own.
process.exitCode = undefined;
if (process.cwd() !== cwd) process.chdir(cwd);

// Listeners and new properties are compared per file: the runner adds its own between files.
const events = () =>
  process.eventNames().map((e) => [e, process.rawListeners(e)] as const);
const listeners = new Map(events());
const keys = new Set(Object.keys(process));
afterAll(() => {
  for (const [event, current] of events()) {
    for (const listener of current) {
      if (!listeners.get(event)?.includes(listener)) {
        process.removeListener(event, listener as () => void);
      }
    }
  }
  for (const name of Object.keys(process)) {
    if (!keys.has(name)) Reflect.deleteProperty(process, name);
  }
});
