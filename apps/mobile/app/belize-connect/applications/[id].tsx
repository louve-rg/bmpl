import { useState } from 'react';
import { Stack, useLocalSearchParams } from 'expo-router';
import { ScrollView, Text, View } from 'react-native';
import { AsyncView, Banner, Button, Card, colors, SectionLabel } from '../../../components/ui';
import { mobileApi } from '../../../lib/api';
import { errorMessage } from '../../../lib/http';
import { applicationStatusText, canWithdraw, jobsApi, type ApplicationDetail } from '../../../lib/jobs';
import { useResource } from '../../../lib/use-resource';

const api = jobsApi(mobileApi);

/** One application: the API's status, its recorded history and interviews, and withdraw while the API allows it. */
export default function ApplicationDetailScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const res = useResource<ApplicationDetail>(() => api.application(String(id)));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const a = res.data;

  async function withdraw() {
    setBusy(true);
    setError(null);
    try {
      await api.withdraw(String(id));
      await res.reload();
    } catch (e) {
      setError(errorMessage(e, 'Could not withdraw this application.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.bg }} contentContainerStyle={{ padding: 16 }}>
      <Stack.Screen options={{ title: 'Application' }} />
      {error ? <Banner tone="error">{error}</Banner> : null}
      <AsyncView resolved={res} onRetry={() => void res.reload()} empty={{ title: 'Application not found' }}>
        {a ? (
          <>
            <Card>
              <Text style={{ color: colors.text, fontWeight: '700', fontSize: 18 }}>{a.jobTitle}</Text>
              <Text style={{ color: colors.muted }}>{a.company}</Text>
              <Text style={{ color: colors.text, fontWeight: '600', marginTop: 6 }}>{applicationStatusText(a.status)}</Text>
              <Text style={{ color: colors.muted }}>Applied {new Date(a.submittedAt).toLocaleDateString()}</Text>
            </Card>

            {a.interviews.length > 0 ? (
              <>
                <SectionLabel>Interviews</SectionLabel>
                {a.interviews.map((iv) => (
                  <Card key={iv.id}>
                    <Text style={{ color: colors.text }}>{new Date(iv.scheduledAt).toLocaleString()}</Text>
                    <Text style={{ color: colors.muted }}>
                      {iv.mode}
                      {iv.location ? ` · ${iv.location}` : ''}
                    </Text>
                  </Card>
                ))}
              </>
            ) : null}

            {a.timeline.length > 0 ? (
              <>
                <SectionLabel>History</SectionLabel>
                <Card>
                  {[...a.timeline].reverse().map((t, i) => (
                    <View key={`${t.at}-${i}`} style={{ marginBottom: 6 }}>
                      <Text style={{ color: colors.text }}>
                        {applicationStatusText(t.to)} · {new Date(t.at).toLocaleDateString()}
                      </Text>
                      {t.note ? <Text style={{ color: colors.muted }}>{t.note}</Text> : null}
                    </View>
                  ))}
                </Card>
              </>
            ) : null}

            {canWithdraw(a.status) ? (
              <Button label="Withdraw application" variant="secondary" onPress={() => void withdraw()} busy={busy} />
            ) : null}
          </>
        ) : null}
      </AsyncView>
    </ScrollView>
  );
}
