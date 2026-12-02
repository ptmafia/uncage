import { Plus } from 'lucide-react';
import { useRef, type JSX } from 'react';
import { useUi } from '../../context.js';

/**
 * "+" button opening the file picker (multiple files; `accept` narrows it, e.g. `image/*` for an
 * image-only runtime). Disabled with `reason` (shown as its tooltip and accessible description)
 * when the runtime takes no attachments.
 */
export function AttachButton({
  accept,
  disabled = false,
  reason,
  reasonId,
  onFiles,
}: {
  accept: string;
  disabled?: boolean;
  reason?: string;
  reasonId?: string;
  onFiles(files: File[]): void;
}): JSX.Element {
  const { t } = useUi();
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <button
        type="button"
        className="uc-btn uc-btn-ghost uc-tool uc-tool-icon"
        aria-label={t.attach}
        title={reason ?? t.attach}
        disabled={disabled}
        {...(reason && reasonId ? { 'aria-describedby': reasonId } : {})}
        onClick={() => input.current?.click()}
      >
        <Plus aria-hidden />
      </button>
      {reason && reasonId && (
        <span id={reasonId} className="uc-sr-only">
          {reason}
        </span>
      )}
      <input
        ref={input}
        type="file"
        className="uc-file-input"
        aria-label={t.attach}
        tabIndex={-1}
        multiple
        accept={accept}
        disabled={disabled}
        hidden
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          // Reset so picking the same file again fires change.
          e.target.value = '';
          if (files.length > 0) onFiles(files);
        }}
      />
    </>
  );
}
