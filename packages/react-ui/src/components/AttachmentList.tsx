import { FileText, Image as ImageIcon, X } from 'lucide-react';
import type { JSX } from 'react';
import { useUi } from '../context.js';
import { errorText, formatBytes } from '../i18n.js';
import type { ComposerAttachmentView } from './composer/model.js';

function Chip({ item, disabled, onRemove }: { item: ComposerAttachmentView; disabled: boolean; onRemove(id: string): void }): JSX.Element {
  const { t } = useUi();
  const uploading = item.status === 'uploading';
  const failed = item.status === 'error';
  const size = item.size !== undefined ? formatBytes(item.size) : undefined;
  const status = failed ? t.uploadFailed : uploading ? t.uploading : undefined;
  return (
    <li
      className="uc-attachment"
      data-status={item.status}
      aria-label={[item.name, size, status].filter(Boolean).join(', ')}
      {...(item.error ? { title: errorText(t, item.error).message } : {})}
    >
      <span className="uc-attachment-thumb" aria-hidden>
        {item.previewUri ? <img src={item.previewUri} alt="" /> : item.image ? <ImageIcon /> : <FileText />}
        {uploading && (
          <span className="uc-attachment-busy">
            <span className="uc-spinner" />
          </span>
        )}
      </span>
      <span className="uc-attachment-text">
        <span className="uc-attachment-name">{item.name}</span>
        <span className="uc-attachment-meta">{failed ? t.uploadFailed : uploading ? t.uploading : (size ?? '')}</span>
      </span>
      <button type="button" className="uc-attachment-remove" aria-label={t.removeAttachment(item.name)} disabled={disabled} onClick={() => onRemove(item.localId)}>
        <X aria-hidden />
      </button>
    </li>
  );
}

/**
 * The composer's pending attachments: image thumbnails (40px) or a file icon, name and size, a
 * spinner while uploading, a red border when the upload failed, × to remove.
 */
export function AttachmentList({
  items,
  disabled = false,
  onRemove,
}: {
  items: ComposerAttachmentView[];
  disabled?: boolean;
  onRemove(localId: string): void;
}): JSX.Element | null {
  const { t } = useUi();
  if (items.length === 0) return null;
  return (
    <ul className="uc-attachments" aria-label={t.attachmentsLabel}>
      {items.map((item) => (
        <Chip key={item.localId} item={item} disabled={disabled} onRemove={onRemove} />
      ))}
    </ul>
  );
}
