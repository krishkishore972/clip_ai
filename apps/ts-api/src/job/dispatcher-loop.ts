import { setTimeout as sleep } from "node:timers/promises";
import type { OutboxDispatcher } from "./dispatcher.js";

export async function runDispatcherLoop(
  dispatcher: Pick<OutboxDispatcher, "dispatchOne">,
  signal: AbortSignal,
  report: (
    code: "DISPATCHED" | "DISPATCH_RETRY" | "DISPATCH_UNAVAILABLE",
  ) => void,
): Promise<void> {
  while (!signal.aborted) {
    try {
      const result = await dispatcher.dispatchOne();
      if (result === "dispatched") {
        report("DISPATCHED");
        continue;
      }
      if (result === "retry") report("DISPATCH_RETRY");
    } catch {
      report("DISPATCH_UNAVAILABLE");
    }
    if (!signal.aborted) {
      try {
        await sleep(1000, undefined, { signal });
      } catch (error) {
        if (!signal.aborted) throw error;
      }
    }
  }
}
