import { useUncageStore, type AttachmentRef, type UserMessageItem } from '@uncage/react';
import { FileText } from 'lucide-react';
import type { JSX } from 'react';
import { useUi } from '../context.js';
import { formatBytes } from '../i18n.js';
import { FullFile } from './FullFile.js';

/** An image sent with the prompt: a thumbnail that opens the full image in a new tab. */
function ImageThumb({ attachment }: { attachment: AttachmentRef }): JSX.Element {
  const { t } = useUi();
  const url = useUncageStore().client.fileUrl(attachment.fileId, { inline: true });
  return (
    <a className="uc-user-thumb" href={url} target="_blank" rel="noopener noreferrer" title={t.openImage(attachment.name)}>
      <img src={url} alt={attachment.name} loading="lazy" />
    </a>
  );
}

/** The user's prompt: a right-aligned bubble, plain text (never Markdown), with its attachments. */
export function UserMessage({ message }: { message: UserMessageItem }): JSX.Element {
  const client = useUncageStore().client;
  const attachments = message.attachments ?? [];
  const images = attachments.filter((a) => a.mediaType.startsWith('image/'));
  const files = attachments.filter((a) => !a.mediaType.startsWith('image/'));
  return (
    <div className="uc-user">
      {attachments.length > 0 && (
        <div className="uc-user-attachments">
          {images.map((a) => (
            <ImageThumb key={a.fileId} attachment={a} />
          ))}
          {files.map((a) => (
            <a key={a.fileId} className="uc-file-chip" href={client.fileUrl(a.fileId)} download={a.name}>
              <FileText aria-hidden />
              <span className="uc-file-chip-name">{a.name}</span>
              <span className="uc-file-chip-size">{formatBytes(a.bytes)}</span>
            </a>
          ))}
        </div>
      )}
      <div className="uc-user-bubble">{message.text}</div>
      <FullFile item={message} fields={['text']} className="uc-step-file uc-message-file" />
    </div>
  );
}
