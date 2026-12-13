import type { DeliveredAttachment } from '@flue/runtime';
import {
  ATTACHMENT_DOCUMENT_MIME_TYPES,
  ATTACHMENT_IMAGE_MIME_TYPES,
  ATTACHMENT_MAX_BYTES,
  ATTACHMENT_MAX_COUNT,
  type AttachmentDocumentMimeType,
  type AttachmentImageMimeType,
  type AttachmentMimeType,
  type AttachmentSummary,
} from '@workspace/protocol/host';

const MAX_BASE64_LENGTH = Math.ceil(ATTACHMENT_MAX_BYTES / 3) * 4;
const MAX_FILENAME_LENGTH = 255;

function isBase64Char(code: number): boolean {
  return (
    (code >= 0x41 && code <= 0x5a) || // A-Z
    (code >= 0x61 && code <= 0x7a) || // a-z
    (code >= 0x30 && code <= 0x39) || // 0-9
    code === 0x2b || // +
    code === 0x2f // /
  );
}

function isValidBase64(value: string): boolean {
  const len = value.length;
  if (len === 0 || len % 4 !== 0) {
    return false;
  }
  let end = len;
  if (value.charCodeAt(end - 1) === 0x3d) {
    end -= 1;
    if (value.charCodeAt(end - 1) === 0x3d) {
      end -= 1;
    }
  }
  for (let i = 0; i < end; i += 1) {
    if (!isBase64Char(value.charCodeAt(i))) {
      return false;
    }
  }
  return true;
}

function isImageMimeType(value: string): value is AttachmentImageMimeType {
  return (ATTACHMENT_IMAGE_MIME_TYPES as readonly string[]).includes(value);
}

function isDocumentMimeType(value: string): value is AttachmentDocumentMimeType {
  return (ATTACHMENT_DOCUMENT_MIME_TYPES as readonly string[]).includes(value);
}

export interface ParsedUserSubmission {
  body: string;
  attachments: DeliveredAttachment[];
  attachmentSummaries: AttachmentSummary[];
  uid: unknown;
  idempotencyKey: unknown;
}

export type ParseUserSubmissionResult =
  | { ok: true; message: ParsedUserSubmission }
  | { ok: false; error: string };

function matchesMagicBytes(bytes: Uint8Array, mimeType: AttachmentMimeType): boolean {
  switch (mimeType) {
    case 'image/png':
      return (
        bytes.length >= 8 &&
        bytes[0] === 0x89 &&
        bytes[1] === 0x50 &&
        bytes[2] === 0x4e &&
        bytes[3] === 0x47 &&
        bytes[4] === 0x0d &&
        bytes[5] === 0x0a &&
        bytes[6] === 0x1a &&
        bytes[7] === 0x0a
      );
    case 'image/jpeg':
      return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    case 'image/gif':
      return (
        bytes.length >= 6 &&
        bytes[0] === 0x47 &&
        bytes[1] === 0x49 &&
        bytes[2] === 0x46 &&
        bytes[3] === 0x38 &&
        (bytes[4] === 0x37 || bytes[4] === 0x39) &&
        bytes[5] === 0x61
      );
    case 'image/webp':
      return (
        bytes.length >= 12 &&
        bytes[0] === 0x52 &&
        bytes[1] === 0x49 &&
        bytes[2] === 0x46 &&
        bytes[3] === 0x46 &&
        bytes[8] === 0x57 &&
        bytes[9] === 0x45 &&
        bytes[10] === 0x42 &&
        bytes[11] === 0x50
      );
    case 'application/pdf':
      return (
        bytes.length >= 5 &&
        bytes[0] === 0x25 &&
        bytes[1] === 0x50 &&
        bytes[2] === 0x44 &&
        bytes[3] === 0x46 &&
        bytes[4] === 0x2d
      );
  }
}

function sanitizeFilename(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const cleaned = Array.from(value)
    .filter((ch) => {
      const code = ch.charCodeAt(0);
      return code >= 0x20 && code !== 0x7f;
    })
    .join('')
    .trim()
    .slice(0, MAX_FILENAME_LENGTH);
  return cleaned || undefined;
}

function validateAttachment(
  raw: unknown,
):
  | { ok: true; attachment: DeliveredAttachment; summary: AttachmentSummary }
  | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, error: 'Each attachment must be an object.' };
  }
  const type = 'type' in raw ? raw.type : undefined;
  const mimeType = 'mimeType' in raw ? raw.mimeType : undefined;
  const data = 'data' in raw ? raw.data : undefined;
  const filename = sanitizeFilename('filename' in raw ? raw.filename : undefined);

  if (type !== 'image' && type !== 'document') {
    return { ok: false, error: 'Unsupported attachment type. Only images and PDFs are supported.' };
  }
  if (typeof mimeType !== 'string') {
    return { ok: false, error: 'Attachment MIME type is required.' };
  }

  let validatedMime: AttachmentMimeType;
  if (type === 'image') {
    if (!isImageMimeType(mimeType)) {
      return {
        ok: false,
        error: `Unsupported image type "${mimeType}". Use PNG, JPEG, WebP, or GIF.`,
      };
    }
    validatedMime = mimeType;
  } else {
    if (!isDocumentMimeType(mimeType)) {
      return {
        ok: false,
        error: `Unsupported document type "${mimeType}". Only PDF documents are supported.`,
      };
    }
    validatedMime = mimeType;
  }

  if (typeof data !== 'string' || !data.length) {
    return { ok: false, error: 'Attachment data must be a non-empty base64 string.' };
  }
  if (data.length > MAX_BASE64_LENGTH) {
    return {
      ok: false,
      error: `Attachment exceeds the ${Math.floor(ATTACHMENT_MAX_BYTES / (1024 * 1024))} MiB size limit.`,
    };
  }
  if (!isValidBase64(data)) {
    return { ok: false, error: 'Attachment data must be valid base64.' };
  }

  const bytes = Buffer.from(data, 'base64');
  if (bytes.byteLength === 0 || bytes.byteLength > ATTACHMENT_MAX_BYTES) {
    return {
      ok: false,
      error: `Attachment exceeds the ${Math.floor(ATTACHMENT_MAX_BYTES / (1024 * 1024))} MiB size limit.`,
    };
  }
  if (!matchesMagicBytes(bytes, validatedMime)) {
    return {
      ok: false,
      error: `Attachment contents do not match the declared "${validatedMime}" file format.`,
    };
  }

  const attachment: DeliveredAttachment =
    type === 'image'
      ? { type: 'image', data, mimeType: validatedMime, ...(filename ? { filename } : {}) }
      : { type: 'document', data, mimeType: 'application/pdf', ...(filename ? { filename } : {}) };

  return {
    ok: true,
    attachment,
    summary: {
      ...(filename ? { filename } : {}),
      mimeType: validatedMime,
      size: bytes.byteLength,
    },
  };
}

export async function parseUserSubmission(request: Request): Promise<ParseUserSubmissionResult> {
  const value: unknown = await request
    .clone()
    .json()
    .catch(() => null);

  if (
    !value ||
    typeof value !== 'object' ||
    !('kind' in value) ||
    value.kind !== 'user' ||
    !('body' in value) ||
    typeof value.body !== 'string'
  ) {
    return { ok: false, error: 'Send a text message or attachment.' };
  }

  const rawAttachments = 'attachments' in value ? value.attachments : undefined;
  const attachments: DeliveredAttachment[] = [];
  const attachmentSummaries: AttachmentSummary[] = [];

  if (rawAttachments !== undefined) {
    if (!Array.isArray(rawAttachments)) {
      return { ok: false, error: 'Attachments must be an array.' };
    }
    if (rawAttachments.length > ATTACHMENT_MAX_COUNT) {
      return {
        ok: false,
        error: `Attach at most ${ATTACHMENT_MAX_COUNT} files per message.`,
      };
    }
    for (const item of rawAttachments) {
      const checked = validateAttachment(item);
      if (!checked.ok) {
        return checked;
      }
      attachments.push(checked.attachment);
      attachmentSummaries.push(checked.summary);
    }
  }

  if (!value.body.trim() && attachments.length === 0) {
    return { ok: false, error: 'Send a text message or attachment.' };
  }

  return {
    ok: true,
    message: {
      body: value.body,
      attachments,
      attachmentSummaries,
      uid: 'uid' in value ? value.uid : undefined,
      idempotencyKey: 'idempotencyKey' in value ? value.idempotencyKey : undefined,
    },
  };
}

export function firstSubmissionTitle(
  body: string,
  attachments: readonly AttachmentSummary[],
): string {
  const trimmed = body.trim();
  if (trimmed) {
    return trimmed.slice(0, 60);
  }
  const first: AttachmentSummary | undefined = attachments.at(0);
  if (first?.filename) {
    return first.filename.slice(0, 60);
  }
  if (first?.mimeType === 'application/pdf') {
    return 'Attached PDF';
  }
  return 'Attached image';
}
