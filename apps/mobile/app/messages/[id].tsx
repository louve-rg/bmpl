import { useEffect, useRef, useState } from 'react';
import { Stack, useLocalSearchParams } from 'expo-router';
import { ScrollView, Text, TextInput, View } from 'react-native';
import { AsyncView, Banner, Button, colors } from '../../components/ui';
import { mobileApi } from '../../lib/api';
import { errorMessage } from '../../lib/http';
import { messagingApi, type ConversationMessage, type ConversationThread } from '../../lib/messaging';
import { useResource } from '../../lib/use-resource';

const api = messagingApi(mobileApi);

export const LOAD_OLDER = 'Load older messages';
export const CLOSED_NOTE = "You can't send messages in this conversation.";

function uniqueById(list: ConversationMessage[]): ConversationMessage[] {
  const seen = new Set<string>();
  return list.filter((m) => (seen.has(m.id) ? false : (seen.add(m.id), true)));
}

/** One conversation: read it, send into it. Opening it marks it read (the same call web makes). */
export default function Thread() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const res = useResource<ConversationThread>(() => api.thread(String(id)));
  const [sent, setSent] = useState<ConversationThread | null>(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const markedFor = useRef<string | null>(null);
  // Older history, fetched a page at a time. olderCursor is the server's opaque cursor, kept exactly as
  // received: undefined = no older page fetched yet (use the first page's), null = the server sent none.
  const [older, setOlder] = useState<ConversationMessage[]>([]);
  const [olderCursor, setOlderCursor] = useState<string | null | undefined>(undefined);
  const [tail, setTail] = useState<ConversationMessage[]>([]);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderError, setOlderError] = useState<string | null>(null);

  const thread = sent ?? res.data;
  const cursor = olderCursor === undefined ? res.data?.nextCursor : olderCursor ?? undefined;
  // Oldest first: older pages, then the newest page, then anything sent since. A message is shown once.
  const messages = res.data ? uniqueById([...older, ...res.data.messages, ...tail]) : [];

  // Mark read once per opened thread, after it has loaded; failure leaves it unread and says nothing.
  useEffect(() => {
    if (res.data && markedFor.current !== res.data.id) {
      markedFor.current = res.data.id;
      void api.markRead(res.data.id).catch(() => {});
    }
  }, [res.data]);

  async function send() {
    const body = text.trim();
    if (!thread || !body || busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api.send(thread.id, body);
      setSent(result);
      setTail((t) => [...t, ...result.messages]);
      setText('');
    } catch (e) {
      // The text stays in the box so a refusal (or a throttle) never loses what was written.
      setError(errorMessage(e, 'Could not send your message.'));
    } finally {
      setBusy(false);
    }
  }

  async function loadOlder() {
    if (!thread || !cursor || loadingOlder) return;
    setLoadingOlder(true);
    setOlderError(null);
    try {
      const page = await api.thread(thread.id, cursor);
      setOlder((o) => [...page.messages, ...o]);
      setOlderCursor(page.nextCursor ?? null);
    } catch (e) {
      // A refusal is shown, never read as "no more history": the cursor stays, so the button stays and can retry.
      setOlderError(errorMessage(e, 'Could not load older messages.'));
    } finally {
      setLoadingOlder(false);
    }
  }

  return (
    // maintainVisibleContentPosition keeps the message being read in place when older ones are added above it.
    <ScrollView
      style={{ flex: 1, backgroundColor: colors.bg }}
      contentContainerStyle={{ padding: 16 }}
      maintainVisibleContentPosition={{ minIndexForVisible: 0 }}
    >
      <Stack.Screen options={{ title: thread?.subject ?? 'Conversation' }} />
      <AsyncView resolved={res} onRetry={() => void res.reload()} empty={{ title: 'Conversation not found' }}>
        {thread ? (
          <>
            {cursor ? (
              <View style={{ marginBottom: 10 }}>
                {olderError ? <Banner tone="error">{olderError}</Banner> : null}
                <Button label={LOAD_OLDER} variant="secondary" onPress={() => void loadOlder()} busy={loadingOlder} />
              </View>
            ) : null}
            {messages.length === 0 ? <Text style={{ color: colors.muted }}>No messages yet.</Text> : null}
            {messages.map((m) => (
              <View key={m.id} style={{ marginBottom: 10, alignItems: m.type === 'SYSTEM' ? 'center' : m.isMine ? 'flex-end' : 'flex-start' }}>
                {m.type === 'SYSTEM' ? null : (
                  <Text style={{ color: colors.muted, fontSize: 12 }}>
                    {m.isMine ? 'You' : m.senderName ?? 'Someone'} · {new Date(m.createdAt).toLocaleString()}
                  </Text>
                )}
                <Text style={{ color: colors.text, backgroundColor: m.isMine ? '#eff6ff' : '#fff', padding: 8, borderRadius: 8 }}>
                  {m.deleted ? 'This message was removed.' : m.body || (m.attachments.length ? 'Sent an attachment. Attachments are not shown in the app.' : '')}
                </Text>
              </View>
            ))}
            {error ? <Banner tone="error">{error}</Banner> : null}
            {thread.canSend ? (
              <View style={{ marginTop: 10 }}>
                <TextInput
                  value={text}
                  onChangeText={setText}
                  multiline
                  placeholder="Write a message"
                  accessibilityLabel="Message"
                  style={{ backgroundColor: '#fff', borderWidth: 1, borderColor: colors.border, borderRadius: 10, padding: 10, fontSize: 16, minHeight: 60, textAlignVertical: 'top', marginBottom: 8 }}
                />
                <Button label="Send" onPress={() => void send()} busy={busy} disabled={!text.trim()} />
              </View>
            ) : (
              <Text style={{ color: colors.muted, marginTop: 8 }}>{CLOSED_NOTE}</Text>
            )}
            <View style={{ marginTop: 12 }}>
              <Button
                label="Refresh"
                variant="secondary"
                onPress={() => {
                  setSent(null);
                  setOlder([]);
                  setOlderCursor(undefined);
                  setTail([]);
                  setOlderError(null);
                  void res.reload();
                }}
              />
            </View>
          </>
        ) : null}
      </AsyncView>
    </ScrollView>
  );
}
