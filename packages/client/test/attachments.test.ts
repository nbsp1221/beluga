import type { FlueConversationMessage } from '@flue/sdk';
import {
  ATTACHMENT_MAX_BYTES,
  ATTACHMENT_MAX_COUNT,
  MESSAGE_REQUEST_MAX_BYTES,
} from '@workspace/protocol/host';
import { expect, test } from 'vitest';
import {
  encodeDeliveredAttachments,
  estimateSubmissionRequestBytes,
  formatAttachmentSize,
  prepareDraftAttachments,
  revokeDraftAttachment,
  validateSubmissionPayloadSize,
} from '../src/features/conversation/data/attachments.js';
import { createDemoConversation } from '../src/features/conversation/data/demo.js';
import { conversationMessages } from '../src/features/conversation/data/flue-client.js';

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PDF_BYTES = new TextEncoder().encode('%PDF-1.7\n%%EOF\n');

test('validates, deduplicates, and encodes draft image and PDF attachments', async () => {
  const pngA = new File([PNG_BYTES], 'shot.png', { type: 'image/png' });
  const pngB = new File([PNG_BYTES], 'shot.png', { type: '' });
  const pdf = new File([PDF_BYTES], 'guide.pdf', { type: 'application/pdf' });
  const unsupported = new File(['<svg/>'], 'bad.svg', { type: 'image/svg+xml' });
  const empty = new File([], 'empty.png', { type: 'image/png' });

  const first = prepareDraftAttachments([], [pngA, pngB, pdf, unsupported, empty]);
  expect(first.accepted).toHaveLength(3);
  expect(first.accepted.map((item) => item.name)).toEqual(['shot.png', 'shot-2.png', 'guide.pdf']);
  expect(first.accepted.map((item) => item.kind)).toEqual(['image', 'image', 'document']);
  expect(first.error).toMatch(/Unsupported file/i);

  const encoded = await encodeDeliveredAttachments(first.accepted);
  expect(encoded[0]).toMatchObject({
    type: 'image',
    mimeType: 'image/png',
    filename: 'shot.png',
    data: Buffer.from(PNG_BYTES).toString('base64'),
  });
  expect(encoded[2]).toMatchObject({
    type: 'document',
    mimeType: 'application/pdf',
    filename: 'guide.pdf',
    data: Buffer.from(PDF_BYTES).toString('base64'),
  });

  // Enforces per-message file cap and 10 MiB limit.
  const tooMany = prepareDraftAttachments(
    first.accepted,
    Array.from(
      { length: ATTACHMENT_MAX_COUNT },
      (_, i) => new File([PNG_BYTES], `n-${i}.png`, { type: 'image/png' }),
    ),
  );
  expect(tooMany.accepted).toHaveLength(ATTACHMENT_MAX_COUNT - first.accepted.length);
  expect(tooMany.error).toMatch(/at most 5/i);

  const huge = new File([new Uint8Array(ATTACHMENT_MAX_BYTES + 1)], 'huge.png', {
    type: 'image/png',
  });
  const oversized = prepareDraftAttachments([], [huge]);
  expect(oversized.accepted).toHaveLength(0);
  expect(oversized.error).toMatch(/10 MiB/i);

  // Enforces combined 32 MiB request payload budget (three 8 MiB files exceed 32 MiB after base64).
  const eightMiB = new Uint8Array(8 * 1024 * 1024);
  const combined = prepareDraftAttachments(
    [],
    [
      new File([eightMiB], 'part-1.png', { type: 'image/png' }),
      new File([eightMiB], 'part-2.png', { type: 'image/png' }),
      new File([eightMiB], 'part-3.png', { type: 'image/png' }),
    ],
  );
  expect(combined.accepted).toHaveLength(2);
  expect(combined.error).toMatch(/32 MiB/i);

  // Accepts requests that fit right below the exact 32 MiB serialized limit and rejects 1 byte over.
  const almostEightMiB = new Uint8Array(8 * 1024 * 1024 - 512);
  const fits = prepareDraftAttachments(
    [],
    [
      new File([eightMiB], 'doc-1.pdf', { type: 'application/pdf' }),
      new File([eightMiB], 'doc-2.pdf', { type: 'application/pdf' }),
      new File([almostEightMiB], 'doc-3.pdf', { type: 'application/pdf' }),
    ],
  );
  expect(fits.accepted).toHaveLength(3);
  expect(fits.error).toBeUndefined();
  const baseBytes = estimateSubmissionRequestBytes('', fits.accepted);
  expect(baseBytes).toBeLessThanOrEqual(MESSAGE_REQUEST_MAX_BYTES);
  const headroom = MESSAGE_REQUEST_MAX_BYTES - baseBytes;
  expect(validateSubmissionPayloadSize('a'.repeat(headroom), fits.accepted)).toBeUndefined();
  expect(validateSubmissionPayloadSize('a'.repeat(headroom + 1), fits.accepted)).toMatch(/32 MiB/i);

  for (const item of [
    ...first.accepted,
    ...tooMany.accepted,
    ...combined.accepted,
    ...fits.accepted,
  ]) {
    revokeDraftAttachment(item);
  }
  expect(formatAttachmentSize(512)).toBe('512 B');
  expect(formatAttachmentSize(2048)).toBe('2 KB');
  expect(formatAttachmentSize(1.5 * 1024 * 1024)).toBe('1.5 MB');
});

test('projects Flue file parts onto user messages including attachment-only turns', () => {
  const userMessage: FlueConversationMessage = {
    id: 'msg-1',
    submissionId: 'sub-1',
    role: 'user',
    purpose: 'user',
    display: 'visible',
    parts: [
      {
        type: 'file',
        id: 'att-1',
        mediaType: 'image/png',
        filename: 'error.png',
        size: 1234,
        url: 'https://beluga.example/api/conversations/c1/attachments/att-1',
      },
    ],
  };

  const projected = conversationMessages({
    conversationId: 'c1',
    messages: [userMessage],
    settlements: [],
  });
  expect(projected).toEqual([
    {
      id: 'msg-1',
      role: 'user',
      submissionId: 'sub-1',
      text: '',
      attachments: [
        {
          id: 'att-1',
          mediaType: 'image/png',
          filename: 'error.png',
          size: 1234,
          url: 'https://beluga.example/api/conversations/c1/attachments/att-1',
        },
      ],
      sentAt: undefined,
    },
  ]);
});

test('preserves draft attachments per session and sends attachment-only turns in demo mode', async () => {
  const workspaces = {
    getSnapshot: () => [{ id: 'example', name: 'Example', path: '/example' }],
    subscribe: () => () => {},
    addWorkspace: () => 'example',
  };
  const client = createDemoConversation(workspaces);
  const file = new File([PNG_BYTES], 'clip.png', { type: 'image/png' });

  const err = client.addDraftAttachments?.('welcome', [file]);
  expect(err).toBeUndefined();
  expect(
    client.getSnapshot().sessions.find((s) => s.id === 'welcome')?.draftAttachments,
  ).toHaveLength(1);

  await client.send('welcome', { mode: 'standard', attachments: [] });
  const updated = client.getSnapshot().sessions.find((s) => s.id === 'welcome');
  expect(updated?.title).toBe('clip.png');
  expect(updated?.draftAttachments).toHaveLength(0);
  expect(updated?.messages[0]).toMatchObject({
    role: 'user',
    text: '',
    attachments: [{ filename: 'clip.png', mediaType: 'image/png' }],
  });
});
