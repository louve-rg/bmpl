import { useRouter } from 'expo-router';
import { ScrollView, Text } from 'react-native';
import { AsyncView, Card, colors } from '../../components/ui';
import { Pressable } from 'react-native';
import { mobileApi } from '../../lib/api';
import { factsLine, locationLabel, priceOf } from '../../lib/realestate';
import { seekerApi, type SavedProperty } from '../../lib/property-seeker';
import { useResource } from '../../lib/use-resource';

const api = seekerApi(mobileApi);

/** The person's saved properties, as GET /property-seeker/saved returns them. A closed listing says so. */
export default function SavedPropertiesScreen() {
  const router = useRouter();
  const res = useResource<{ items: SavedProperty[] }>(() => api.saved(), (d) => d.items.length === 0);
  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.bg }} contentContainerStyle={{ padding: 16 }}>
      <AsyncView resolved={res} onRetry={() => void res.reload()} empty={{ title: 'No saved properties', body: 'Save a property from its page and it appears here.' }}>
        {(res.data?.items ?? []).map((p) => (
          <Pressable key={p.id} onPress={() => router.push(`/realestate/${p.slug}` as never)} accessibilityRole="button" accessibilityLabel={p.title}>
            <Card>
              <Text style={{ color: colors.text, fontWeight: '700', fontSize: 18 }}>{priceOf(p)}</Text>
              <Text style={{ color: colors.text, fontWeight: '600' }}>{p.title}</Text>
              <Text style={{ color: colors.muted }}>{locationLabel(p.location)}</Text>
              {factsLine(p) ? <Text style={{ color: colors.muted }}>{factsLine(p)}</Text> : null}
              {p.closed ? <Text style={{ color: colors.errText, fontWeight: '600' }}>No longer available</Text> : null}
            </Card>
          </Pressable>
        ))}
      </AsyncView>
    </ScrollView>
  );
}
