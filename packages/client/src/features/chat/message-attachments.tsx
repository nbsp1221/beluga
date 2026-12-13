import {
  Attachment,
  AttachmentContent,
  AttachmentDescription,
  AttachmentMedia,
  AttachmentTitle,
  AttachmentTrigger,
} from '@workspace/ui/components/attachment';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@workspace/ui/components/dialog';
import { ExternalLink, FileText } from 'lucide-react';
import { useState } from 'react';
import { type MessageAttachment, formatAttachmentSize } from '../conversation/contract.js';

function isImageAttachment(attachment: MessageAttachment): boolean {
  return attachment.mediaType.startsWith('image/') && Boolean(attachment.url);
}

function attachmentLabel(attachment: MessageAttachment): string {
  if (attachment.filename) {
    return attachment.filename;
  }
  return attachment.mediaType === 'application/pdf' ? 'Attached PDF' : 'Attached image';
}

export function MessageAttachments({ attachments }: { attachments: readonly MessageAttachment[] }) {
  const [preview, setPreview] = useState<MessageAttachment | null>(null);
  const images = attachments.filter(isImageAttachment);
  const files = attachments.filter((item) => !isImageAttachment(item));

  return (
    <div className="flex max-w-full flex-col items-end gap-2 self-end pb-1.5 md:pb-0">
      {images.length > 0 && (
        <div className="flex max-w-full flex-wrap justify-end gap-2">
          {images.map((item) => {
            const label = attachmentLabel(item);
            return (
              <button
                key={item.id ?? item.url ?? `${label}:${item.mediaType}:${item.size ?? ''}`}
                type="button"
                aria-label={`View image: ${label}`}
                className="group relative overflow-hidden rounded-xl border border-border bg-card transition-colors hover:border-ring/60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                onClick={() => setPreview(item)}
              >
                <img
                  src={item.url}
                  alt={label}
                  loading="lazy"
                  className="block max-h-48 max-w-64 object-cover"
                />
              </button>
            );
          })}
        </div>
      )}
      {files.length > 0 && (
        <div className="flex max-w-full flex-wrap justify-end gap-2">
          {files.map((item) => {
            const label = attachmentLabel(item);
            const size = formatAttachmentSize(item.size);
            return (
              <Attachment
                key={item.id ?? item.url ?? `${label}:${item.mediaType}:${item.size ?? ''}`}
                size="sm"
                className="max-w-72"
                aria-label={`Attached file: ${label}`}
              >
                <AttachmentMedia variant="icon">
                  <FileText aria-hidden="true" />
                </AttachmentMedia>
                <AttachmentContent>
                  <AttachmentTitle>{label}</AttachmentTitle>
                  <AttachmentDescription>{size ?? item.mediaType}</AttachmentDescription>
                </AttachmentContent>
                {item.url && (
                  <AttachmentTrigger
                    render={
                      <a
                        href={item.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        aria-label={`Open ${label}`}
                      />
                    }
                  />
                )}
              </Attachment>
            );
          })}
        </div>
      )}
      <Dialog
        open={preview !== null}
        onOpenChange={(open) => {
          if (!open) {
            setPreview(null);
          }
        }}
      >
        <DialogContent className="sm:max-w-3xl">
          {preview && (
            <>
              <DialogHeader className="pr-8">
                <DialogTitle className="truncate">{attachmentLabel(preview)}</DialogTitle>
                <DialogDescription className="flex flex-wrap items-center gap-3">
                  <span>
                    {[preview.mediaType, formatAttachmentSize(preview.size)]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                  {preview.url && (
                    <a
                      href={preview.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 underline underline-offset-3 hover:text-foreground"
                    >
                      Open original
                      <ExternalLink className="size-3" aria-hidden="true" />
                    </a>
                  )}
                </DialogDescription>
              </DialogHeader>
              {preview.url && (
                <div className="flex items-center justify-center overflow-hidden rounded-lg bg-muted/40">
                  <img
                    src={preview.url}
                    alt={attachmentLabel(preview)}
                    className="max-h-[75dvh] w-auto max-w-full object-contain"
                  />
                </div>
              )}
            </>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
