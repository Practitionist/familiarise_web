/**
 * The part of Upstash's REST API the app calls, answered by a Redis on this machine: one command
 * as a JSON body or as path segments, a pipeline and a transaction.
 */
import { createServer } from "node:http";
import { connect } from "node:net";
import { text } from "node:stream/consumers";

import { z } from "zod";

import {
  assertLocalTargets,
  REDIS_REST_PORT,
  REDIS_REST_TOKEN,
  redisUrl,
} from "./local-env";

type Reply = string | number | null | Error | Reply[];

const commandSchema = z
  .array(z.union([z.string(), z.number(), z.boolean()]))
  .min(1);
type Command = z.infer<typeof commandSchema>;

const encodeCommand = (command: Command): string =>
  `*${command.length}\r\n` +
  command
    .map((part) => `$${Buffer.byteLength(String(part))}\r\n${part}\r\n`)
    .join("");

/** The reply at `at` and where the next one starts, or null while bytes are missing. */
function readReply(buffer: Buffer, at: number): [Reply, number] | null {
  const end = buffer.indexOf("\r\n", at);
  if (end < 0) return null;
  const kind = String.fromCodePoint(buffer[at]);
  const head = buffer.toString("utf8", at + 1, end);
  const next = end + 2;
  if (kind === "+") return [head, next];
  if (kind === "-") return [new Error(head), next];
  if (kind === ":") return [Number(head), next];
  const size = Number(head);
  if (size < 0) return [null, next];
  if (kind === "$") {
    if (buffer.length < next + size + 2) return null;
    return [buffer.toString("utf8", next, next + size), next + size + 2];
  }
  const items: Reply[] = [];
  let cursor = next;
  for (let index = 0; index < size; index += 1) {
    const item = readReply(buffer, cursor);
    if (!item) return null;
    items.push(item[0]);
    cursor = item[1];
  }
  return [items, cursor];
}

// The rate limiter's scripts open with Upstash's own `allow-key-locking` flag, which Redis
// refuses, so a script's shebang line is dropped.
const forRedis = (command: Command): Command =>
  String(command[0]).toUpperCase() === "EVAL"
    ? command.map((part, i) =>
        i === 1 ? String(part).replace(/^#![^\n]*\n/, "") : part,
      )
    : command;

/** Sends the commands on one connection, in order, and returns each one's reply. */
export function runRedis(commands: Command[]): Promise<Reply[]> {
  const { hostname, port } = new URL(redisUrl());
  return new Promise((resolve, reject) => {
    const socket = connect(Number(port), hostname);
    const replies: Reply[] = [];
    let buffer = Buffer.alloc(0);
    socket.on("error", reject);
    socket.on("connect", () =>
      socket.write(commands.map(forRedis).map(encodeCommand).join("")),
    );
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
      let reply = readReply(buffer, 0);
      while (reply) {
        replies.push(reply[0]);
        buffer = buffer.subarray(reply[1]);
        reply = readReply(buffer, 0);
      }
      if (replies.length === commands.length) {
        socket.end();
        resolve(replies);
      }
    });
  });
}

/** Upstash's client asks for base64 strings and reads `OK` as it is. */
function wire(reply: Reply, base64: boolean): unknown {
  if (Array.isArray(reply)) return reply.map((item) => wire(item, base64));
  if (typeof reply !== "string" || !base64 || reply === "OK") return reply;
  return Buffer.from(reply, "utf8").toString("base64");
}

const answer = (reply: Reply, base64: boolean) =>
  reply instanceof Error
    ? { error: reply.message }
    : { result: wire(reply, base64) };

export async function handle(path: string, body: string, base64: boolean) {
  if (path === "/pipeline" || path === "/multi-exec") {
    const commands = z.array(commandSchema).parse(JSON.parse(body));
    if (path === "/pipeline") {
      const replies = await runRedis(commands);
      return { status: 200, json: replies.map((r) => answer(r, base64)) };
    }
    const replies = await runRedis([["MULTI"], ...commands, ["EXEC"]]);
    const results = replies.at(-1);
    return Array.isArray(results)
      ? { status: 200, json: results.map((r) => answer(r, base64)) }
      : { status: 400, json: { error: "transaction aborted" } };
  }
  const command = commandSchema.parse(
    body ? JSON.parse(body) : path.slice(1).split("/").map(decodeURIComponent),
  );
  const [reply] = await runRedis([command]);
  return {
    status: reply instanceof Error ? 400 : 200,
    json: answer(reply, base64),
  };
}

if (require.main === module) {
  assertLocalTargets();
  createServer((request, response) => {
    const send = (status: number, json: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(json));
    };
    if (request.headers.authorization !== `Bearer ${REDIS_REST_TOKEN}`) {
      send(401, { error: "Unauthorized" });
      return;
    }
    const base64 = request.headers["upstash-encoding"] === "base64";
    const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    void text(request)
      .then((body) => handle(path, body, base64))
      .then(({ status, json }) => send(status, json))
      .catch((error: unknown) => send(500, { error: String(error) }));
  }).listen(REDIS_REST_PORT, "127.0.0.1");
}
