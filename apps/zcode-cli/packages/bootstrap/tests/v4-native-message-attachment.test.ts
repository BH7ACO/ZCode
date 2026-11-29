// L2：removeMessageAttachment 命令（历史消息附件移除）。
// 语义要点：
// - 行定位必须解析到 userInput 行 + 持久 user messageId，否则 reject（V4RowTranslationError）；
// - 会话忙（activeAbortController / runtime active turn）直接拒绝，不 preempt；
// - ACK 无 result（与 setAssistantFeedback 同形）；持久化细节由
//   message-attachment-persistence + adapters artifact-delete 测试覆盖。
import { describe, expect, it, vi } from "vitest";
import type { CommandEnvelope } from "@zcode/shared/zcode-protocol-v4";
import { V4CommandExecutor } from "../src/zcode-protocol-v4/commands/executor.js";
import { V4RowTranslationError } from "../src/zcode-protocol-v4/commands/handlers/fork-edit-retry.js";
import { V4SessionBusyForHistoryEditError } from "../src/zcode-protocol-v4/commands/handlers/message-attachment.js";
import type {
  V4CommandCoreHost,
  V4SessionRecordView,
} from "../src/zcode-protocol-v4/commands/types.js";

function makeApp(overrides: Record<string, unknown> = {}) {
  const runtimeOverrides =
    typeof overrides.runtime === "object" && overrides.runtime !== null ? overrides.runtime : {};
  return {
    sessionId: "s1",
    ...overrides,
    runtime: {
      getActiveTurnInfo: vi.fn(() => undefined),
      getActiveForegroundExecutionId: vi.fn(() => undefined),
      ...runtimeOverrides,
    },
  };
}

function makeRecord(
  overrides: Partial<V4SessionRecordView> & { app?: ReturnType<typeof makeApp> } = {},
): V4SessionRecordView {
  return {
    app: (overrides.app ?? makeApp()) as unknown as V4SessionRecordView["app"],
    traceContext: { traceId: "trace-1", sessionId: "s1" } as never,
    workspace: { workspacePath: "/w" },
    persistence: "immediate",
    ...overrides,
  } as V4SessionRecordView;
}

function makeHost(
  record: V4SessionRecordView,
  overrides: Partial<V4CommandCoreHost> = {},
): V4CommandCoreHost {
  return {
    getRecord: (id) => (id === "s1" ? record : undefined),
    removeMessageAttachment: vi.fn().mockResolvedValue(undefined),
    resolveRowActionTarget: (_sessionId, target, action) => ({
      ok: true,
      action,
      row: {
        kind: "userInput",
        rowId: target.rowId,
        entityId: target.entityId,
        attachments: [],
      } as never,
      messageId: `user-msg-${target.rowId}`,
    }),
    ...overrides,
  };
}

function envelope(type: string, payload: unknown): CommandEnvelope {
  return {
    type,
    payload,
    sessionId: "s1",
    commandId: "cmd-1",
    baseRevision: 0,
    baseLogEpoch: "epoch-1",
    clientId: "client-new",
  } as unknown as CommandEnvelope;
}

const payload = {
  target: { rowId: 3, entityId: "entity-3" },
  attachmentIndex: 0,
  attachment: {
    ref: "zcode-artifact://s1/att-1",
    fileName: "report.pdf",
    mime: "application/pdf",
    bytes: 12,
  },
};

describe("removeMessageAttachment", () => {
  it("resolves the row and forwards the removal to the host", async () => {
    const record = makeRecord();
    const host = makeHost(record);
    const ack = await new V4CommandExecutor(host).execute(
      envelope("removeMessageAttachment", payload),
    );
    expect(ack).toBeUndefined();
    expect(host.removeMessageAttachment).toHaveBeenCalledTimes(1);
    expect(host.removeMessageAttachment).toHaveBeenCalledWith("s1", {
      entityId: "entity-3",
      messageId: "user-msg-3",
      attachmentIndex: 0,
      attachment: { ref: payload.attachment.ref, fileName: "report.pdf", mime: "application/pdf" },
    });
  });

  it("rejects when the target row is not a userInput row", async () => {
    const record = makeRecord();
    const host = makeHost(record, {
      resolveRowActionTarget: (_sessionId, target, action) => ({
        ok: true,
        action,
        row: { kind: "assistantText", rowId: target.rowId, entityId: target.entityId } as never,
        messageId: "assistant-msg-1",
      }),
    });
    await expect(
      new V4CommandExecutor(host).execute(envelope("removeMessageAttachment", payload)),
    ).rejects.toBeInstanceOf(V4RowTranslationError);
    expect(host.removeMessageAttachment).not.toHaveBeenCalled();
  });

  it("rejects without preempting while a turn is running", async () => {
    const record = makeRecord({
      app: makeApp({
        runtime: { getActiveTurnInfo: vi.fn(() => ({ turnId: "turn-1" })) },
      }),
    });
    const host = makeHost(record);
    await expect(
      new V4CommandExecutor(host).execute(envelope("removeMessageAttachment", payload)),
    ).rejects.toBeInstanceOf(V4SessionBusyForHistoryEditError);
    expect(host.removeMessageAttachment).not.toHaveBeenCalled();
  });

  it("rejects when the host capability is missing", async () => {
    const record = makeRecord();
    const host = makeHost(record);
    delete host.removeMessageAttachment;
    await expect(
      new V4CommandExecutor(host).execute(envelope("removeMessageAttachment", payload)),
    ).rejects.toThrow("fault.command.removeMessageAttachmentUnsupported");
  });
});

// ── persistRemoveMessageAttachment（真逻辑：part 定位 / 引用计数 / 补偿） ──

import { persistRemoveMessageAttachment } from "../src/zcode-protocol-v4/message-attachment-persistence.js";
import type { FilePart, SessionEvent, SessionEventStorePort, SessionStorePort } from "@zcode/contracts";

function makeFilePart(overrides: Partial<FilePart>): FilePart {
  return {
    id: `part-${Math.random().toString(36).slice(2, 8)}`,
    sessionID: "s1" as never,
    messageID: "user-msg-3" as never,
    type: "file",
    mime: "application/pdf",
    filename: "report.pdf",
    url: "zcode-artifact://s1/att-1",
    metadata: { storageKind: "artifact", artifactUri: "zcode-artifact://s1/att-1" },
    ...overrides,
  } as FilePart;
}

function makeFakeStores(input: { messages: Array<ReturnType<typeof makeFakeMessage>> }) {
  const removedPartIds: string[] = [];
  const savedParts: FilePart[] = [];
  const appendedEvents: SessionEvent[] = [];
  const sessionStore = {
    messageWithParts: async ({ messageID }: { messageID: string }) =>
      input.messages.find((message) => message.info.id === messageID) ?? null,
    messages: async () => input.messages,
    removePart: async ({ partID }: { partID: string }) => {
      removedPartIds.push(partID);
    },
    savePart: async (part: FilePart) => {
      savedParts.push(part);
    },
  } as unknown as SessionStorePort;
  let appendShouldFail = false;
  const eventStore = {
    getLatestSequenceNumber: async () => 41,
    append: async (event: SessionEvent) => {
      if (appendShouldFail) throw new Error("append boom");
      appendedEvents.push(event);
      return event;
    },
  } as unknown as SessionEventStorePort;
  return {
    sessionStore,
    eventStore,
    removedPartIds,
    savedParts,
    appendedEvents,
    failNextAppend: () => {
      appendShouldFail = true;
    },
  };
}

function makeFakeMessage(input: { id: string; role: string; parts: unknown[] }) {
  return {
    info: { id: input.id, role: input.role },
    parts: input.parts,
  };
}

describe("persistRemoveMessageAttachment", () => {
  const attachment = { ref: "zcode-artifact://s1/att-1", fileName: "report.pdf", mime: "application/pdf" };

  it("removes the matched part, cleans the artifact, and emits the event", async () => {
    const target = makeFilePart({});
    const messages = [
      makeFakeMessage({ id: "user-msg-3", role: "user", parts: [target] }),
    ];
    const stores = makeFakeStores({ messages });
    const deleteArtifact = vi.fn().mockResolvedValue(undefined);
    await persistRemoveMessageAttachment({
      sessionStore: stores.sessionStore,
      eventStore: stores.eventStore,
      sessionId: "s1",
      messageId: "user-msg-3",
      entityId: "entity-3",
      attachmentIndex: 0,
      attachment,
      traceId: "trace-1",
      deleteArtifact,
      onPersistedEvent: () => {},
    });
    expect(stores.removedPartIds).toEqual([target.id]);
    expect(deleteArtifact).toHaveBeenCalledWith("zcode-artifact://s1/att-1", "application/pdf");
    const [event] = stores.appendedEvents;
    expect(event.type).toBe("user_message_attachment_removed");
    expect(event.payload).toMatchObject({
      entityId: "entity-3",
      messageId: "user-msg-3",
      attachmentIndex: 0,
      fileName: "report.pdf",
    });
  });

  it("skips artifact cleanup while another message still references the same artifact", async () => {
    const target = makeFilePart({});
    const other = makeFilePart({ id: "part-other", messageID: "user-msg-9" as never });
    const messages = [
      makeFakeMessage({ id: "user-msg-3", role: "user", parts: [target] }),
      makeFakeMessage({ id: "user-msg-9", role: "user", parts: [other] }),
    ];
    const stores = makeFakeStores({ messages });
    const deleteArtifact = vi.fn().mockResolvedValue(undefined);
    await persistRemoveMessageAttachment({
      sessionStore: stores.sessionStore,
      eventStore: stores.eventStore,
      sessionId: "s1",
      messageId: "user-msg-3",
      entityId: "entity-3",
      attachmentIndex: 0,
      attachment,
      traceId: "trace-1",
      deleteArtifact,
      onPersistedEvent: () => {},
    });
    expect(stores.removedPartIds).toEqual([target.id]);
    expect(deleteArtifact).not.toHaveBeenCalled();
  });

  it("rejects a stale target instead of deleting blindly", async () => {
    const unrelated = makeFilePart({
      url: "zcode-artifact://s1/other",
      metadata: { storageKind: "artifact", artifactUri: "zcode-artifact://s1/other" },
      filename: "other.bin",
      mime: "application/octet-stream",
    });
    const stores = makeFakeStores({
      messages: [makeFakeMessage({ id: "user-msg-3", role: "user", parts: [unrelated] })],
    });
    await expect(
      persistRemoveMessageAttachment({
        sessionStore: stores.sessionStore,
        eventStore: stores.eventStore,
        sessionId: "s1",
        messageId: "user-msg-3",
        entityId: "entity-3",
        attachmentIndex: 0,
        attachment,
        traceId: "trace-1",
        onPersistedEvent: () => {},
      }),
    ).rejects.toThrow("proto.staleTarget");
    expect(stores.removedPartIds).toEqual([]);
  });

  it("rolls the part back when the event append fails", async () => {
    const target = makeFilePart({});
    const stores = makeFakeStores({
      messages: [makeFakeMessage({ id: "user-msg-3", role: "user", parts: [target] })],
    });
    stores.failNextAppend();
    await expect(
      persistRemoveMessageAttachment({
        sessionStore: stores.sessionStore,
        eventStore: stores.eventStore,
        sessionId: "s1",
        messageId: "user-msg-3",
        entityId: "entity-3",
        attachmentIndex: 0,
        attachment,
        traceId: "trace-1",
        onPersistedEvent: () => {},
      }),
    ).rejects.toThrow("append boom");
    expect(stores.savedParts).toEqual([target]);
    expect(stores.appendedEvents).toHaveLength(0);
  });
});
