import { expect, it } from "vitest";
import { contract } from "../../../../test/cloud-adapters-requests.ts";
import { call, owner } from "./helpers.ts";

it("runs the common adapter request contract in workerd", async () => {
  await owner();
  await contract((path, method, body) => call(path, { method: method ?? "GET", body }), {
    equal: (actual, expected) => expect(actual).toBe(expected),
    deepEqual: (actual, expected) => expect(actual).toEqual(expected),
  });
});
