/**
 * One chat: the streamed timeline (user messages with their photos, assistant text, tool steps,
 * approval cards with Allow once / Deny) and the composer with model / effort / permission pickers,
 * photo attachments, Send and Stop. Everything goes through `@uncage/react` 1.0 hooks
 * (`useSession`, `useComposer`, `useApprovals`); images load with the app token as a header.
 */
import type { ApprovalItem, AttachmentRef, MachineView, RunPermission, SessionItem, ToolItem } from '@uncage/react';
import { useApprovals, useComposer, useMachines, useSession, useSessions, useUncageError, useUncageStore } from '@uncage/react';
import * as ImagePicker from 'expo-image-picker';
import { Stack, useLocalSearchParams } from 'expo-router';
import { useHeaderHeight } from 'expo-router/react-navigation';
import { useEffect, useRef, useState, type JSX } from 'react';
import { ActivityIndicator, Alert, FlatList, Image, KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Banner, Button, Chip, PickerSheet, type PickerOption } from '../../components/ui';
import { useAuth } from '../../lib/app';
import { assetToRef } from '../../lib/attachments';
import { sanitizeId } from '../../lib/links';
import { useTheme } from '../../lib/theme';
import { bearerHeaders } from '../../lib/uncage';

const EFFORT_LABEL: Record<string, string> = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' };
const PERMISSION_LABEL: Record<string, string> = { read: 'Read only', write: 'Edit files', grant: 'Full access' };

/** The current access token for `<Image source={{ headers }}>` (the hub checks it like any request). */
function useBearer(): Record<string, string> | undefined {
  const { accessToken } = useAuth();
  const [headers, setHeaders] = useState<Record<string, string>>();
  useEffect(() => {
    let cancelled = false;
    void accessToken().then((t) => !cancelled && setHeaders(bearerHeaders(t)));
    return () => {
      cancelled = true;
    };
  }, [accessToken]);
  return headers;
}

function AttachmentView({ file }: { file: AttachmentRef }): JSX.Element {
  const store = useUncageStore();
  const headers = useBearer();
  const t = useTheme();
  if (!file.mediaType.startsWith('image/')) {
    return <Text style={{ color: t.muted, fontSize: 12 }}>📎 {file.name}</Text>;
  }
  return headers ? (
    <Image
      source={{ uri: store.client.fileUrl(file.fileId, { inline: true }), headers }}
      style={[styles.thumb, { backgroundColor: t.border }]}
      accessibilityLabel={file.name}
      resizeMode="cover"
    />
  ) : (
    <View style={[styles.thumb, { backgroundColor: t.border }]} />
  );
}

function ToolRow({ tool }: { tool: ToolItem }): JSX.Element {
  const t = useTheme();
  const [open, setOpen] = useState(false);
  const icon = tool.status === 'completed' ? '✓' : tool.status === 'declined' ? '⊘' : '✕';
  const color = tool.status === 'completed' ? t.success : t.danger;
  const detail = tool.error ?? tool.output;
  const full = tool.spilled?.find((s) => s.field === 'output' || s.field === 'error')?.file;
  return (
    <Pressable onPress={() => detail && setOpen((o) => !o)} accessibilityRole="button" style={styles.toolRow}>
      <View style={{ flexDirection: 'row', gap: 8, alignItems: 'center' }}>
        {tool.status === 'running' ? <ActivityIndicator size="small" /> : <Text style={{ color, width: 14 }}>{icon}</Text>}
        <Text style={{ color: t.muted, fontSize: 13, flex: 1 }} numberOfLines={open ? undefined : 1}>
          {tool.title || tool.name}
        </Text>
      </View>
      {open && detail ? (
        <Text style={[styles.mono, { color: t.text, backgroundColor: t.bg, borderColor: t.border }]} selectable>
          {detail.length > 4000 ? `${detail.slice(0, 4000)}\n…` : detail}
        </Text>
      ) : null}
      {open && full ? (
        <Text style={{ color: t.muted, fontSize: 12, marginTop: 4 }}>The full output is a file ({Math.round(full.bytes / 1024)} KB): open this chat on the website to download it.</Text>
      ) : null}
    </Pressable>
  );
}

const approvalTarget = (detail: unknown): string | undefined => {
  if (!detail || typeof detail !== 'object') return undefined;
  const d = detail as Record<string, unknown>;
  for (const k of ['command', 'path', 'host', 'url']) if (typeof d[k] === 'string') return d[k] as string;
  return undefined;
};
const approvalDescription = (detail: unknown): string | undefined =>
  detail && typeof detail === 'object' && typeof (detail as { description?: unknown }).description === 'string' ? (detail as { description: string }).description : undefined;

function ApprovalCard({ approval, sessionId }: { approval: ApprovalItem; sessionId: string }): JSX.Element {
  const t = useTheme();
  const { decide, deciding } = useApprovals(sessionId);
  const sending = deciding[approval.id];
  const target = approvalTarget(approval.detail);
  const description = approvalDescription(approval.detail);
  if (approval.state !== 'pending') {
    const text = approval.state === 'allow' ? 'Allowed' : approval.state === 'deny' ? 'Denied' : approval.state === 'expired' ? 'Approval expired' : `Closed (${approval.state})`;
    return (
      <Text style={{ color: approval.state === 'allow' ? t.success : t.muted, marginVertical: 4, fontSize: 13 }}>
        {text} — {approval.title}
      </Text>
    );
  }
  return (
    <View style={[styles.approval, { borderColor: t.warning, backgroundColor: t.surface }]}>
      <Text style={{ color: t.text, fontWeight: '700', fontSize: 15 }}>{approval.title}</Text>
      {description ? <Text style={{ color: t.muted, fontSize: 13, marginTop: 4 }}>{description}</Text> : null}
      {target ? (
        <Text style={[styles.mono, { color: t.text, backgroundColor: t.bg, borderColor: t.border }]} selectable numberOfLines={8}>
          {target}
        </Text>
      ) : null}
      <View style={{ flexDirection: 'row', gap: 10, marginTop: 10 }}>
        <Button title="Allow once" onPress={() => void decide(approval.id, 'allow')} busy={sending === 'allow'} disabled={!!sending} style={{ flex: 1 }} />
        <Button title="Deny" kind="secondary" onPress={() => void decide(approval.id, 'deny')} busy={sending === 'deny'} disabled={!!sending} style={{ flex: 1 }} />
      </View>
    </View>
  );
}

function Item({ item, sessionId }: { item: SessionItem; sessionId: string }): JSX.Element | null {
  const t = useTheme();
  switch (item.kind) {
    case 'user':
      return (
        <View style={{ alignItems: 'flex-end', marginVertical: 4 }}>
          {item.attachments && item.attachments.length > 0 && (
            <View style={styles.thumbRow}>
              {item.attachments.map((a) => (
                <AttachmentView key={a.fileId} file={a} />
              ))}
            </View>
          )}
          {item.text ? (
            <View style={[styles.userBubble, { backgroundColor: t.userBubble }]}>
              <Text style={{ color: t.text, fontSize: 15 }} selectable>
                {item.text}
              </Text>
            </View>
          ) : null}
        </View>
      );
    case 'assistant': {
      const full = item.spilled?.find((s) => s.field === 'text')?.file;
      return (
        <View style={{ marginVertical: 6 }}>
          <Text style={{ color: t.text, fontSize: 15, lineHeight: 22 }} selectable>
            {item.text}
            {item.streaming ? ' ▍' : ''}
          </Text>
          {full ? (
            <Text style={{ color: t.muted, fontSize: 12, marginTop: 4 }}>
              This answer is longer than shown; the full text is a file ({Math.round(full.bytes / 1024)} KB): open this chat on the website to download it.
            </Text>
          ) : null}
        </View>
      );
    }
    case 'tool':
      return (
        <View style={[styles.toolGroup, { borderColor: t.border }]}>
          <ToolRow tool={item} />
        </View>
      );
    case 'approval':
      return <ApprovalCard approval={item} sessionId={sessionId} />;
    default:
      return null;
  }
}

type Sheet = 'model' | 'effort' | 'permission' | undefined;

/** Why the composer cannot send on this computer / runtime, if it cannot (no silent downgrade). */
function blockedReason(machine: MachineView | undefined, runtimeId: string | undefined): string | undefined {
  if (!machine) return undefined;
  if (!machine.online) return machine.awaitingAgent ? `${machine.name} is not connected yet. Start the agent on it.` : 'Your computer is offline. Waiting for it to reconnect…';
  const r = machine.runtimes?.find((x) => x.id === runtimeId);
  if (r && !r.available) return [`${r.displayName ?? r.id} is unavailable on ${machine.name}.`, r.reason, r.hint].filter(Boolean).join(' ');
  return undefined;
}

function Composer({ sessionId, machine, runtimeId }: { sessionId: string; machine?: MachineView; runtimeId?: string }): JSX.Element {
  const t = useTheme();
  const insets = useSafeAreaInsets();
  const c = useComposer(sessionId);
  const [sheet, setSheet] = useState<Sheet>();
  const [pickError, setPickError] = useState<string | undefined>();

  const runtime = machine?.runtimes?.find((r) => r.id === runtimeId);
  const caps = runtime?.capabilities as { attachments?: { images?: boolean } } | undefined;
  // A runtime that reports no capabilities (an older agent) is left to decide.
  const imagesRefused = caps?.attachments?.images === false;
  const blocked = blockedReason(machine, runtimeId);

  const pickPhotos = async () => {
    setPickError(undefined);
    try {
      const res = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsMultipleSelection: true,
        selectionLimit: 4,
        quality: 0.8,
        // iOS: hand over JPEG instead of HEIC (the hub and runtimes take common web image types).
        preferredAssetRepresentationMode: ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Compatible,
      });
      if (res.canceled) return;
      await c.addFiles(res.assets.map((a, i) => assetToRef(a, i)));
    } catch (err) {
      setPickError(err instanceof Error ? err.message : String(err));
    }
  };

  const options: Record<Exclude<Sheet, undefined>, PickerOption[]> = {
    model: [{ value: '', label: 'Default' }, ...c.models.map((m) => ({ value: m.id, label: m.label }))],
    effort: [{ value: '', label: 'Default' }, ...c.efforts.map((e) => ({ value: e, label: EFFORT_LABEL[e] ?? e }))],
    permission: c.permissions.map((p) => ({ value: p, label: PERMISSION_LABEL[p] ?? p })),
  };
  const modelLabel = c.models.find((m) => m.id === c.model)?.label ?? c.model ?? 'Default';

  const pick = (which: Exclude<Sheet, undefined>, value: string) => {
    if (which === 'model') void c.setModel(value || null);
    else if (which === 'effort') void c.setEffort(value || null);
    else if (value === 'grant') {
      Alert.alert('Full access?', 'The agent may act without the limits of Edit files, up to what you allowed for this site on your computer.', [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Allow full access', style: 'destructive', onPress: () => c.setPermission('grant') },
      ]);
    } else c.setPermission(value as RunPermission);
  };

  return (
    <View style={[styles.composer, { borderColor: t.border, backgroundColor: t.surface, paddingBottom: Math.max(insets.bottom, 8) }]}>
      {blocked && <Text style={{ color: t.danger, fontSize: 12, marginHorizontal: 12, marginBottom: 6 }}>{blocked}</Text>}
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chips} keyboardShouldPersistTaps="handled">
        {c.models.length > 0 && <Chip label="Model" value={modelLabel} onPress={() => setSheet('model')} />}
        {c.efforts.length > 0 && <Chip label="Effort" value={c.effort ? (EFFORT_LABEL[c.effort] ?? c.effort) : 'Default'} onPress={() => setSheet('effort')} />}
        <Chip label="Permissions" value={PERMISSION_LABEL[c.permission] ?? c.permission} onPress={() => setSheet('permission')} />
      </ScrollView>
      {c.permission === 'grant' && <Text style={{ color: t.warning, fontSize: 12, marginHorizontal: 12 }}>Full access is on for the next message.</Text>}
      {c.canStop && (c.model !== undefined || c.effort !== undefined) && <Text style={{ color: t.muted, fontSize: 12, marginHorizontal: 12 }}>Model and effort changes apply to the next run.</Text>}
      {c.attachments.length > 0 && (
        <View style={styles.attachRow}>
          {c.attachments.map((a) => (
            <View key={a.localId} style={[styles.attachChip, { borderColor: a.status === 'error' ? t.danger : t.border }]}>
              {a.previewUri ? <Image source={{ uri: a.previewUri }} style={styles.attachThumb} /> : null}
              <Text style={{ color: t.text, fontSize: 12, maxWidth: 120 }} numberOfLines={1}>
                {a.status === 'uploading' ? '⏳ ' : a.status === 'error' ? '⚠ ' : ''}
                {a.name}
              </Text>
              <Pressable onPress={() => c.removeAttachment(a.localId)} hitSlop={8} accessibilityLabel={`Remove ${a.name}`}>
                <Text style={{ color: t.muted }}>✕</Text>
              </Pressable>
            </View>
          ))}
        </View>
      )}
      {c.attachments
        .filter((a) => a.status === 'error')
        .map((a) => (
          <Text key={a.localId} style={{ color: t.danger, fontSize: 12, marginHorizontal: 12 }}>
            {a.name}: {a.error?.code === 'file_too_large' ? 'too large for the website' : (a.error?.message ?? 'upload failed')}
          </Text>
        ))}
      {pickError && <Text style={{ color: t.danger, fontSize: 12, marginHorizontal: 12 }}>{pickError}</Text>}
      {c.error && <Text style={{ color: t.danger, fontSize: 12, marginHorizontal: 12 }}>Not sent: {c.error.message}</Text>}
      <View style={styles.inputRow}>
        <Pressable
          onPress={() => void pickPhotos()}
          disabled={imagesRefused}
          accessibilityRole="button"
          accessibilityLabel={imagesRefused ? `${runtime?.displayName ?? 'This runtime'} doesn't accept images` : 'Attach photos'}
          accessibilityState={{ disabled: imagesRefused }}
          hitSlop={8}
          style={[styles.iconButton, { opacity: imagesRefused ? 0.4 : 1 }]}
        >
          <Text style={{ color: t.accent, fontSize: 22 }}>＋</Text>
        </Pressable>
        <TextInput
          value={c.draft}
          onChangeText={c.setDraft}
          placeholder={c.canStop ? 'The agent is working…' : 'Message the agent'}
          placeholderTextColor={t.muted}
          multiline
          style={[styles.input, { color: t.text, borderColor: t.border, backgroundColor: t.bg }]}
        />
        {c.canStop ? (
          <Button title="Stop" kind="danger" onPress={() => void c.stop()} />
        ) : (
          <Button title="Send" onPress={() => void c.send()} disabled={!c.canSend || !!blocked} busy={c.sending || c.uploading} />
        )}
      </View>
      {imagesRefused && <Text style={{ color: t.muted, fontSize: 12, marginHorizontal: 12 }}>{runtime?.displayName ?? 'This runtime'} doesn't accept images.</Text>}
      <PickerSheet
        visible={sheet !== undefined}
        title={sheet === 'model' ? 'Model' : sheet === 'effort' ? 'Effort' : 'Permissions'}
        options={sheet ? options[sheet] : []}
        selected={sheet === 'model' ? (c.model ?? '') : sheet === 'effort' ? (c.effort ?? '') : c.permission}
        onPick={(v) => sheet && pick(sheet, v)}
        onClose={() => setSheet(undefined)}
      />
    </View>
  );
}

const CONNECTION_TEXT: Record<string, string> = {
  reconnecting: 'Reconnecting…',
  offline: 'Offline — updates are paused.',
};

export default function Chat(): JSX.Element {
  const t = useTheme();
  const params = useLocalSearchParams<{ id: string }>();
  const id = sanitizeId(params.id) ?? '';
  const { select } = useSessions();
  const { session, items, connection, error: streamError, reconnect } = useSession(id || undefined);
  const { machines } = useMachines();
  const { error, dismiss } = useUncageError();
  const listRef = useRef<FlatList<SessionItem>>(null);
  const headerHeight = useHeaderHeight();

  // The open chat is remembered (SecureStore) and reopened on the next launch.
  useEffect(() => {
    if (id) select(id);
  }, [id, select]);

  const machine = machines.find((m) => m.id === session?.machineId);
  const connectionText = connection === 'failed' ? `Updates stopped — ${streamError?.message ?? 'refused'}` : CONNECTION_TEXT[connection];

  return (
    // "padding" on Android too: with edge-to-edge (app.json; enforced on Android 15+) the window no
    // longer resizes for the keyboard. The header height offsets the padding.
    <KeyboardAvoidingView style={{ flex: 1 }} behavior="padding" keyboardVerticalOffset={headerHeight}>
      <Stack.Screen options={{ title: session?.title || 'Chat' }} />
      {error && <Banner kind="error" text={error.message} action={{ title: 'Dismiss', onPress: dismiss }} />}
      {connectionText && <Banner kind="warning" text={connectionText} {...(connection === 'reconnecting' ? {} : { action: { title: 'Retry', onPress: reconnect } })} />}
      {session?.status === 'pending' && <Banner text={`Waiting for ${machine?.name ?? 'your computer'} to start the session…`} />}
      {session?.status === 'failed' && <Banner kind="error" text="Your computer could not start this session. Start a new chat." />}
      {!session ? (
        <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
          {streamError ? <Text style={{ color: t.muted }}>This chat could not be opened.</Text> : <ActivityIndicator />}
        </View>
      ) : (
        <FlatList
          ref={listRef}
          data={items}
          keyExtractor={(item) => `${item.kind}:${item.id}`}
          contentContainerStyle={{ padding: 12, paddingBottom: 24 }}
          onContentSizeChange={() => listRef.current?.scrollToEnd({ animated: true })}
          ListEmptyComponent={<Text style={{ color: t.muted, textAlign: 'center', marginTop: 40 }}>Send a message to start.</Text>}
          renderItem={({ item }) => <Item item={item} sessionId={id} />}
        />
      )}
      {session && <Composer key={id} sessionId={id} {...(machine ? { machine } : {})} runtimeId={session.runtime} />}
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  userBubble: { maxWidth: '85%', borderRadius: 14, paddingHorizontal: 12, paddingVertical: 8 },
  thumbRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, justifyContent: 'flex-end', marginBottom: 4 },
  thumb: { width: 96, height: 96, borderRadius: 10 },
  toolGroup: { borderLeftWidth: 2, paddingLeft: 10, marginVertical: 3 },
  toolRow: { paddingVertical: 2 },
  mono: { fontFamily: Platform.select({ ios: 'Menlo', default: 'monospace' }), fontSize: 12, marginTop: 6, padding: 8, borderRadius: 8, borderWidth: StyleSheet.hairlineWidth },
  approval: { borderWidth: 1, borderRadius: 12, padding: 12, marginVertical: 8 },
  composer: { borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 8 },
  chips: { gap: 8, paddingHorizontal: 12, paddingBottom: 8 },
  attachRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, paddingHorizontal: 12, paddingBottom: 6 },
  attachChip: { flexDirection: 'row', alignItems: 'center', gap: 6, borderWidth: 1, borderRadius: 8, paddingHorizontal: 8, paddingVertical: 4 },
  attachThumb: { width: 24, height: 24, borderRadius: 4 },
  inputRow: { flexDirection: 'row', alignItems: 'flex-end', gap: 8, paddingHorizontal: 12 },
  iconButton: { height: 44, justifyContent: 'center' },
  input: { flex: 1, minHeight: 44, maxHeight: 140, borderWidth: 1, borderRadius: 10, paddingHorizontal: 12, paddingTop: 11, paddingBottom: 11, fontSize: 15 },
});
