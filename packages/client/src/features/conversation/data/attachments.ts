import type { DeliveredAttachment } from '@flue/sdk';
import {
  ATTACHMENT_DOCUMENT_MIME_TYPES,
  ATTACHMENT_IMAGE_MIME_TYPES,
  ATTACHMENT_MAX_BYTES,
  ATTACHMENT_MAX_COUNT,
  type AttachmentDocumentMimeType,
  type AttachmentImageMimeType,
  type AttachmentMimeType,
} from '@workspace/protocol/host';
import { v4 as uuid } from 'uuid';
import { type DraftAttachment, formatAttachmentSize } from '../contract.js';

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

export function prepareDraftAttachments(
  existing: readonly DraftAttachment[],
  files: readonly File[],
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
    names.add(name);
    const kind = isImageMime(mimeType) ? 'image' : 'document';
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

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, offset + chunkSize);
    let chunk = '';
    for (const byte of slice) {
      chunk += String.fromCharCode(byte);
    }
    binary += chunk;
  }
  return btoa(binary);
}

export async function encodeDeliveredAttachments(
  attachments: readonly DraftAttachment[],
): Promise<DeliveredAttachment[]> {
  const encoded: DeliveredAttachment[] = [];
  for (const item of attachments) {
    if (!item.file) {
      throw new Error(`Attachment "${item.name}" is no longer available. Attach it again.`);
    }
    const buffer = await item.file.arrayBuffer();
    const data = bytesToBase64(new Uint8Array(buffer));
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
