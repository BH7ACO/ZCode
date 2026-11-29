import {
  SessionEventType,
  createEventId,
  type FilePart,
  type MessageId,
  type SessionEvent,
  type SessionEventStorePort,
  type SessionId,
  type SessionStorePort,
  type TraceId,
} from "@zcode/contracts";

export interface PersistRemoveMessageAttachmentInput {
  sessionStore: SessionStorePort;
  eventStore: SessionEventStorePort;
  sessionId: string;
  messageId: string;
  entityId: string;
  /** row.attachments 原始下标（事件冗余字段，投影据此摘除同一 chip）。 */
  attachmentIndex: number;
  /** UI 传入的完整 AttachmentRef；artifactUri/url 精确匹配优先，下标+文件名兜底。 */
  attachment: { ref: string; fileName: string; mime: string };
  traceId: string;
  /** artifact/派生缓存文件清理（best-effort）；缺席即只做语义移除。 */
  deleteArtifact?: (uri: string, mediaType?: string) => Promise<void>;
  now?: () => number;
  onPersistedEvent(event: SessionEvent): void;
  onLiveProjectionError?(error: unknown): void;
  onCleanupWarning?(message: string, data?: Record<string, unknown>): void;
}

function partMatchesRef(part: FilePart, ref: string): boolean {
  return part.metadata?.artifactUri === ref || part.url === ref;
}

function partMatchesDisplayMeta(part: FilePart, fileName: string, mime: string): boolean {
  return (
    (part.filename ?? "") === fileName &&
    part.mime.split(";", 1)[0]?.trim().toLowerCase() ===
      mime.split(";", 1)[0]?.trim().toLowerCase()
  );
}

/**
 * 附件移除的持久化：transcript 是权威（FilePart 删除），event 只负责把同一写入推进
 * live/cold projection。文件清理 best-effort——同一 artifact 仍被其他消息引用时跳过，
 * 清理失败不回滚语义移除。removePart 成功而 event append 失败时补偿重存原 part，
 * 避免 renderer 按失败 ACK 回滚后与持久事实相反。
 */
export async function persistRemoveMessageAttachment(
  input: PersistRemoveMessageAttachmentInput,
): Promise<void> {
  const sessionId = input.sessionId as SessionId;
  const messageId = input.messageId as MessageId;
  const message = await input.sessionStore.messageWithParts({
    sessionID: sessionId,
    messageID: messageId,
  });
  if (!message || message.info.role !== "user") {
    throw new Error("proto.staleTarget");
  }
  const fileParts = message.parts.filter((part): part is FilePart => part.type === "file");
  const target =
    fileParts.find((part) => partMatchesRef(part, input.attachment.ref)) ??
    fileParts[input.attachmentIndex];
  if (
    !target ||
    (target !== fileParts.find((part) => partMatchesRef(part, input.attachment.ref)) &&
      !partMatchesDisplayMeta(target, input.attachment.fileName, input.attachment.mime))
  ) {
    // 精确匹配失败且下标兜底也对不上展示元信息：UI 与 transcript 已漂移，拒绝盲删。
    throw new Error("proto.staleTarget");
  }

  // 同一 artifact 是否仍被其他 part 引用：引用计数 >1 时只做语义移除，不删文件。
  let artifactUri: string | undefined =
    target.metadata?.artifactUri ??
    (target.url.startsWith("zcode-artifact://") ? target.url : undefined);
  if (artifactUri) {
    const allMessages = await input.sessionStore.messages({ sessionID: sessionId });
    const references = allMessages.flatMap((candidate) =>
      candidate.parts.filter(
        (part): part is FilePart =>
          part.type === "file" && partMatchesRef(part, artifactUri!) && part.id !== target.id,
      ),
    );
    if (references.length > 0) artifactUri = undefined;
  }

  await input.sessionStore.removePart({
    sessionID: sessionId,
    messageID: messageId,
    partID: target.id,
  });

  if (artifactUri && input.deleteArtifact) {
    try {
      await input.deleteArtifact(artifactUri, target.mime);
    } catch (error) {
      // 语义移除已持久化；文件清理失败只留诊断，不阻断事件与 ACK。
      input.onCleanupWarning?.("message attachment artifact cleanup failed", {
        artifactUri,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const event: SessionEvent = {
    id: createEventId(),
    sessionId,
    type: SessionEventType.UserMessageAttachmentRemoved,
    timestamp: new Date((input.now ?? Date.now)()),
    traceId: input.traceId as TraceId,
    sequenceNumber: (await input.eventStore.getLatestSequenceNumber(sessionId)) + 1,
    payload: {
      entityId: input.entityId,
      messageId,
      attachmentIndex: input.attachmentIndex,
      fileName: input.attachment.fileName,
    },
  };
  let persisted: SessionEvent;
  try {
    persisted = await input.eventStore.append(event);
  } catch (error) {
    try {
      await input.sessionStore.savePart(target);
    } catch (rollbackError) {
      throw new AggregateError(
        [error, rollbackError],
        "message attachment removal event append failed and transcript rollback failed",
      );
    }
    throw error;
  }

  try {
    input.onPersistedEvent(persisted);
  } catch (error) {
    // event 已 durable 后不能再给 renderer 失败 ACK；live projection 失败留给
    // resync/hydration 收敛（与 assistant feedback 同一约定）。
    input.onLiveProjectionError?.(error);
  }
}
