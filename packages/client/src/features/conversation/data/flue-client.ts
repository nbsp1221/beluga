import { type FlueConversationPart, type FlueConversationState, createFlueClient } from '@flue/sdk';
import {
  CONVERSATION_PATH,
  conversationFailureMessage,
  skillInvocationAttributesSchema,
  workspaceInstructionChanges,
} from '@workspace/protocol/host';
import type {
  AssistantMessagePart,
  Message,
  MessageAttachment,
  TurnActivity,
} from '../contract.js';

export function connectConversation(id: string, fetchHost: typeof fetch, prefix = '') {
  const url = new URL(
    `${prefix}${CONVERSATION_PATH}/${encodeURIComponent(id)}`,
    window.location.origin,
  );
  return createFlueClient({ url: url.href, fetch: fetchHost });
}

function isChatPart(
  part: FlueConversationPart,
): part is Extract<FlueConversationPart, { type: 'text' | 'reasoning' | 'dynamic-tool' }> {
  return (
    part.type === 'dynamic-tool' ||
    ((part.type === 'text' || part.type === 'reasoning') && Boolean(part.text.trim()))
  );
}

export function conversationMessages(
  { messages, settlements }: FlueConversationState,
  runningId?: string,
): Message[] {
  const visible = messages.filter(
    (message) => message.display === 'visible' || message.signal?.tagName === 'system-reminder',
  );
  const starts = new Map<string, number | undefined>();
  const responses = new Set<string>();
  const toolIds = new Set<string>();
  const contextsByTool = new Map<string, Extract<AssistantMessagePart, { type: 'context' }>[]>();
  const contexts = new Map<string, Extract<AssistantMessagePart, { type: 'context' }>>();
  for (const { id, role, submissionId, timestamp, parts, signal } of visible) {
    if (signal?.tagName === 'system-reminder') {
      const skill = skillInvocationAttributesSchema.safeParse(signal.attributes).data;
      const changes = workspaceInstructionChanges(signal.attributes?.changes) ?? [];
      if ((skill && !skill.restored) || changes.length) {
        const text = parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('');
        const context = { type: 'context' as const, id, changes, text, skill };
        contexts.set(id, context);
        const toolId = signal.attributes?.toolCallId;
        if (toolId) {
          const attached = contextsByTool.get(toolId) ?? [];
          attached.push(context);
          contextsByTool.set(toolId, attached);
        }
      }
    }
    if (role === 'assistant') {
      for (const part of parts) {
        if (part.type === 'dynamic-tool') {
          toolIds.add(part.toolCallId);
        }
      }
    }
    if (!submissionId) {
      continue;
    }
    if (role === 'user' && !starts.has(submissionId)) {
      starts.set(submissionId, captureTime(timestamp));
    } else if (role === 'assistant') {
      responses.add(submissionId);
    }
  }
  const results = new Map(settlements.map((result) => [result.submissionId, result]));

  function activityFor(
    id: string,
    outcome: (typeof settlements)[number]['outcome'] | undefined,
    endedAt: number | undefined,
    error: unknown,
  ): TurnActivity | undefined {
    const startedAt = starts.get(id);
    if (!outcome) {
      return id === runningId ? { state: 'running', startedAt } : undefined;
    }
    const durationMs =
      startedAt !== undefined && endedAt !== undefined && endedAt >= startedAt
        ? endedAt - startedAt
        : undefined;
    return {
      state: outcome,
      durationMs,
      error: conversationFailureMessage(error),
    };
  }

  return visible.flatMap<Message>((message) => {
    if (message.signal?.tagName === 'system-reminder') {
      const context = contexts.get(message.id);
      const toolId = message.signal.attributes?.toolCallId;
      if (!context || (toolId && toolIds.has(toolId))) {
        return [];
      }
      const { id, changes, text, skill } = context;
      return [{ id, role: 'context', changes, text, skill }];
    }
    const result = message.submissionId ? results.get(message.submissionId) : undefined;
    const endedAt = captureTime(result?.timestamp);
    const activity = message.submissionId
      ? activityFor(message.submissionId, result?.outcome, endedAt, result?.error)
      : undefined;
    const responseId = message.submissionId ? `turn:${message.submissionId}` : message.id;

    if (message.role === 'user') {
      const text = message.parts
        .flatMap((part) => (part.type === 'text' ? [part.text] : []))
        .join('');
      const attachments: MessageAttachment[] = message.parts.flatMap((part) =>
        part.type === 'file'
          ? [
              {
                id: part.id,
                mediaType: part.mediaType,
                filename: part.filename,
                size: part.size,
                url: part.url,
              },
            ]
          : [],
      );
      const joined = Boolean(
        message.submissionId &&
        ((result?.answeredBySubmissionId &&
          result.answeredBySubmissionId !== message.submissionId) ||
          (result?.outcome === 'completed' && !responses.has(message.submissionId))),
      );
      const rows: Message[] =
        text || attachments.length
          ? [
              {
                id: message.id,
                role: 'user',
                submissionId: message.submissionId,
                ...(joined ? { joined: true } : {}),
                text,
                ...(attachments.length ? { attachments } : {}),
                sentAt: captureTime(message.timestamp),
              },
            ]
          : [];
      if (
        activity &&
        activity.state !== 'completed' &&
        message.submissionId &&
        !responses.has(message.submissionId)
      ) {
        rows.push({
          id: responseId,
          role: 'assistant',
          submissionId: message.submissionId,
          parts: [],
          activity,
        });
      }
      return rows;
    }
    if (message.role !== 'assistant') {
      return [];
    }

    const running = activity?.state === 'running';
    const parts: AssistantMessagePart[] = [];
    for (const [sourceIndex, part] of message.parts.entries()) {
      if (!isChatPart(part)) {
        continue;
      }

      if (part.type !== 'dynamic-tool') {
        // Text and reasoning have no SDK id. Their unfiltered slot survives new deltas.
        parts.push({
          type: part.type,
          id: `${message.id}:${sourceIndex}`,
          text: part.text,
          streaming: running && part.state === 'streaming',
        });
        continue;
      }

      const status =
        part.state === 'input-available'
          ? running
            ? 'running'
            : 'incomplete'
          : part.state === 'output-error'
            ? 'failed'
            : 'completed';
      const attached = contextsByTool.get(part.toolCallId);
      parts.push({
        type: 'tool',
        id: part.toolCallId,
        name: part.toolName,
        input: part.input,
        status,
        output: part.output,
        error: part.errorText,
        skillInstructions: attached?.find(({ skill }) => skill)?.text,
      });
      if (attached) {
        parts.push(...attached.filter(({ skill }) => !skill));
      }
    }

    return parts.length || activity
      ? [
          {
            id: responseId,
            role: 'assistant',
            submissionId: message.submissionId,
            parts,
            activity,
            completedAt: result?.outcome === 'completed' ? endedAt : undefined,
          },
        ]
      : [];
  });
}

function captureTime(timestamp?: string) {
  const time = timestamp === undefined ? NaN : Date.parse(timestamp);
  return Number.isFinite(time) ? time : undefined;
}

export function activeSubmissionId({ messages, settlements }: FlueConversationState) {
  const settled = new Set(settlements.map(({ submissionId }) => submissionId));
  return messages.find(
    (message) =>
      message.role === 'user' &&
      message.display === 'visible' &&
      message.submissionId &&
      !settled.has(message.submissionId),
  )?.submissionId;
}
