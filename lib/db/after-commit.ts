/**
 * Work that may leave the process only once a transaction has committed, such as the telemetry of a row written in it.
 * Each transaction client has its own queue: a commit runs it once, and a rollback or a retried attempt drops it.
 */

const queues = new WeakMap<object, Array<() => void>>();

/** Runs `effect` after the transaction behind `db` commits, or at once when `db` is no open transaction. */
export function afterCommit(db: object | undefined, effect: () => void): void {
  const queue = db && queues.get(db);
  if (queue) queue.push(effect);
  else effect();
}

/** The committed work never fails or delays its caller: effects start in order, and one that throws is only logged. */
function runAll(effects: ReadonlyArray<() => void>): void {
  for (const effect of effects) {
    try {
      effect();
    } catch (err) {
      console.error("[after-commit] effect threw:", err);
    }
  }
}

/** Gives every interactive transaction of `client` its queue; the array form takes no callback and is left as it is. */
export function runAfterCommitQueues<
  C extends { $transaction: (...args: never[]) => unknown },
>(client: C): C {
  const start = client.$transaction;
  const withQueue = async (
    work: (tx: object) => Promise<unknown>,
    options: unknown[],
  ): Promise<unknown> => {
    const opened: object[] = [];
    const effects: Array<() => void> = [];
    const result: unknown = await Reflect.apply(start, client, [
      (tx: object) => {
        opened.push(tx);
        queues.set(tx, effects);
        return work(tx);
      },
      ...options,
    ]);
    // A write that settles only now has committed too, so its effect no longer waits.
    for (const tx of opened) queues.delete(tx);
    runAll(effects);
    return result;
  };
  Object.defineProperty(client, "$transaction", {
    configurable: true,
    writable: true,
    value: (work: unknown, ...options: unknown[]) =>
      typeof work === "function"
        ? withQueue((tx) => Reflect.apply(work, undefined, [tx]), options)
        : Reflect.apply(start, client, [work, ...options]),
  });
  return client;
}
