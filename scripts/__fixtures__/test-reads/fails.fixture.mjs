import { it } from "vitest";

// Fails on purpose: the recorder marks the file's record (scripts/test-read-recorder.test.mjs).
it("fails", () => {
  throw new Error("on purpose");
});
