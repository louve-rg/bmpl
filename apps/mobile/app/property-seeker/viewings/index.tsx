import { useRouter } from 'expo-router';
import { ScrollView } from 'react-native';
import { AsyncView, ListRow, colors } from '../../../components/ui';
import { mobileApi } from '../../../lib/api';
import { dayText, seekerApi, viewingStatusText, type ViewingCard } from '../../../lib/property-seeker';
import { useResource } from '../../../lib/use-resource';

const api = seekerApi(mobileApi);

/** The person's own viewing requests, as GET /property-seeker/viewing-requests returns them. */
export default function MyViewingsScreen() {
  const router = useRouter();
  const res = useResource<ViewingCard[]>(() => api.viewings(), (d) => d.length === 0);
  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.bg }}>
      <AsyncView resolved={res} onRetry={() => void res.reload()} empty={{ title: 'No viewing requests yet', body: 'Viewings you request appear here with their status.' }}>
        {(res.data ?? []).map((v) => (
          <ListRow
            key={v.id}
            title={v.listing.title}
            subtitle={v.confirmedDate ? `Confirmed ${dayText(v.confirmedDate)} ${v.confirmedTime ?? ''}`.trim() : `Requested for ${dayText(v.requestedDate)}${v.requestedTime ? ` ${v.requestedTime}` : ''}`}
            right={viewingStatusText(v.status)}
            onPress={() => router.push(`/property-seeker/viewings/${v.id}` as never)}
          />
        ))}
      </AsyncView>
    </ScrollView>
  );
}
