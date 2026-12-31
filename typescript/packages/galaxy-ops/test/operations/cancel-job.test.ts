import { describe, it, expect } from "vitest";
import { cancelJobOp } from "../../src/operations/cancel-job";

describe("cancel_job", () => {
  it("is a write op and destructive", () => {
    expect(cancelJobOp.readOnly).toBe(false);
    expect(cancelJobOp.destructive).toBe(true);
  });
});
