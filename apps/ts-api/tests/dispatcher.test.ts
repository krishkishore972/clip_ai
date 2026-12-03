import assert from "node:assert/strict";
import { test } from "node:test";
import { outboxJobId, BullMediaPublisher } from "../src/job/media-publisher.js";
import { runDispatcherLoop } from "../src/job/dispatcher-loop.js";

test("outbox job IDs are stable, scoped and BullMQ-safe", () => {
  assert.equal(outboxJobId("event:123"), outboxJobId("event:123"));
  assert.notEqual(outboxJobId("event:123"), outboxJobId("event:124"));
  assert.match(outboxJobId("123"), /^outbox-[a-f0-9]{64}$/);
});

test("publisher rejects invalid data and sanitizes construction errors", async () => {
  let calls = 0;
  const publisher = new BullMediaPublisher(() => {
    calls++;
    throw new Error("private connection details");
  });
  await assert.rejects(publisher.publish("", { assetId: "a".repeat(32) }), {
    message: "Media queue publish could not be confirmed.",
  });
  assert.equal(calls, 0);
  await assert.rejects(
    publisher.publish("event", { assetId: "a".repeat(32) }),
    {
      message: "Media queue publish could not be confirmed.",
    },
  );
  assert.equal(calls, 1);
  await publisher.close();
});

test("dispatcher loop reports safe results and stops after in-flight work", async () => {
  const controller = new AbortController();
  const codes: string[] = [];
  let calls = 0;
  await runDispatcherLoop(
    {
      async dispatchOne() {
        calls++;
        controller.abort();
        return "dispatched";
      },
    },
    controller.signal,
    (code) => codes.push(code),
  );
  assert.equal(calls, 1);
  assert.deepEqual(codes, ["DISPATCHED"]);
});

test("dispatcher loop reports failures without leaking errors", async () => {
  const controller = new AbortController();
  const codes: string[] = [];
  await runDispatcherLoop(
    {
      async dispatchOne() {
        controller.abort();
        throw new Error("private database error");
      },
    },
    controller.signal,
    (code) => codes.push(code),
  );
  assert.deepEqual(codes, ["DISPATCH_UNAVAILABLE"]);
});
