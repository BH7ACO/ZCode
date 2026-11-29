// artifact 文件清理（附件移除用）：主 artifact + 派生媒体缓存一并删除，幂等。
import { mkdtemp, readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { NodeToolArtifactStore } from "../src/storage/index.js";

async function makeStore() {
  const root = await mkdtemp(join(tmpdir(), "zcode-artifact-delete-"));
  const store = new NodeToolArtifactStore({
    rootDir: join(root, "artifacts"),
    imageCacheRootDir: join(root, "image-cache"),
    videoCacheRootDir: join(root, "video-cache"),
    pdfCacheRootDir: join(root, "pdf-cache"),
  });
  return { root, store };
}

describe("NodeToolArtifactStore.deleteToolResultArtifact", () => {
  it("removes the artifact file and the derived media cache", async () => {
    const { store } = await makeStore();
    const written = await store.writeToolResultArtifact({
      sessionId: "s1" as never,
      toolCallId: "attachment-1",
      toolName: "prompt-attachment:upload",
      content: `data:image/png;base64,${Buffer.from([1, 2, 3]).toString("base64")}`,
      contentType: "text/plain",
      retention: "session",
    });
    const prime = await store.primeMediaAttachmentPath({
      uri: written.uri,
      mediaType: "image/png",
      bytes: Buffer.from([1, 2, 3]),
    });
    expect(prime.status).toBe("ready");

    const sessionDir = join(written.path, "..");
    expect((await readdir(sessionDir)).some((entry) => entry.includes(written.id))).toBe(true);
    if (prime.status !== "ready") throw new Error("unreachable");
    await expect(stat(prime.path)).resolves.toBeTruthy();

    await store.deleteToolResultArtifact({ uri: written.uri, mediaType: "image/png" });

    expect((await readdir(sessionDir)).some((entry) => entry.includes(written.id))).toBe(false);
    await expect(stat(prime.path)).rejects.toThrow();
  });

  it("is idempotent when nothing matches", async () => {
    const { store } = await makeStore();
    await expect(
      store.deleteToolResultArtifact({ uri: "zcode-artifact://missing/id-1" }),
    ).resolves.toBeUndefined();
  });
});
