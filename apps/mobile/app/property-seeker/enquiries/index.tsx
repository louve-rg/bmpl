import { useRouter } from 'expo-router';
import { ScrollView } from 'react-native';
import { AsyncView, ListRow, colors } from '../../../components/ui';
import { mobileApi } from '../../../lib/api';
import { ENQUIRY_STATUS_LABELS, ENQUIRY_TYPE_LABELS, dayText, seekerApi, type EnquiryCard } from '../../../lib/property-seeker';
import { useResource } from '../../../lib/use-resource';

const api = seekerApi(mobileApi);

/** The person's own enquiries, as GET /property-seeker/enquiries returns them. */
export default function MyEnquiriesScreen() {
  const router = useRouter();
  const res = useResource<EnquiryCard[]>(() => api.enquiries(), (d) => d.length === 0);
  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.bg }}>
      <AsyncView resolved={res} onRetry={() => void res.reload()} empty={{ title: 'No enquiries yet', body: 'Enquiries you send about a property appear here, with the replies.' }}>
        {(res.data ?? []).map((e) => (
          <ListRow
            key={e.id}
            title={e.listing.title}
            subtitle={`${ENQUIRY_TYPE_LABELS[e.type] ?? e.type} · sent ${dayText(e.createdAt)}`}
            right={ENQUIRY_STATUS_LABELS[e.status] ?? e.status}
            onPress={() => router.push(`/property-seeker/enquiries/${e.id}` as never)}
          />
        ))}
      </AsyncView>
    </ScrollView>
  );
}
