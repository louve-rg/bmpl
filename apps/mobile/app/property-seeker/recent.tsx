import { useRouter } from 'expo-router';
import { Pressable, ScrollView, Text } from 'react-native';
import { AsyncView, Card, colors } from '../../components/ui';
import { mobileApi } from '../../lib/api';
import { factsLine, locationLabel, priceOf } from '../../lib/realestate';
import { seekerApi, type RecentlyViewedProperty } from '../../lib/property-seeker';
import { useResource } from '../../lib/use-resource';

const api = seekerApi(mobileApi);

/** Properties the person opened, most recent first, as GET /property-seeker/recently-viewed returns them (the API drops listings no longer live). */
export default function RecentlyViewedScreen() {
  const router = useRouter();
  const res = useResource<{ items: RecentlyViewedProperty[] }>(() => api.recentlyViewed(), (d) => d.items.length === 0);
  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.bg }} contentContainerStyle={{ padding: 16 }}>
      <AsyncView resolved={res} onRetry={() => void res.reload()} empty={{ title: 'Nothing viewed yet', body: 'Properties you open appear here so you can find them again.' }}>
        {(res.data?.items ?? []).map((p) => (
          <Pressable key={p.id} onPress={() => router.push(`/realestate/${p.slug}` as never)} accessibilityRole="button" accessibilityLabel={p.title}>
            <Card>
              <Text style={{ color: colors.text, fontWeight: '700', fontSize: 18 }}>{priceOf(p)}</Text>
              <Text style={{ color: colors.text, fontWeight: '600' }}>{p.title}</Text>
              <Text style={{ color: colors.muted }}>{locationLabel(p.location)}</Text>
              {factsLine(p) ? <Text style={{ color: colors.muted }}>{factsLine(p)}</Text> : null}
            </Card>
          </Pressable>
        ))}
      </AsyncView>
    </ScrollView>
  );
}
