import { randomUUID } from 'node:crypto';
import type {
  AttachmentRef,
  AttachmentStore,
  ConversationRecord,
  ConversationStreamStore,
} from '@flue/runtime/adapter';
import type { AccessMode } from '@workspace/protocol/host';

const accessRank: Record<AccessMode, number> = {
  'read-only': 0,
  'workspace-write': 1,
  'full-access': 2,
};

const maxBatchChars = 4 * 1024 * 1024;
const branchTitleSuffix = ' (branch)';

export class BranchError extends Error {
  readonly status: 404 | 409;

  constructor(status: 404 | 409, message: string) {
    super(message);
    this.name = 'BranchError';
    this.status = status;
  }
}

export function strictBranchAccessMode(
  sourceMode: AccessMode,
  defaultMode: AccessMode,
  allowedModes: readonly AccessMode[],
): AccessMode {
  const capped = accessRank[sourceMode] <= accessRank[defaultMode] ? sourceMode : defaultMode;
  if (capped === 'read-only' || allowedModes.includes(capped)) {
    return capped;
  }
  return 'read-only';
}

export function formatBranchTitle(title: string | null): string | null {
  if (!title) {
    return null;
  }
  const trimmed = title.trim();
  if (!trimmed) {
    return null;
  }
  const base = trimmed.endsWith(branchTitleSuffix)
    ? trimmed.slice(0, -branchTitleSuffix.length).trimEnd()
    : trimmed;
  if (!base) {
    return trimmed.slice(0, 200);
  }
  const maxBaseLength = 200 - branchTitleSuffix.length;
  return `${base.slice(0, maxBaseLength).trimEnd()}${branchTitleSuffix}`;
}

function streamPath(agentName: string, instanceId: string) {
  return `agents/${agentName}/${instanceId}`;
}

async function readAllRecords(
  streamStore: Pick<ConversationStreamStore, 'read'>,
  path: string,
): Promise<ConversationRecord[]> {
  const records: ConversationRecord[] = [];
  let offset: string | undefined;
  for (;;) {
    const page = await streamStore.read(path, { offset, limit: 1000 });
    for (const batch of page.batches) {
      records.push(...batch.records);
    }
    if (page.upToDate || page.batches.length === 0) {
      break;
    }
    offset = page.nextOffset;
  }
  return records;
}

function assertCompleteSubmissions(sliced: readonly ConversationRecord[]) {
  const started = new Set<string>();
  const settled = new Set<string>();
  for (const record of sliced) {
    if (record.type === 'user_message' && record.submissionId) {
      started.add(record.submissionId);
    } else if (record.type === 'submission_settled' && record.submissionId) {
      settled.add(record.submissionId);
    }
  }
  for (const submissionId of started) {
    if (!settled.has(submissionId)) {
      throw new BranchError(409, 'Cannot branch at an incomplete or joined turn boundary.');
    }
  }
}

function selectRootRecords(
  records: readonly ConversationRecord[],
  options: { upToSubmissionId?: string; beforeSubmissionId?: string },
): { rootConversationId: string; sliced: ConversationRecord[] } | { empty: true } {
  const root = records.find(
    (record): record is Extract<ConversationRecord, { type: 'conversation_created' }> =>
      record.type === 'conversation_created' && record.kind === 'root',
  );
  if (!root) {
    if (options.upToSubmissionId || options.beforeSubmissionId) {
      throw new BranchError(404, 'Turn not found in this conversation.');
    }
    return { empty: true };
  }

  const rootConversationId = root.conversationId;
  const scoped = records.filter(
    (record) =>
      record.conversationId === rootConversationId && record.type !== 'child_session_retained',
  );

  if (options.beforeSubmissionId) {
    const targetIndex = scoped.findIndex(
      (record) =>
        record.type === 'user_message' && record.submissionId === options.beforeSubmissionId,
    );
    if (targetIndex < 0) {
      throw new BranchError(404, 'Turn not found in this conversation.');
    }
    const prefix = scoped.slice(0, targetIndex);
    const hasPriorTurn = prefix.some((record) => record.type === 'user_message');
    if (!hasPriorTurn) {
      return { empty: true };
    }
    assertCompleteSubmissions(prefix);
    return { rootConversationId, sliced: prefix };
  }

  if (options.upToSubmissionId) {
    const hasTarget = scoped.some((record) => record.submissionId === options.upToSubmissionId);
    if (!hasTarget) {
      throw new BranchError(404, 'Turn not found in this conversation.');
    }
    let settledIndex = -1;
    for (let index = scoped.length - 1; index >= 0; index -= 1) {
      const record = scoped[index];
      if (
        record.type === 'submission_settled' &&
        record.submissionId === options.upToSubmissionId
      ) {
        settledIndex = index;
        break;
      }
    }
    if (settledIndex < 0) {
      throw new BranchError(409, 'Wait for this turn to finish before branching from it.');
    }
    const startedInPrefix = new Set<string>();
    for (let index = 0; index <= settledIndex; index += 1) {
      const record = scoped[index];
      if (record.type === 'user_message' && record.submissionId) {
        startedInPrefix.add(record.submissionId);
      }
    }
    let endIndex = settledIndex + 1;
    while (endIndex < scoped.length) {
      const next = scoped[endIndex];
      if (next.type === 'submission_settled' && startedInPrefix.has(next.submissionId)) {
        endIndex += 1;
        continue;
      }
      break;
    }
    const sliced = scoped.slice(0, endIndex);
    assertCompleteSubmissions(sliced);
    return { rootConversationId, sliced };
  }

  let lastSettledIndex = -1;
  for (let index = scoped.length - 1; index >= 0; index -= 1) {
    if (scoped[index].type === 'submission_settled') {
      lastSettledIndex = index;
      break;
    }
  }
  if (lastSettledIndex < 0) {
    return { empty: true };
  }
  let endIndex = lastSettledIndex + 1;
  while (endIndex < scoped.length && scoped[endIndex].submissionId === undefined) {
    endIndex += 1;
  }
  const sliced = scoped.slice(0, endIndex);
  assertCompleteSubmissions(sliced);
  return { rootConversationId, sliced };
}

function collectAttachments(records: readonly ConversationRecord[]): AttachmentRef[] {
  const seen = new Map<string, AttachmentRef>();
  for (const record of records) {
    if (record.type !== 'user_message' && record.type !== 'tool_outcome') {
      continue;
    }
    for (const part of record.content) {
      if (part.type === 'attachment' && !seen.has(part.attachment.id)) {
        seen.set(part.attachment.id, part.attachment);
      }
    }
  }
  return [...seen.values()];
}

function chunkBatches(records: readonly ConversationRecord[]): ConversationRecord[][] {
  const batches: ConversationRecord[][] = [];
  let current: ConversationRecord[] = [];
  let currentLength = 2;
  for (const record of records) {
    const size = JSON.stringify(record).length + 1;
    if (current.length > 0 && currentLength + size > maxBatchChars) {
      batches.push(current);
      current = [];
      currentLength = 2;
    }
    current.push(record);
    currentLength += size;
  }
  if (current.length > 0) {
    batches.push(current);
  }
  return batches;
}

export async function branchConversationStream({
  streamStore,
  attachmentStore,
  agentName,
  sourceId,
  branchId,
  upToSubmissionId,
  beforeSubmissionId,
}: {
  streamStore: Pick<ConversationStreamStore, 'getMeta' | 'read' | 'seedStream'>;
  attachmentStore: AttachmentStore;
  agentName: string;
  sourceId: string;
  branchId: string;
  upToSubmissionId?: string;
  beforeSubmissionId?: string;
}): Promise<{ copied: boolean }> {
  const sourcePath = streamPath(agentName, sourceId);
  const meta = await streamStore.getMeta(sourcePath);
  if (!meta) {
    if (upToSubmissionId || beforeSubmissionId) {
      throw new BranchError(404, 'Turn not found in this conversation.');
    }
    return { copied: false };
  }

  const allRecords = await readAllRecords(streamStore, sourcePath);
  const selection = selectRootRecords(allRecords, { upToSubmissionId, beforeSubmissionId });
  if ('empty' in selection) {
    return { copied: false };
  }

  if (!streamStore.seedStream) {
    throw new Error('Conversation stream store does not support branching.');
  }

  const targetPath = streamPath(agentName, branchId);
  const targetConversationId = `conv_${randomUUID().replaceAll('-', '')}`;
  const targetAffinityKey = `aff_${randomUUID().replaceAll('-', '')}`;
  const targetUid = `uid_${randomUUID().replaceAll('-', '')}`;
  const createdAt = new Date().toISOString();

  const attachments = collectAttachments(selection.sliced);
  for (const attachment of attachments) {
    const stored = await attachmentStore.get({
      streamPath: sourcePath,
      conversationId: selection.rootConversationId,
      attachmentId: attachment.id,
    });
    if (!stored) {
      throw new BranchError(
        409,
        'An attachment in this conversation is unavailable for branching.',
      );
    }
    await attachmentStore.put({
      streamPath: targetPath,
      conversationId: targetConversationId,
      attachment,
      bytes: stored.bytes,
    });
  }

  const clonedRecords = selection.sliced.map((record): ConversationRecord => {
    if (record.type === 'conversation_created' && record.kind === 'root') {
      return {
        ...record,
        conversationId: targetConversationId,
        affinityKey: targetAffinityKey,
        uid: targetUid,
        createdAt,
        initialData: { sessionId: branchId },
      };
    }
    return {
      ...record,
      conversationId: targetConversationId,
    };
  });

  await streamStore.seedStream(
    targetPath,
    { agentName, instanceId: branchId },
    chunkBatches(clonedRecords),
  );
  return { copied: true };
}
