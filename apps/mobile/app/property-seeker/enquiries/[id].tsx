import { useState } from 'react';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { ScrollView, Text, TextInput, View } from 'react-native';
import { AsyncView, Banner, Button, Card, colors, SectionLabel } from '../../../components/ui';
import { mobileApi } from '../../../lib/api';
import { errorMessage } from '../../../lib/http';
import { ENQUIRY_STATUS_LABELS, ENQUIRY_TYPE_LABELS, dayText, seekerApi, type EnquiryDetail, type Thread } from '../../../lib/property-seeker';
import { useResource } from '../../../lib/use-resource';

const api = seekerApi(mobileApi);

/**
 * One enquiry, and the conversation about it: the lister's replies are shown here and the
 * person can answer. Opening the conversation is the same call web makes
 * (POST /property-seeker/enquiries/:id/conversation); messages are the server's.
 */
function ThreadPanel({ enquiryId }: { enquiryId: string }) {
  const [thread, setThread] = useState<Thread | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [text, setText] = useState('');

  async function open() {
    setBusy(true);
    setError(null);
    try {
      const { id } = await api.openConversation(enquiryId);
      setThread(await api.thread(id));
    } catch (e) {
      setError(errorMessage(e, 'Could not open the conversation.'));
    } finally {
      setBusy(false);
    }
  }
  async function refresh() {
    if (!thread) return;
    try {
      setThread(await api.thread(thread.id));
      setError(null);
    } catch (e) {
      setError(errorMessage(e, 'Could not refresh the conversation.'));
    }
  }
  async function send() {
    if (!thread || !text.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      setThread(await api.reply(thread.id, text.trim()));
      setText('');
    } catch (e) {
      setError(errorMessage(e, 'Could not send your message.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <SectionLabel>Conversation</SectionLabel>
      {error ? <Banner tone="error">{error}</Banner> : null}
      {!thread ? (
        <Button label="Open conversation" onPress={() => void open()} busy={busy} />
      ) : (
        <Card>
          {thread.messages.length === 0 ? <Text style={{ color: colors.muted }}>No messages yet.</Text> : null}
          {thread.messages.map((m) => (
            <View key={m.id} style={{ marginBottom: 10, alignItems: m.isMine ? 'flex-end' : 'flex-start' }}>
              <Text style={{ color: colors.muted, fontSize: 12 }}>
                {m.isMine ? 'You' : m.senderName} · {new Date(m.createdAt).toLocaleString()}
              </Text>
              <Text style={{ color: colors.text, backgroundColor: m.isMine ? '#eff6ff' : colors.bg, padding: 8, borderRadius: 8 }}>{m.deleted ? 'This message was removed.' : m.body}</Text>
            </View>
          ))}
          <Button label="Refresh" variant="secondary" onPress={() => void refresh()} />
          {thread.canSend ? (
            <View style={{ marginTop: 10 }}>
              <TextInput
                value={text}
                onChangeText={setText}
                multiline
                placeholder="Write a reply"
                accessibilityLabel="Reply"
                style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 10, padding: 10, fontSize: 16, minHeight: 60, textAlignVertical: 'top', marginBottom: 8 }}
              />
              <Button label="Send reply" onPress={() => void send()} busy={busy} disabled={!text.trim()} />
            </View>
          ) : (
            <Text style={{ color: colors.muted, marginTop: 8 }}>This conversation is closed to new messages.</Text>
          )}
        </Card>
      )}
    </>
  );
}

export default function EnquiryDetailScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const router = useRouter();
  const res = useResource<EnquiryDetail>(() => api.enquiry(String(id)));
  const e = res.data;
  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.bg }} contentContainerStyle={{ padding: 16 }}>
      <Stack.Screen options={{ title: 'Enquiry' }} />
      <AsyncView resolved={res} onRetry={() => void res.reload()} empty={{ title: 'Enquiry not found' }}>
        {e ? (
          <>
            <Card>
              <Text style={{ color: colors.text, fontWeight: '700', fontSize: 18 }}>{e.listing.title}</Text>
              <Text style={{ color: colors.muted }}>
                {ENQUIRY_TYPE_LABELS[e.type] ?? e.type} · {ENQUIRY_STATUS_LABELS[e.status] ?? e.status}
              </Text>
              <Text style={{ color: colors.muted }}>Sent {dayText(e.createdAt)} · Ref {e.listing.reference}</Text>
              {e.respondedAt ? <Text style={{ color: colors.muted }}>Responded {dayText(e.respondedAt)}</Text> : null}
              {e.closedAt ? <Text style={{ color: colors.muted }}>Closed {dayText(e.closedAt)}</Text> : null}
            </Card>
            <SectionLabel>Your message</SectionLabel>
            <Card>
              <Text style={{ color: colors.text }}>{e.message}</Text>
            </Card>
            <ThreadPanel enquiryId={e.id} />
            <View style={{ marginTop: 12 }}>
              <Button label="View property" variant="secondary" onPress={() => router.push(`/realestate/${e.listing.slug}` as never)} />
            </View>
          </>
        ) : null}
      </AsyncView>
    </ScrollView>
  );
}
