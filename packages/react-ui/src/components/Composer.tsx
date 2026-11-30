import { useSession, useStoreSelector } from '@uncage/react';
import { useSpeechInput } from '@uncage/react/web';
import { MAX_RUN_ATTACHMENTS, type RuntimeCapabilities } from '@uncage/protocol';
import { ArrowUp, Square, WifiOff, X } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useRef, useState, type ClipboardEvent, type DragEvent, type JSX, type KeyboardEvent } from 'react';
import { useChatController, useRuntimeInfo, useTarget, useUi } from '../context.js';
import { errorText, formatBytes, type Strings } from '../i18n.js';
import { AttachmentList } from './AttachmentList.js';
import { AttachButton } from './composer/AttachButton.js';
import { EffortMenu } from './composer/EffortMenu.js';
import { MicButton } from './composer/MicButton.js';
import { ModelMenu } from './composer/ModelMenu.js';
import { useComposerModel } from './composer/model.js';
import { PermissionMenu } from './composer/PermissionMenu.js';
import { RunningChip } from './RunningChip.js';

/** localStorage key: the speech privacy note was shown once. */
const SPEECH_NOTICE_KEY = 'uncage.speechNoticeShown';

type AttachCaps = RuntimeCapabilities['attachments'];

/** Why a picked file is refused before upload (the hub still enforces its own limit). */
interface Rejection {
  name: string;
  reason: 'type' | 'size' | 'count';
}

/** The caption for a refused file, with the limit that applied to it. */
function rejectionText(t: Strings, r: Rejection, caps: AttachCaps | undefined): string {
  if (r.reason === 'type') return t.rejectedType(r.name);
  if (r.reason === 'count') return t.rejectedCount(r.name, MAX_RUN_ATTACHMENTS);
  return t.rejectedSize(r.name, formatBytes(caps?.maxBytes ?? 0, { whole: true }));
}

const isImage = (f: File) => f.type.startsWith('image/');

/** Splits picked files into what the runtime takes and what it refuses (type, size, count). */
function screenFiles(files: File[], caps: AttachCaps | undefined, already: number): { ok: File[]; rejected: Rejection[] } {
  const ok: File[] = [];
  const rejected: Rejection[] = [];
  for (const f of files) {
    if (caps && !(isImage(f) ? caps.images || caps.files : caps.files)) rejected.push({ name: f.name, reason: 'type' });
    else if (caps && caps.maxBytes > 0 && f.size > caps.maxBytes) rejected.push({ name: f.name, reason: 'size' });
    else if (already + ok.length >= MAX_RUN_ATTACHMENTS) rejected.push({ name: f.name, reason: 'count' });
    else ok.push(f);
  }
  return { ok, rejected };
}

const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files');

function readNoticeShown(): boolean {
  try {
    return localStorage.getItem(SPEECH_NOTICE_KEY) === '1';
  } catch {
    return true;
  }
}

/**
 * Claude Code–style prompt box pinned under the conversation: a running-sessions chip above it;
 * the textarea, pending attachments and a toolbar (attach, model, effort, permission tier; run
 * indicator, dictation, Send/Stop) inside it. Enter sends, Shift+Enter inserts a newline, Enter
 * while an IME is composing is ignored. Files attach via the picker, drag-and-drop or paste, as far
 * as the runtime takes them (attach is disabled with the reason when it takes none). Disabled, with
 * the reason, while the computer is offline, the runtime is unavailable, or the session is starting.
 */
export function Composer(): JSX.Element {
  const { t, locale } = useUi();
  const controller = useChatController();
  const target = useTarget();
  const m = useComposerModel();
  const { machine, runtime, reported, name } = useRuntimeInfo(target.machineId, target.runtimeId);
  const machinesLoaded = useStoreSelector((s) => s.machinesLoaded);
  const noMachine = useStoreSelector((s) => s.machinesLoaded && s.machines.length === 0);
  const { activeRun, lastWarning } = useSession(target.sessionId);
  const ref = useRef<HTMLTextAreaElement>(null);
  const attachReasonId = useId();

  // The textarea's own copy of the text: the store notifies on a microtask, and a controlled
  // input that lags its own keystrokes loses the caret position and IME composition. Changes from
  // elsewhere (cleared after a send, another session, a restored draft) are taken over.
  const [text, setLocalText] = useState(m.text);
  const pushed = useRef(m.text);
  useEffect(() => {
    if (m.text === pushed.current) return;
    pushed.current = m.text;
    setLocalText(m.text);
  }, [m.text]);
  const setText = (v: string) => {
    pushed.current = v;
    setLocalText(v);
    m.setText(v);
  };

  const status = target.session?.status;
  const starting = m.mode === 'session' && status === 'pending';
  // The conversation already says what happens to a first send that has not gone out.
  const startShown = controller.sessionStart !== undefined && controller.sessionStart.sessionId === target.sessionId;
  const sessionFailed = m.mode === 'session' && status === 'failed';
  const machineOffline = machine !== undefined && !machine.online;
  // Reported runtimes that do not list this one: it is gone from the computer.
  const missing = reported && target.runtimeId !== undefined && runtime === undefined;
  const unavailable = runtime !== undefined && !runtime.available;
  const hint = noMachine
    ? t.noComputer
    : sessionFailed && !startShown
      ? t.sessionFailed
      : starting && !startShown
        ? t.sessionStarting(machine?.name ?? t.machineLabel)
        : !machineOffline && unavailable
          ? [runtime.reason ?? t.runtimeUnavailable(name), runtime.hint].filter(Boolean).join(' ')
          : !machineOffline && missing && machinesLoaded
            ? t.runtimeMissing(name)
            : m.mode === 'draft' && m.sending
              ? t.sessionCreating
              : undefined;
  const noTarget = m.mode === 'draft' && (target.machineId === undefined || target.runtimeId === undefined);
  const disabled = noMachine || noTarget || machineOffline || unavailable || missing || starting || sessionFailed || (m.mode === 'draft' && m.sending);
  const canSend = !disabled && !m.active && !m.sending && !m.uploadsBlocking && text.trim().length > 0;

  const attachCaps = runtime?.capabilities?.attachments;
  // Unknown (older agent): attachments are offered; the hub and agent decide.
  const takesFiles = attachCaps === undefined || attachCaps.images || attachCaps.files;
  const attachReason = takesFiles ? undefined : t.attachUnsupported(name);
  const attachDisabled = disabled || m.sending || !takesFiles;
  const accept = attachCaps && attachCaps.images && !attachCaps.files ? 'image/*' : '';

  // ---- dictation: interim text previews after `base` (the text so far, finals included); a final
  // result is appended to `base`. `preview` is the interim suffix currently shown after `base`.
  const dictation = useRef<{ base: string; preview: string } | null>(null);
  const join = (base: string, chunk: string) =>
    base === '' || /\s$/.test(base) || /^\s/.test(chunk) || locale === 'zh-CN' ? base + chunk : `${base} ${chunk}`;
  const speech = useSpeechInput({
    lang: locale === 'zh-CN' ? 'zh-CN' : 'en-US',
    onText(chunk, final) {
      const d = dictation.current;
      if (!d) return;
      const next = join(d.base, chunk);
      if (final) {
        d.base = next;
        d.preview = '';
      } else d.preview = next.slice(d.base.length);
      setText(next);
    },
  });
  useEffect(() => {
    if (!speech.listening) dictation.current = null;
  }, [speech.listening]);
  const [notice, setNotice] = useState(false);
  const toggleMic = () => {
    if (speech.listening) {
      speech.stop();
      return;
    }
    if (!readNoticeShown()) {
      setNotice(true);
      try {
        localStorage.setItem(SPEECH_NOTICE_KEY, '1');
      } catch {
        // Storage unavailable: the note simply shows again next time.
      }
    }
    dictation.current = { base: text, preview: '' };
    speech.start();
    ref.current?.focus();
  };

  // ---- refused files: shown until dismissed, replaced by the next add.
  const [rejections, setRejections] = useState<Rejection[]>([]);
  const addFiles = (files: File[]) => {
    if (attachDisabled || files.length === 0) return;
    const { ok, rejected } = screenFiles(files, attachCaps, m.attachments.length);
    setRejections(rejected);
    if (ok.length > 0) m.addFiles(ok);
  };

  // ---- drag and drop over the box
  const dragDepth = useRef(0);
  const [dragging, setDragging] = useState(false);
  const onDragEnter = (e: DragEvent<HTMLDivElement>) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth.current++;
    if (!attachDisabled) setDragging(true);
  };
  const onDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (!hasFiles(e)) return;
    // Always handled, so a refused drop never makes the browser open the file.
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = attachDisabled ? 'none' : 'copy';
  };
  const onDragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (!hasFiles(e)) return;
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragging(false);
  };
  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth.current = 0;
    setDragging(false);
    addFiles(Array.from(e.dataTransfer?.files ?? []));
  };

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(e.clipboardData?.files ?? []);
    // Clipboards with text (e.g. from an office app, or a copied file's name) paste the text.
    const hasText = Array.from(e.clipboardData?.types ?? []).includes('text/plain');
    if (files.length === 0 || hasText || attachDisabled) return;
    // Pasted files without text (e.g. a screenshot) become attachments.
    e.preventDefault();
    addFiles(files);
  };

  // ---- setting_reset: shown for the run it was raised at, until the next run starts.
  const settingReset = lastWarning?.code === 'setting_reset' && lastWarning.runId !== undefined && lastWarning.runId === activeRun?.id;

  // Auto-grow: reset, then fit the content (CSS caps it at 40vh and scrolls beyond).
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [text]);

  // The store clears the text only once the run started; a failed or refused send keeps it.
  const submit = async () => {
    if (!canSend) return;
    if (speech.listening) speech.stop();
    dictation.current = null;
    if (await m.send()) {
      setRejections([]);
      setNotice(false);
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== 'Enter' || e.shiftKey) return;
    // IME candidate confirmation (keyCode 229 covers Safari, which reports isComposing late).
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    void submit();
  };

  const captions: { key: string; tone: 'err' | 'muted'; text: string; onDismiss?: () => void }[] = [
    ...rejections.map((r, i) => ({
      key: `rej-${i}`,
      tone: 'err' as const,
      text: rejectionText(t, r, attachCaps),
      onDismiss: () => setRejections([]),
    })),
    ...m.attachments.flatMap((a) =>
      a.status === 'error' && a.error ? [{ key: `upl-${a.localId}`, tone: 'err' as const, text: t.uploadFailedReason(a.name, errorText(t, a.error).message) }] : [],
    ),
    ...(m.error ? [{ key: 'send', tone: 'err' as const, text: errorText(t, m.error).message }] : []),
    ...(speech.error && speech.error !== 'aborted' ? [{ key: 'mic', tone: 'err' as const, text: t.micError(speech.error) }] : []),
    ...(notice ? [{ key: 'notice', tone: 'muted' as const, text: t.speechNotice, onDismiss: () => setNotice(false) }] : []),
    ...(settingReset ? [{ key: 'reset', tone: 'muted' as const, text: t.settingReset }] : []),
  ];

  return (
    <div className="uc-composer-wrap">
      {machineOffline && (
        <div className="uc-banner uc-machine-offline" data-tone="warn" role="status">
          <WifiOff aria-hidden />
          <span className="uc-banner-text">{t.computerOffline}</span>
        </div>
      )}
      {hint && (
        <p className="uc-composer-hint" role="note">
          {hint}
        </p>
      )}
      <div className="uc-composer-chips">
        <RunningChip onSelect={controller.openSession} />
      </div>
      <div
        className="uc-composer"
        data-disabled={disabled || undefined}
        data-dragging={dragging || undefined}
        onDragEnter={onDragEnter}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
      >
        <textarea
          ref={ref}
          className="uc-composer-input"
          rows={1}
          value={text}
          disabled={disabled}
          aria-label={t.composerLabel}
          placeholder={t.placeholder(name, takesFiles)}
          onChange={(e) => {
            const value = e.target.value;
            setText(value);
            const d = dictation.current;
            if (!d) return;
            // An edit that leaves the interim preview at the end keeps dictating with the preview
            // excluded from the base; any other edit ends dictation, so later results can never
            // repeat text already in the box.
            if (d.preview === '' || value.endsWith(d.preview)) d.base = value.slice(0, value.length - d.preview.length);
            else {
              dictation.current = null;
              speech.stop();
            }
          }}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
        />
        <AttachmentList items={m.attachments} disabled={disabled || m.sending} onRemove={m.removeAttachment} />
        <div className="uc-composer-bar">
          <div className="uc-composer-tools">
            <AttachButton
              accept={accept}
              disabled={attachDisabled}
              {...(attachReason ? { reason: attachReason, reasonId: attachReasonId } : {})}
              onFiles={addFiles}
            />
            <ModelMenu model={m} disabled={disabled} />
            <EffortMenu model={m} disabled={disabled} />
            <PermissionMenu model={m} disabled={disabled} permissions={runtime?.capabilities?.permissions} />
          </div>
          <div className="uc-composer-actions">
            {m.active && (
              <span className="uc-composer-running" title={t.runActive} aria-hidden>
                <span className="uc-spinner" />
              </span>
            )}
            <MicButton supported={speech.supported} listening={speech.listening} disabled={disabled} onToggle={toggleMic} />
            {m.active ? (
              <button type="button" className="uc-btn uc-btn-icon uc-round uc-stop" aria-label={t.stop} onClick={() => void m.stop()}>
                <Square className="uc-icon-stop" aria-hidden />
              </button>
            ) : (
              <button
                type="button"
                className="uc-btn uc-btn-primary uc-btn-icon uc-round uc-send"
                aria-label={t.send}
                disabled={!canSend}
                onClick={() => void submit()}
              >
                <ArrowUp aria-hidden />
              </button>
            )}
          </div>
        </div>
        {dragging && (
          <div className="uc-drop-overlay" aria-hidden>
            {t.dropToAttach}
          </div>
        )}
      </div>
      {captions.length > 0 && (
        <div className="uc-composer-captions" role="status">
          {captions.map((c) => (
            <p key={c.key} className="uc-composer-caption" data-tone={c.tone}>
              <span>{c.text}</span>
              {c.onDismiss && (
                <button type="button" className="uc-caption-dismiss" aria-label={t.dismiss} onClick={c.onDismiss}>
                  <X aria-hidden />
                </button>
              )}
            </p>
          ))}
        </div>
      )}
    </div>
  );
}
