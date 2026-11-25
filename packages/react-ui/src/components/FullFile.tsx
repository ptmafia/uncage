import { useUncageStore, type SessionItem } from '@uncage/react';
import { Download } from 'lucide-react';
import type { JSX } from 'react';
import { useUi } from '../context.js';
import { formatBytes } from '../i18n.js';

/**
 * "Full output (3.0 MB)": a download link for the whole value of a field the agent spilled to a file
 * (the item itself holds only a preview). Renders nothing unless one of `fields` was spilled.
 */
export function FullFile({ item, fields, className }: { item: SessionItem; fields: readonly string[]; className: string }): JSX.Element | null {
  const { t } = useUi();
  const client = useUncageStore().client;
  const file = item.spilled?.find((s) => fields.includes(s.field))?.file;
  if (!file) return null;
  return (
    <a className={className} href={client.fileUrl(file.fileId)} download={file.name}>
      <Download aria-hidden />
      {t.fullOutput(formatBytes(file.bytes))}
    </a>
  );
}
