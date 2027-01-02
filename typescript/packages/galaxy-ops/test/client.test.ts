import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it, expect, vi } from "vitest";
import { createGalaxyClient } from "../src/client";

describe("createGalaxyClient", () => {
  it("sends x-api-key and resolves baseUrl", async () => {
    const fetchSpy = vi.fn(async () =>
      new Response(JSON.stringify({ id: "1", username: "u", email: "e@x" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const client = createGalaxyClient("https://galaxy.example", "KEY123", fetchSpy);
    const { data, error } = await client.GET("/api/users/{user_id}", {
      params: { path: { user_id: "current" } },
    });
    expect(error).toBeUndefined();
    expect((data as any).username).toBe("u");

    // openapi-fetch 0.17 calls fetch(request, requestInitExt) where request is a
    // Request object with headers already baked in -- not (url, init) as in older
    // versions. Read from the Request object directly.
    const [reqOrUrl, init] = fetchSpy.mock.calls[0]!;
    if (reqOrUrl instanceof Request) {
      // openapi-fetch 0.17 path: Request object carries url + headers
      expect(reqOrUrl.url).toBe("https://galaxy.example/api/users/current");
      expect(reqOrUrl.headers.get("x-api-key")).toBe("KEY123");
    } else {
      // fallback: old (url, init) style -- still verify the same invariants
      expect(String(reqOrUrl)).toBe("https://galaxy.example/api/users/current");
      expect((init!.headers as Headers).get("x-api-key")).toBe("KEY123");
    }
  });

  it("says why Galaxy could not be reached", async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    await new Promise((resolve) => server.close(resolve));
    const asked = createGalaxyClient(`http://127.0.0.1:${port}`, "KEY123").GET("/api/version");
    await expect(asked).rejects.toThrow(`fetch failed: connect ECONNREFUSED 127.0.0.1:${port}`);
  });

  it("keeps OpenSSL's newline out of the sentence", async () => {
    const fetchImpl = async () => {
      throw new TypeError("fetch failed", { cause: new Error("wrong version number:tls.c:78:\n") });
    };
    const asked = createGalaxyClient("https://galaxy.example", "KEY123", fetchImpl).GET("/api/version");
    await expect(asked).rejects.toThrow(/^fetch failed: wrong version number:tls\.c:78:$/);
  });

  it("says why a host with several addresses could not be reached", async () => {
    // What Node throws for it: an AggregateError with a code and an empty message.
    const cause = Object.assign(new AggregateError([]), { code: "ECONNREFUSED" });
    const fetchImpl = async () => {
      throw new TypeError("fetch failed", { cause });
    };
    const asked = createGalaxyClient("https://galaxy.example", "KEY123", fetchImpl).GET("/api/version");
    await expect(asked).rejects.toThrow("fetch failed: ECONNREFUSED");
  });
});
