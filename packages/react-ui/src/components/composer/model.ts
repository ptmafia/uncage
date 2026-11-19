import { useComposer, useStoreSelector, useUncageStore, type RunPermission, type UncageClientError } from '@uncage/react';
import { RUN_PERMISSIONS } from '@uncage/protocol';
import { useEffect, useMemo } from 'react';
import { useChatController, useRuntimeInfo, useTarget } from '../../context.js';

/** One attachment as the composer shows it. */
export interface ComposerAttachmentView {
  localId: string;
  name: string;
  /** Known once uploaded (or for a file waiting for the new session). */
  size?: number;
  previewUri?: string;
  image: boolean;
  status: 'queued' | 'uploading' | 'ready' | 'error';
  error?: UncageClientError;
}

/**
 * The composer's state for the open session (`useComposer`) or for a session not created yet (the
 * chat's `NewSessionDraft`), in one shape, so the same prompt box serves both.
 */
export interface ComposerModel {
  mode: 'session' | 'draft';
  text: string;
  setText(text: string): void;
  attachments: ComposerAttachmentView[];
  addFiles(files: File[]): void;
  removeAttachment(localId: string): void;
  model?: string;
  effort?: string;
  permission: RunPermission;
  models: Array<{ id: string; label: string; description?: string }>;
  efforts: string[];
  permissions: RunPermission[];
  setModel(model: string | null): void;
  setEffort(effort: string | null): void;
  setPermission(p: RunPermission): void;
  send(): Promise<boolean>;
  stop(): Promise<boolean>;
  /** A run of the open session is queued or running. */
  active: boolean;
  /** A send (or the new session's creation) is in progress. */
  sending: boolean;
  /** An upload is running or failed: nothing can be sent yet. */
  uploadsBlocking: boolean;
  error?: UncageClientError;
}

const NO_MODELS: ComposerModel['models'] = [];
const NO_EFFORTS: string[] = [];

/** Permission tiers up to the site's `maxPermission` (all three until the site is known). */
function tiersUpTo(max: RunPermission | undefined): RunPermission[] {
  return max ? RUN_PERMISSIONS.slice(0, RUN_PERMISSIONS.indexOf(max) + 1) : [...RUN_PERMISSIONS];
}

export function useComposerModel(): ComposerModel {
  const store = useUncageStore();
  const { newDraft } = useChatController();
  const target = useTarget();
  const composer = useComposer(target.sessionId);
  const { runtime } = useRuntimeInfo(target.machineId, target.runtimeId);
  const maxPermission = useStoreSelector((s) => s.site?.manifest.maxPermission);
  const siteKnown = useStoreSelector((s) => s.site !== undefined);

  // A new session's composer needs the site's tier cap too (useComposer loads it for a session).
  useEffect(() => {
    if (!target.sessionId && !siteKnown) void store.actions.loadSite();
  }, [store, target.sessionId, siteKnown]);

  return useMemo<ComposerModel>(() => {
    if (target.sessionId || !newDraft) {
      return {
        mode: 'session',
        text: composer.draft,
        setText: composer.setDraft,
        attachments: composer.attachments.map((a) => ({
          localId: a.localId,
          name: a.name,
          ...(a.file ? { size: a.file.bytes } : {}),
          ...(a.previewUri ? { previewUri: a.previewUri } : {}),
          image: a.previewUri !== undefined || (a.file?.mediaType.startsWith('image/') ?? false),
          status: a.status,
          ...(a.error ? { error: a.error } : {}),
        })),
        addFiles: (files) => void composer.addFiles(files),
        removeAttachment: composer.removeAttachment,
        ...(composer.model !== undefined ? { model: composer.model } : {}),
        ...(composer.effort !== undefined ? { effort: composer.effort } : {}),
        permission: composer.permission,
        models: composer.models,
        efforts: composer.efforts,
        permissions: composer.permissions,
        setModel: (m) => void composer.setModel(m),
        setEffort: (e) => void composer.setEffort(e),
        setPermission: composer.setPermission,
        send: composer.send,
        stop: composer.stop,
        active: composer.canStop,
        sending: composer.sending,
        uploadsBlocking: composer.uploading || composer.attachments.some((a) => a.status === 'error'),
        ...(composer.error ? { error: composer.error } : {}),
      };
    }
    const permissions = tiersUpTo(maxPermission);
    const fallback: RunPermission = permissions.includes('write') ? 'write' : permissions[permissions.length - 1]!;
    const d = newDraft;
    const caps = runtime?.capabilities;
    return {
      mode: 'draft',
      text: d.text,
      setText: d.setText,
      attachments: d.files.map((f) => ({
        localId: f.localId,
        name: f.file.name,
        size: f.file.size,
        ...(f.previewUri ? { previewUri: f.previewUri } : {}),
        image: f.file.type.startsWith('image/'),
        status: 'queued' as const,
      })),
      addFiles: d.addFiles,
      removeAttachment: d.removeFile,
      ...(d.model !== undefined ? { model: d.model } : {}),
      ...(d.effort !== undefined ? { effort: d.effort } : {}),
      permission: d.permission && permissions.includes(d.permission) ? d.permission : fallback,
      models: caps?.models ?? NO_MODELS,
      efforts: caps?.efforts ?? NO_EFFORTS,
      permissions,
      setModel: d.setModel,
      setEffort: d.setEffort,
      setPermission: d.setPermission,
      send: () => d.commit(),
      stop: async () => false,
      active: false,
      sending: d.committing,
      uploadsBlocking: false,
    };
  }, [target.sessionId, newDraft, composer, runtime, maxPermission]);
}
