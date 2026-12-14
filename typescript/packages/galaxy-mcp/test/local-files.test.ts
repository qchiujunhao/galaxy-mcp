import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createGalaxyContext } from "@galaxyproject/galaxy-ops";
import { buildServer } from "../src/server";

// Nothing here reaches Galaxy: a call that gets that far fails at this fetch.
const ctx = createGalaxyContext({
  baseUrl: "http://galaxy.invalid",
  apiKey: "k",
  fetchImpl: async () => {
    throw new Error("no Galaxy in this test");
  },
});

async function connect(allowLocalFiles: boolean): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await buildServer(ctx, { allowLocalFiles }).connect(serverSide);
  const client = new Client({ name: "local-files-test", version: "0" });
  await client.connect(clientSide);
  return client;
}

const text = (result: Awaited<ReturnType<Client["callTool"]>>) => JSON.stringify(result.content);

const UPLOADS = new Set(["upload_file", "start_file_upload", "finish_file_upload"]);
const uploads = async (client: Client) =>
  (await client.listTools()).tools.map((tool) => tool.name).filter((name) => UPLOADS.has(name)).sort();

describe("one way to upload a file of the user's", () => {
  it("is the upload the client sends itself when local files are off", async () => {
    expect(await uploads(await connect(false))).toEqual(["finish_file_upload", "start_file_upload"]);
  });

  it("is upload_file when local files are on, as over stdio", async () => {
    expect(await uploads(await connect(true))).toEqual(["upload_file"]);
  });
});

describe("download_dataset's file_path, a path on the server", () => {
  it("is refused with the Python server's sentence when local files are off", async () => {
    const client = await connect(false);
    const download = await client.callTool({ name: "download_dataset", arguments: { dataset_id: "d1", file_path: "/tmp/out" } });
    expect(download.isError).toBe(true);
    expect(text(download)).toContain("download_dataset(file_path=...) is disabled over HTTP");
  });

  it("lets an empty file_path through, as Python does, since it writes nothing", async () => {
    const client = await connect(false);
    const result = await client.callTool({ name: "download_dataset", arguments: { dataset_id: "d1", file_path: "" } });
    expect(text(result)).not.toContain("disabled over HTTP");
  });

  it("is not refused when local files are on, as over stdio", async () => {
    const client = await connect(true);
    const result = await client.callTool({ name: "download_dataset", arguments: { dataset_id: "d1", file_path: "/tmp/out" } });
    expect(text(result)).not.toContain("disabled over HTTP");
  });
});
