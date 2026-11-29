import type {
  CommandEnvelope,
  CommandPayloadMap,
  CommandResult,
} from "@zcode/shared/zcode-protocol-v4";
import { requireRecord } from "../record-access.js";
import type { V4CommandCoreHost } from "../types.js";
import { V4RowTranslationError } from "./fork-edit-retry.js";

/** 改写 transcript 必须发生在静止会话上；运行中的 turn 会与 parts 删除并发。 */
export class V4SessionBusyForHistoryEditError extends Error {
  readonly reasonCode = "guard.sessionBusyForHistoryEdit";

  constructor(command: string) {
    super(`${command} 需要会话空闲：正在运行的 turn 会与历史改写并发`);
    this.name = "V4SessionBusyForHistoryEditError";
  }
}

async function removeMessageAttachment(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["removeMessageAttachment"];
  const record = requireRecord(host, envelope.sessionId);
  // 与 fork-edit-retry.ts 的 active-turn 判定同源；这里只拒绝不 preempt——
  // 停掉正在跑的轮次属于用户没请求的破坏性副作用。
  const runtimeHasActiveTurn =
    record.app.runtime?.getActiveTurnInfo?.() !== undefined ||
    record.app.runtime?.getActiveForegroundExecutionId?.() !== undefined;
  if (record.activeAbortController || runtimeHasActiveTurn) {
    throw new V4SessionBusyForHistoryEditError("removeMessageAttachment");
  }
  const resolution = host.resolveRowActionTarget?.(
    record.app.sessionId,
    payload.target,
    "removeMessageAttachment",
  );
  if (!resolution?.ok || !resolution.messageId || resolution.row.kind !== "userInput") {
    throw new V4RowTranslationError("removeMessageAttachment", payload.target.rowId);
  }
  if (!host.removeMessageAttachment) {
    throw new Error("fault.command.removeMessageAttachmentUnsupported");
  }
  await host.removeMessageAttachment(record.app.sessionId, {
    entityId: payload.target.entityId,
    messageId: resolution.messageId,
    attachmentIndex: payload.attachmentIndex,
    attachment: {
      ref: payload.attachment.ref,
      fileName: payload.attachment.fileName,
      mime: payload.attachment.mime,
    },
  });
  return undefined;
}

export const messageAttachmentHandlers = { removeMessageAttachment };
