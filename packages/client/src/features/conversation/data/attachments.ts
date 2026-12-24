import type { DeliveredAttachment } from '@flue/sdk';
import {
  ATTACHMENT_DOCUMENT_MIME_TYPES,
  ATTACHMENT_IMAGE_MIME_TYPES,
  ATTACHMENT_MAX_BYTES,
  ATTACHMENT_MAX_COUNT,
  type AttachmentDocumentMimeType,
  type AttachmentImageMimeType,
  type AttachmentMimeType,
  MESSAGE_REQUEST_MAX_BYTES,
} from '@workspace/protocol/host';
import { v4 as uuid } from 'uuid';
import { type DraftAttachment, type Session, formatAttachmentSize } from '../contract.js';

export { formatAttachmentSize };

const EXTENSION_MIME: Readonly<Record<string, AttachmentMimeType>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.pdf': 'application/pdf',
};

const MIME_EXTENSION: Readonly<Record<AttachmentMimeType, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'application/pdf': 'pdf',
};

function isImageMime(value: string): value is AttachmentImageMimeType {
  return (ATTACHMENT_IMAGE_MIME_TYPES as readonly string[]).includes(value);
}

function isDocumentMime(value: string): value is AttachmentDocumentMimeType {
  return (ATTACHMENT_DOCUMENT_MIME_TYPES as readonly string[]).includes(value);
}

export function resolveAttachmentMime(file: File): AttachmentMimeType | undefined {
  const rawType = file.type.split(';')[0]?.trim().toLowerCase();
  if (rawType && (isImageMime(rawType) || isDocumentMime(rawType))) {
    return rawType;
  }
  const dot = file.name.lastIndexOf('.');
  if (dot >= 0) {
    return EXTENSION_MIME[file.name.slice(dot).toLowerCase()];
  }
  return undefined;
}

export function normalizeAttachmentName(
  file: File,
  mimeType: AttachmentMimeType,
  existingNames: ReadonlySet<string>,
): string {
  const trimmed = file.name.trim();
  const baseName =
    trimmed || `pasted-${isImageMime(mimeType) ? 'image' : 'document'}.${MIME_EXTENSION[mimeType]}`;
  if (!existingNames.has(baseName)) {
    return baseName;
  }
  const dot = baseName.lastIndexOf('.');
  const stem = dot > 0 ? baseName.slice(0, dot) : baseName;
  const ext = dot > 0 ? baseName.slice(dot) : `.${MIME_EXTENSION[mimeType]}`;
  let suffix = 2;
  while (existingNames.has(`${stem}-${suffix}${ext}`)) {
    suffix += 1;
  }
  return `${stem}-${suffix}${ext}`;
}

const UUID_PLACEHOLDER = '00000000-0000-4000-8000-000000000000';
const textEncoder = new TextEncoder();

export function estimateSubmissionRequestBytes(
  text: string,
  attachments: readonly Pick<DraftAttachment, 'kind' | 'name' | 'mimeType' | 'size'>[],
): number {
  const envelope = JSON.stringify({
    idempotencyKey: UUID_PLACEHOLDER,
    kind: 'user',
    body: text.trim(),
    ...(attachments.length
      ? {
          attachments: attachments.map((item) => ({
            type: item.kind,
            data: '',
            mimeType: item.mimeType,
            ...(item.name ? { filename: item.name } : {}),
          })),
        }
      : {}),
  });
  let base64Bytes = 0;
  for (const item of attachments) {
    base64Bytes += Math.ceil(item.size / 3) * 4;
  }
  return textEncoder.encode(envelope).byteLength + base64Bytes;
}

export function maxSubmissionSizeMessage(): string {
  const maxMiB = Math.floor(MESSAGE_REQUEST_MAX_BYTES / (1024 * 1024));
  return `Total message size exceeds the ${maxMiB} MiB request limit. Remove a file or send files in separate messages.`;
}

export function validateSubmissionPayloadSize(
  text: string,
  attachments: readonly Pick<DraftAttachment, 'kind' | 'name' | 'mimeType' | 'size'>[],
): string | undefined {
  if (estimateSubmissionRequestBytes(text, attachments) <= MESSAGE_REQUEST_MAX_BYTES) {
    return undefined;
  }
  return maxSubmissionSizeMessage();
}

export function prepareDraftAttachments(
  existing: readonly DraftAttachment[],
  files: readonly File[],
  draftText = '',
): { accepted: DraftAttachment[]; error?: string } {
  const accepted: DraftAttachment[] = [];
  const names = new Set(existing.map((item) => item.name));
  const errors: string[] = [];
  const maxMiB = Math.floor(ATTACHMENT_MAX_BYTES / (1024 * 1024));

  for (const file of files) {
    if (existing.length + accepted.length >= ATTACHMENT_MAX_COUNT) {
      errors.push(`Attach at most ${ATTACHMENT_MAX_COUNT} files per message.`);
      break;
    }
    const mimeType = resolveAttachmentMime(file);
    if (!mimeType) {
      errors.push(
        `Unsupported file "${file.name || 'attachment'}". Use PNG, JPEG, WebP, GIF, or PDF.`,
      );
      continue;
    }
    if (file.size === 0) {
      errors.push(`"${file.name || 'Attachment'}" is empty.`);
      continue;
    }
    if (file.size > ATTACHMENT_MAX_BYTES) {
      errors.push(`"${file.name || 'Attachment'}" exceeds the ${maxMiB} MiB size limit.`);
      continue;
    }

    const name = normalizeAttachmentName(file, mimeType, names);
    const kind = isImageMime(mimeType) ? 'image' : 'document';
    const combinedError = validateSubmissionPayloadSize(draftText, [
      ...existing,
      ...accepted,
      { kind, name, mimeType, size: file.size },
    ]);
    if (combinedError) {
      errors.push(combinedError);
      continue;
    }

    names.add(name);
    const previewUrl =
      kind === 'image' && typeof URL.createObjectURL === 'function'
        ? URL.createObjectURL(file)
        : undefined;

    accepted.push({
      id: uuid(),
      kind,
      name,
      mimeType,
      size: file.size,
      file,
      previewUrl,
    });
  }

  return { accepted, error: errors[0] };
}

export function revokeDraftAttachment(attachment: DraftAttachment) {
  if (attachment.previewUrl && typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(attachment.previewUrl);
  }
}

export function revokeSessionAttachments(session: Pick<Session, 'draftAttachments' | 'messages'>) {
  for (const attachment of session.draftAttachments ?? []) {
    revokeDraftAttachment(attachment);
  }
  if (typeof URL.revokeObjectURL !== 'function') {
    return;
  }
  for (const message of session.messages) {
    if (message.role !== 'user') {
      continue;
    }
    for (const attachment of message.attachments ?? []) {
      if (attachment.url?.startsWith('blob:')) {
        URL.revokeObjectURL(attachment.url);
      }
    }
  }
}

interface Base64Uint8Array extends Uint8Array {
  toBase64(): string;
}

function hasNativeToBase64(bytes: Uint8Array): bytes is Base64Uint8Array {
  return 'toBase64' in bytes && typeof bytes.toBase64 === 'function';
}

function readBlobAsBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener('load', () => {
      if (typeof reader.result !== 'string') {
        reject(new Error('Could not read attachment data.'));
        return;
      }
      const comma = reader.result.indexOf(',');
      resolve(comma >= 0 ? reader.result.slice(comma + 1) : reader.result);
    });
    reader.addEventListener('error', () => {
      reject(reader.error ?? new Error('Could not read attachment data.'));
    });
    reader.readAsDataURL(blob);
  });
}

function bytesToBase64Fallback(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, offset + chunkSize);
    parts.push(String.fromCharCode(...slice));
  }
  return btoa(parts.join(''));
}

async function encodeFileToBase64(file: Blob): Promise<string> {
  if ('toBase64' in Uint8Array.prototype) {
    const buffer = await file.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    if (hasNativeToBase64(bytes)) {
      return bytes.toBase64();
    }
    return bytesToBase64Fallback(bytes);
  }
  if (typeof FileReader !== 'undefined') {
    return await readBlobAsBase64(file);
  }
  const buffer = await file.arrayBuffer();
  return bytesToBase64Fallback(new Uint8Array(buffer));
}

export async function encodeDeliveredAttachments(
  attachments: readonly DraftAttachment[],
): Promise<DeliveredAttachment[]> {
  const encoded: DeliveredAttachment[] = [];
  for (const item of attachments) {
    if (!item.file) {
      throw new Error(`Attachment "${item.name}" is no longer available. Attach it again.`);
    }
    const data = await encodeFileToBase64(item.file);
    if (item.kind === 'image') {
      encoded.push({
        type: 'image',
        data,
        mimeType: item.mimeType,
        filename: item.name,
      });
    } else {
      encoded.push({
        type: 'document',
        data,
        mimeType: 'application/pdf',
        filename: item.name,
      });
    }
  }
  return encoded;
}
