import test from "node:test";
import assert from "node:assert/strict";
import { sharedRequest } from "./sharedRequest.ts";

test("identical in-flight reads are shared and independent consumers can cancel", async () => {
  const share = sharedRequest<number>();
  let starts = 0,
    cancels = 0;
  const start = () => Object.assign(Promise.resolve(++starts), { cancel: () => cancels++ });
  const first = share("a", start),
    second = share("a", start),
    other = share("b", start);
  assert.equal(starts, 2);
  first.cancel();
  first.cancel();
  assert.equal(cancels, 0);
  other.cancel();
  assert.equal(cancels, 1);
  assert.equal(await second, 1);
  assert.equal(await share("a", start), 3);
  assert.equal(await share("b", start), 4);
});

test("a failed read never poisons a retry", async () => {
  const share = sharedRequest<number>();
  await assert.rejects(
    share("a", () => Object.assign(Promise.reject(new Error("offline")), { cancel() {} })),
    /offline/,
  );
  assert.equal(await share("a", () => Object.assign(Promise.resolve(1), { cancel() {} })), 1);
});
