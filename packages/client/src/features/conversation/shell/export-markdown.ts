import { type Message, type Session, sessionTitle } from '../contract.js';

function sanitizeFilename(title: string): string {
  const cleaned = title
    .toLowerCase()
    .replaceAll(/[^a-z0-9\u3131-\ud7a3_-]+/g, '-')
    .replaceAll(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 64);
  return `${cleaned || 'conversation'}.md`;
}

export function formatSessionMarkdown(session: Session, messages: readonly Message[]): string {
  const title = sessionTitle(session);
  const sections: string[] = [`# ${title}`];

  for (const message of messages) {
    if (message.role === 'user') {
      const body = message.text.trim();
      const attachments = message.attachments?.length
        ? message.attachments
            .map((item) => `- Attachment: ${item.filename ?? item.mediaType}`)
            .join('\n')
        : '';
      const content = [body, attachments].filter(Boolean).join('\n\n');
      if (content) {
        sections.push(`## User\n\n${content}`);
      }
    } else if (message.role === 'assistant') {
      const text = message.parts
        .flatMap((part) => (part.type === 'text' ? [part.text.trim()] : []))
        .filter(Boolean)
        .join('\n\n');
      if (text) {
        sections.push(`## Assistant\n\n${text}`);
      }
    }
  }

  return `${sections.join('\n\n---\n\n')}\n`;
}

export function downloadSessionMarkdown(session: Session, messages: readonly Message[]): void {
  const markdown = formatSessionMarkdown(session, messages);
  const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = sanitizeFilename(sessionTitle(session));
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
