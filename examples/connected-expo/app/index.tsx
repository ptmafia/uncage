/**
 * Home: the user's computers (online state, runtimes with their availability, which one new chats
 * run on), the chats, and "New chat" with a runtime picker. Computers connect from the computer
 * itself (`uncage connect <site>` in its browser), never from the phone: with none connected the
 * screen says "Open <site> on your computer to connect it".
 */
import type { MachineView, SessionView } from '@uncage/react';
import { useMachines, useSessions, useUncageError, useUncageStore } from '@uncage/react';
import { Stack, useRouter } from 'expo-router';
import { useEffect, useState, type JSX } from 'react';
import { FlatList, Pressable, RefreshControl, Share, StyleSheet, Text, View } from 'react-native';
import { Banner, Button, Card, PickerSheet, SectionTitle } from '../components/ui';
import { useAuth } from '../lib/app';
import { sanitizeId } from '../lib/links';
import { machineStatus, RUNTIME_STATUS_UNKNOWN, runtimeOptions, runtimeRows } from '../lib/machines';
import { describePush } from '../lib/push';
import { useTheme } from '../lib/theme';

/** The last open chat is reopened once per app launch (the store keeps it in SecureStore). */
let reopenedForLaunch = false;

function MachineRow({ machine, selected, onPress }: { machine: MachineView; selected: boolean; onPress(): void }): JSX.Element {
  const t = useTheme();
  const { unknown, rows } = runtimeRows(machine);
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityState={{ selected }}
      style={[styles.row, { backgroundColor: t.surface, borderColor: selected ? t.accent : t.border }]}
    >
      <View style={[styles.dot, { backgroundColor: machine.online ? t.success : t.border }]} />
      <View style={{ flex: 1, gap: 2 }}>
        <Text style={{ color: t.text, fontSize: 15, fontWeight: '600' }}>{machine.name}</Text>
        <Text style={{ color: t.muted, fontSize: 12 }}>
          {machineStatus(machine)} · {machine.os}
        </Text>
        {unknown && <Text style={{ color: t.muted, fontSize: 12 }}>{RUNTIME_STATUS_UNKNOWN}: the computer's agent decides.</Text>}
        {rows.map((r) => (
          <Text key={r.id} style={{ color: r.available ? t.muted : t.danger, fontSize: 12 }}>
            {r.label}: {r.available ? 'available' : 'unavailable'}
            {r.detail ? ` · ${r.detail}` : ''}
            {r.notes.map((n) => ` · ${n}`).join('')}
          </Text>
        ))}
      </View>
      {selected && <Text style={{ color: t.accent, fontSize: 12, fontWeight: '600' }}>New chats</Text>}
    </Pressable>
  );
}

function SessionRow({ session, machineName, onPress }: { session: SessionView; machineName?: string; onPress(): void }): JSX.Element {
  const t = useTheme();
  return (
    <Pressable onPress={onPress} accessibilityRole="button" style={[styles.row, { backgroundColor: t.surface, borderColor: t.border }]}>
      <View style={{ flex: 1 }}>
        <Text style={{ color: t.text, fontSize: 15 }} numberOfLines={1}>
          {session.title || 'Untitled chat'}
        </Text>
        <Text style={{ color: t.muted, fontSize: 12 }} numberOfLines={1}>
          {session.runtime}
          {machineName ? ` · ${machineName}` : ''} · {new Date(session.createdAt).toLocaleString()}
        </Text>
      </View>
      {session.status === 'failed' && <Text style={{ color: t.danger, fontSize: 12, fontWeight: '600' }}>Failed</Text>}
    </Pressable>
  );
}

export default function Home(): JSX.Element {
  const t = useTheme();
  const router = useRouter();
  const { signed, signOut, push, siteUrl } = useAuth();
  const store = useUncageStore();
  const machines = useMachines({ poll: 5000 });
  const { sessions, loading, current, refresh, create } = useSessions();
  const { error, dismiss } = useUncageError();
  const [picking, setPicking] = useState(false);
  const [creating, setCreating] = useState(false);
  const [chosen, setChosen] = useState<string | undefined>();

  // The chat that was open when the app was last closed (restored from storage by the store).
  useEffect(() => {
    if (reopenedForLaunch || !current) return;
    reopenedForLaunch = true;
    const id = sanitizeId(current);
    if (id) router.push({ pathname: '/chat/[id]', params: { id } });
  }, [router, current]);

  const target = machines.machines.find((m) => m.id === chosen) ?? machines.machines.find((m) => m.online) ?? machines.machines[0];
  const noMachines = machines.loaded && machines.machines.length === 0;

  const newChat = async (runtime: string) => {
    if (!target) return;
    setCreating(true);
    try {
      const s = await create({ runtime, machineId: target.id });
      router.push({ pathname: '/chat/[id]', params: { id: s.id } });
    } catch {
      // shown by the error banner (useUncageError)
    } finally {
      setCreating(false);
    }
  };

  const machineName = (id?: string) => machines.machines.find((m) => m.id === id)?.name;
  const connectLine = `Open ${siteUrl ?? 'the website'} on your computer to connect it.`;

  return (
    <>
      <Stack.Screen
        options={{
          title: 'Uncage',
          headerRight: () => (
            <Pressable onPress={() => void signOut(store.actions.clearLocal)} accessibilityRole="button" hitSlop={8}>
              <Text style={{ color: t.accent, fontSize: 15 }}>Sign out</Text>
            </Pressable>
          ),
        }}
      />
      <FlatList
        data={sessions}
        keyExtractor={(s) => s.id}
        refreshControl={
          <RefreshControl
            refreshing={loading || machines.loading}
            onRefresh={() => {
              void refresh();
              void machines.refresh();
            }}
          />
        }
        ListHeaderComponent={
          <View>
            {error && <Banner kind="error" text={error.message} action={{ title: 'Dismiss', onPress: dismiss }} />}
            <Text style={[styles.signedIn, { color: t.muted }]}>
              Signed in as {signed?.auth.user.name} · {describePush(push)}
            </Text>
            <SectionTitle>Computers</SectionTitle>
            {noMachines && (
              <Card style={{ marginHorizontal: 12 }}>
                <Text style={{ color: t.text, fontWeight: '600', marginBottom: 6 }}>Connect a computer</Text>
                <Text style={{ color: t.muted, fontSize: 13, marginBottom: 8 }}>
                  {connectLine} The website shows the command to run there; the computer then appears here.
                </Text>
                <Button title="Share the link" kind="secondary" onPress={() => void Share.share({ message: siteUrl ?? '' })} style={{ marginTop: 4 }} />
              </Card>
            )}
            {machines.machines.map((m) => (
              <MachineRow key={m.id} machine={m} selected={m.id === target?.id} onPress={() => setChosen(m.id)} />
            ))}
            <Button
              title="New chat"
              onPress={() => setPicking(true)}
              disabled={!target || !target.online}
              busy={creating}
              style={{ marginHorizontal: 12, marginTop: 12 }}
            />
            {target && !target.online && (
              <Text style={[styles.signedIn, { color: t.muted }]}>
                {target.awaitingAgent ? `${target.name} is not connected yet: start the agent on it.` : `${target.name} is offline: start the agent on it to chat.`}
              </Text>
            )}
            {machines.machines.length > 0 && <Text style={[styles.signedIn, { color: t.muted }]}>Another computer? {connectLine}</Text>}
            <SectionTitle>Chats</SectionTitle>
            {!loading && sessions.length === 0 && <Text style={[styles.signedIn, { color: t.muted }]}>No chats yet.</Text>}
          </View>
        }
        renderItem={({ item }) => (
          <SessionRow session={item} machineName={machineName(item.machineId)} onPress={() => router.push({ pathname: '/chat/[id]', params: { id: item.id } })} />
        )}
        contentContainerStyle={{ paddingBottom: 32 }}
      />
      <PickerSheet
        visible={picking}
        title={`New chat on ${target?.name ?? 'computer'}`}
        options={runtimeOptions(target)}
        onPick={(runtime) => void newChat(runtime)}
        onClose={() => setPicking(false)}
      />
    </>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, marginHorizontal: 12, marginVertical: 4, padding: 12, borderRadius: 12, borderWidth: 1 },
  dot: { width: 10, height: 10, borderRadius: 5 },
  signedIn: { fontSize: 12, marginHorizontal: 16, marginTop: 10 },
});
