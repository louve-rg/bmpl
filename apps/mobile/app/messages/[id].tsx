import { useEffect, useRef, useState } from 'react';
import { Stack, useLocalSearchParams } from 'expo-router';
import { ScrollView, Text, TextInput, View } from 'react-native';
import { AsyncView, Banner, Button, colors } from '../../components/ui';
import { mobileApi } from '../../lib/api';
import { errorMessage } from '../../lib/http';
import { THREAD_FETCH_CAP, messagingApi, type ConversationThread } from '../../lib/messaging';
import { useResource } from '../../lib/use-resource';

const api = messagingApi(mobileApi);

export const CAPPED_NOTE = `This conversation is long. Only its first ${THREAD_FETCH_CAP} messages can be shown here, so the newest may be missing. The website shows the whole conversation.`;
export const CLOSED_NOTE = "You can't send messages in this conversation.";

/** One conversation: read it, send into it. Opening it marks it read (the same call web makes). */
export default function Thread() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const res = useResource<ConversationThread>(() => api.thread(String(id)));
  const [sent, setSent] = useState<ConversationThread | null>(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const markedFor = useRef<string | null>(null);

  const thread = sent ?? res.data;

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
      setSent(await api.send(thread.id, body));
      setText('');
    } catch (e) {
      // The text stays in the box so a refusal (or a throttle) never loses what was written.
      setError(errorMessage(e, 'Could not send your message.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.bg }} contentContainerStyle={{ padding: 16 }}>
      <Stack.Screen options={{ title: thread?.subject ?? 'Conversation' }} />
      <AsyncView resolved={res} onRetry={() => void res.reload()} empty={{ title: 'Conversation not found' }}>
        {thread ? (
          <>
            {thread.messages.length >= THREAD_FETCH_CAP ? <Banner tone="warn">{CAPPED_NOTE}</Banner> : null}
            {thread.messages.length === 0 ? <Text style={{ color: colors.muted }}>No messages yet.</Text> : null}
            {thread.messages.map((m) => (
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
