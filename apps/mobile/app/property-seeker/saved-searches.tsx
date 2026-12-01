import { useState } from 'react';
import { useRouter } from 'expo-router';
import { ScrollView, Text, View } from 'react-native';
import { AsyncView, Banner, Button, Card, colors } from '../../components/ui';
import { mobileApi } from '../../lib/api';
import { errorMessage } from '../../lib/http';
import { ALERT_CHANNEL_NOTE, describeSavedFilters, savedSearchesApi, toPropertyFilters, unsupportedSavedKeys, type SavedPropertySearch } from '../../lib/saved-searches';
import { useResource } from '../../lib/use-resource';

const api = savedSearchesApi(mobileApi);

/** The person's saved property searches: run (server-side), turn alerts on or off, delete. */
export default function SavedSearchesScreen() {
  const router = useRouter();
  const res = useResource<SavedPropertySearch[]>(() => api.list(), (d) => d.length === 0);
  const [error, setError] = useState<string | null>(null);
  const [gone, setGone] = useState<string[]>([]);
  const [alerts, setAlerts] = useState<Record<string, boolean>>({});

  async function toggle(s: SavedPropertySearch) {
    setError(null);
    const next = !(alerts[s.id] ?? s.alertsEnabled);
    try {
      const u = await api.setAlerts(s.id, next);
      setAlerts((c) => ({ ...c, [s.id]: u.alertsEnabled }));
    } catch (e) {
      setError(errorMessage(e, 'Could not change the alert.'));
    }
  }
  async function remove(s: SavedPropertySearch) {
    setError(null);
    try {
      await api.remove(s.id);
      setGone((c) => [...c, s.id]);
    } catch (e) {
      setError(errorMessage(e, 'Could not delete the search.'));
    }
  }
  function run(s: SavedPropertySearch) {
    const f = toPropertyFilters(s.filters);
    const params = Object.fromEntries(Object.entries(f).filter(([, v]) => v !== undefined)) as Record<string, string>;
    router.push({ pathname: '/property-seeker/search', params } as never);
  }

  const items = (res.data ?? []).filter((s) => !gone.includes(s.id));
  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.bg }} contentContainerStyle={{ padding: 16 }}>
      {error ? <Banner tone="error">{error}</Banner> : null}
      <AsyncView resolved={res} onRetry={() => void res.reload()} empty={{ title: 'No saved searches', body: 'Set filters on Real Estate and choose "Save this search".' }}>
        {items.length ? <Text style={{ color: colors.muted, marginBottom: 8 }}>{ALERT_CHANNEL_NOTE}</Text> : null}
        {items.map((s) => {
          const on = alerts[s.id] ?? s.alertsEnabled;
          const extra = unsupportedSavedKeys(s.filters);
          return (
            <Card key={s.id}>
              <Text style={{ color: colors.text, fontWeight: '700' }}>{s.name}</Text>
              <Text style={{ color: colors.muted }}>{describeSavedFilters(s.filters)}</Text>
              <Text style={{ color: colors.muted }}>{on ? 'Alerts on' : 'Alerts off'}</Text>
              {extra.length ? <Text style={{ color: colors.errText }}>{`This search was saved with filters this app cannot show yet (${extra.join(', ')}). Running it here uses the rest, so results may be broader.`}</Text> : null}
              <View style={{ marginTop: 8 }}><Button label="Run search" onPress={() => run(s)} /></View>
              <View style={{ marginTop: 8 }}><Button label={on ? 'Turn alerts off' : 'Turn alerts on'} variant="secondary" onPress={() => void toggle(s)} /></View>
              <View style={{ marginTop: 8 }}><Button label="Delete" variant="secondary" onPress={() => void remove(s)} /></View>
            </Card>
          );
        })}
      </AsyncView>
    </ScrollView>
  );
}
