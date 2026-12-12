/** Where a Galaxy's uploads go, replayed from contract/upload-route.json. */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { GalaxyContext } from "../src/context";
import { uploadRoute } from "../src/operations/upload-common";

const { cases } = JSON.parse(
  readFileSync(fileURLToPath(new URL("../../../../contract/upload-route.json", import.meta.url)), "utf8"),
) as { cases: { galaxy_url: string; origin: string; prefix: string }[] };

describe("uploadRoute", () => {
  it.each(cases)("$galaxy_url", ({ galaxy_url, origin, prefix }) => {
    expect(uploadRoute({ baseUrl: galaxy_url } as GalaxyContext)).toMatchObject({ origin, prefix });
  });
});

describe("uploadRoute, beyond the contract", () => {
  // The Python server refuses such a URL when it connects; this server takes it, so drops both.
  it("drops a query or fragment from the configured URL before adding the route", () => {
    expect(uploadRoute({ baseUrl: "https://galaxy.example/sub/?key=s3cret#frag" } as GalaxyContext)).toMatchObject({
      origin: "https://galaxy.example",
      prefix: "/sub/api/upload/resumable_upload/",
    });
  });
});
