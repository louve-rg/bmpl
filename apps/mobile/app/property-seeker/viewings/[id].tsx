import { useState } from 'react';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { ScrollView, Text } from 'react-native';
import { AsyncView, Banner, Button, Card, colors, SectionLabel } from '../../../components/ui';
import { mobileApi } from '../../../lib/api';
import { errorMessage } from '../../../lib/http';
import { canCancelViewing, dayText, seekerApi, viewingStatusText, type ViewingDetail } from '../../../lib/property-seeker';
import { useResource } from '../../../lib/use-resource';

const api = seekerApi(mobileApi);

/** One viewing request. Cancel is offered when the shared transition table allows it; a refusal is the server's own words. */
export default function ViewingDetailScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const router = useRouter();
  const res = useResource<ViewingDetail>(() => api.viewing(String(id)));
  const [cancelled, setCancelled] = useState<ViewingDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const v = cancelled ?? res.data;

  async function cancel() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      setCancelled(await api.cancelViewing(String(id)));
    } catch (e) {
      setError(errorMessage(e, 'Could not cancel this viewing request.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.bg }} contentContainerStyle={{ padding: 16 }}>
      <Stack.Screen options={{ title: 'Viewing' }} />
      <AsyncView resolved={res} onRetry={() => void res.reload()} empty={{ title: 'Viewing request not found' }}>
        {v ? (
          <>
            <Card>
              <Text style={{ color: colors.text, fontWeight: '700', fontSize: 18 }}>{v.listing.title}</Text>
              <Text style={{ color: colors.text, fontWeight: '600' }}>{viewingStatusText(v.status)}</Text>
              <Text style={{ color: colors.muted }}>
                Requested for {dayText(v.requestedDate)}
                {v.requestedTime ? ` ${v.requestedTime}` : ''}
              </Text>
              {v.confirmedDate ? (
                <Text style={{ color: colors.text }}>
                  Confirmed for {dayText(v.confirmedDate)}
                  {v.confirmedTime ? ` ${v.confirmedTime}` : ''}
                </Text>
              ) : null}
              {v.message ? <Text style={{ color: colors.muted, marginTop: 6 }}>{v.message}</Text> : null}
              {v.cancellationReason ? <Text style={{ color: colors.muted }}>Reason: {v.cancellationReason}</Text> : null}
            </Card>
            {v.timeline.length ? (
              <>
                <SectionLabel>History</SectionLabel>
                <Card>
                  {v.timeline.map((t, i) => (
                    <Text key={i} style={{ color: colors.muted }}>
                      {dayText(t.at)} · {viewingStatusText(t.to)}
                      {t.note ? ` — ${t.note}` : ''}
                    </Text>
                  ))}
                </Card>
              </>
            ) : null}
            {error ? <Banner tone="error">{error}</Banner> : null}
            {canCancelViewing(v.status) ? <Button label="Cancel this viewing request" variant="secondary" onPress={() => void cancel()} busy={busy} /> : null}
            <Button label="View property" variant="secondary" onPress={() => router.push(`/realestate/${v.listing.slug}` as never)} />
          </>
        ) : null}
      </AsyncView>
    </ScrollView>
  );
}
