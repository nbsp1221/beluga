import { ATTACHMENT_MAX_BYTES, ATTACHMENT_MAX_COUNT } from '@workspace/protocol/host';
import { assert, expect, test } from 'vitest';
import { firstSubmissionTitle, parseUserSubmission } from './attachments.js';

const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const GIF_BYTES = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00]);
const WEBP_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
]);
const PDF_BYTES = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'utf8');

function jsonRequest(body: unknown) {
  return new Request('https://beluga.example/api/conversations/s1', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('accepts valid image and PDF attachments including attachment-only messages', async () => {
  const cases = [
    { type: 'image', mimeType: 'image/png', bytes: PNG_BYTES, filename: 'screen.png' },
    { type: 'image', mimeType: 'image/jpeg', bytes: JPEG_BYTES, filename: 'photo.jpg' },
    { type: 'image', mimeType: 'image/gif', bytes: GIF_BYTES, filename: 'anim.gif' },
    { type: 'image', mimeType: 'image/webp', bytes: WEBP_BYTES, filename: 'hero.webp' },
    { type: 'document', mimeType: 'application/pdf', bytes: PDF_BYTES, filename: 'spec.pdf' },
  ] as const;

  const parsed = await parseUserSubmission(
    jsonRequest({
      kind: 'user',
      body: '',
      attachments: cases.map((item) => ({
        type: item.type,
        mimeType: item.mimeType,
        data: Buffer.from(item.bytes).toString('base64'),
        filename: item.filename,
      })),
    }),
  );

  assert(parsed.ok);
  expect(parsed.message.body).toBe('');
  expect(parsed.message.attachments).toHaveLength(5);
  expect(parsed.message.attachmentSummaries).toEqual(
    cases.map((item) => ({
      filename: item.filename,
      mimeType: item.mimeType,
      size: item.bytes.byteLength,
    })),
  );
});

test('rejects spoofed magic bytes, disallowed MIME types, invalid base64, and limit breaches', async () => {
  const spoofedPng = await parseUserSubmission(
    jsonRequest({
      kind: 'user',
      body: 'hi',
      attachments: [
        {
          type: 'image',
          mimeType: 'image/png',
          data: Buffer.from('<svg onload="alert(1)"></svg>', 'utf8').toString('base64'),
          filename: 'fake.png',
        },
      ],
    }),
  );
  assert(!spoofedPng.ok);
  expect(spoofedPng.error).toMatch(/do not match/i);

  const svg = await parseUserSubmission(
    jsonRequest({
      kind: 'user',
      body: 'hi',
      attachments: [
        {
          type: 'image',
          mimeType: 'image/svg+xml',
          data: Buffer.from('<svg/>', 'utf8').toString('base64'),
        },
      ],
    }),
  );
  assert(!svg.ok);
  expect(svg.error).toMatch(/Unsupported image type/i);

  const badBase64 = await parseUserSubmission(
    jsonRequest({
      kind: 'user',
      body: 'hi',
      attachments: [{ type: 'image', mimeType: 'image/png', data: 'not-valid-base64!!!' }],
    }),
  );
  assert(!badBase64.ok);
  expect(badBase64.error).toMatch(/valid base64/i);

  const tooMany = await parseUserSubmission(
    jsonRequest({
      kind: 'user',
      body: '',
      attachments: Array.from({ length: ATTACHMENT_MAX_COUNT + 1 }, (_, i) => ({
        type: 'image',
        mimeType: 'image/png',
        data: Buffer.from(PNG_BYTES).toString('base64'),
        filename: `img-${i}.png`,
      })),
    }),
  );
  assert(!tooMany.ok);
  expect(tooMany.error).toMatch(/at most 5/i);

  const oversized = Buffer.alloc(ATTACHMENT_MAX_BYTES + 1);
  oversized.set(PNG_BYTES);
  const tooLarge = await parseUserSubmission(
    jsonRequest({
      kind: 'user',
      body: '',
      attachments: [
        {
          type: 'image',
          mimeType: 'image/png',
          data: oversized.toString('base64'),
        },
      ],
    }),
  );
  assert(!tooLarge.ok);
  expect(tooLarge.error).toMatch(/10 MiB/i);

  const empty = await parseUserSubmission(jsonRequest({ kind: 'user', body: '   ' }));
  expect(empty.ok).toBe(false);
});

test('derives first session title from body text or attachment metadata fallback', () => {
  expect(
    firstSubmissionTitle('Check this bug', [{ filename: 'bug.png', mimeType: 'image/png' }]),
  ).toBe('Check this bug');
  expect(firstSubmissionTitle('   ', [{ filename: 'bug.png', mimeType: 'image/png' }])).toBe(
    'bug.png',
  );
  expect(firstSubmissionTitle('', [{ mimeType: 'application/pdf' }])).toBe('Attached PDF');
  expect(firstSubmissionTitle('', [{ mimeType: 'image/png' }])).toBe('Attached image');
});
