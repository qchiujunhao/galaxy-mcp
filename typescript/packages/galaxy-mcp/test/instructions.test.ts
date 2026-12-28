import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createGalaxyContext } from "@galaxyproject/galaxy-ops";
import { buildServer, type ServerOptions } from "../src/server";
import { TOOL_TAGS } from "../src/visibility";
import { loadManifest } from "./parity/surfaces";

/** What a client is told at connection, and the tools it is then offered. */
async function connected(options: ServerOptions = {}) {
  const ctx = createGalaxyContext({ baseUrl: "http://galaxy.invalid", apiKey: "k" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await buildServer(ctx, options).connect(serverSide);
  const client = new Client({ name: "instructions-test", version: "0" });
  await client.connect(clientSide);
  const instructions = client.getInstructions() ?? "";
  const offered = new Set((await client.listTools()).tools.map((tool) => tool.name));
  const named = Object.keys(TOOL_TAGS).filter((name) => instructions.includes(`\`${name}\``));
  return { instructions, offered, named };
}

describe("the server's instructions", () => {
  it("are the Python server's, word for word", async () => {
    expect((await connected()).instructions).toBe(loadManifest().instructions);
  });

  it("name only tools this server has", async () => {
    const { offered, named } = await connected();
    expect(named.length).toBeGreaterThan(10);
    expect(named.filter((name) => !offered.has(name))).toEqual([]);
  });

  it.each<ServerOptions>([
    { excludeTags: ["pages"] },
    { excludeTags: ["write"] },
    { includeTags: ["core"] },
    { excludeTools: ["run_tool"] },
  ])("name no tool hidden by %j, and keep the lines about the rest", async (filter) => {
    const all = (await connected()).instructions.split("\n");
    const { instructions, offered, named } = await connected(filter);
    expect(named.filter((name) => !offered.has(name))).toEqual([]);
    const lines = instructions.split("\n");
    const dropped = all.filter((line) => !lines.includes(line));
    expect(dropped.length).toBeGreaterThan(0);
    for (const line of dropped) {
      expect(Object.keys(TOOL_TAGS).some((name) => !offered.has(name) && line.includes(`\`${name}\``)), line).toBe(true);
    }
  });

  it("are followed by the embedder's own", async () => {
    const own = (await connected()).instructions;
    const { instructions } = await connected({ extraInstructions: "- Ask before moving data." });
    expect(instructions).toBe(`${own}\n- Ask before moving data.`);
  });

  /**
   * OpenAI asks for the most important guidance in the first 512 characters, and some Claude
   * Code versions cut the text at 2,048.
   */
  it("put how to run and read in the first 512 characters, and fit in 2,048", async () => {
    const { instructions } = await connected();
    const opening = instructions.slice(0, 512);
    expect(opening).toContain("Submit a run once");
    expect(opening).toContain("Read results from text or tabular outputs");
    expect(opening).toContain("summarise them with a Galaxy tool first.");
    expect(instructions.length).toBeLessThanOrEqual(2048);
  });
});
