import { Stack, useLocalSearchParams } from 'expo-router';
import { Image, Linking, ScrollView, Text, View } from 'react-native';
import { AsyncView, Button, Card, colors, SectionLabel } from '../../components/ui';
import { EnquiryPanel, SaveToggle, ViewingPanel, RecentlyViewedTracker, ReportPanel } from '../../components/property-actions';
import { mobileApi } from '../../lib/api';
import { factsLine, furnishingLabel, locationLabel, priceOf, propertiesApi, purposeLabel, statusLabel, typeLabel, type PropertyDetail } from '../../lib/realestate';
import { useResource } from '../../lib/use-resource';

const api = propertiesApi(mobileApi);

function List({ title, items }: { title: string; items: string[] }) {
  return items.length ? (
    <>
      <SectionLabel>{title}</SectionLabel>
      <Card>
        <Text style={{ color: colors.text }}>{items.join(' · ')}</Text>
      </Card>
    </>
  ) : null;
}

/** One listing, as GET /properties/:slug returns it. Prices are in the listing's own currency, never converted. */
export default function PropertyDetailScreen() {
  const { slug } = useLocalSearchParams<{ slug: string }>();
  const res = useResource<PropertyDetail>(() => api.detail(String(slug)));
  const p = res.data;
  const facts = p ? factsLine(p) : '';
  const images = (p?.images ?? []).filter((i) => i.url);
  const phone = p?.agent?.phone;
  const email = p?.agent?.email;

  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.bg }} contentContainerStyle={{ padding: 16 }}>
      <Stack.Screen options={{ title: p?.title ?? 'Property' }} />
      <AsyncView resolved={res} onRetry={() => void res.reload()} empty={{ title: 'Property not found' }}>
        {p ? (
          <>
            {images.length ? (
              <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: 8 }}>
                {images.map((i) => (
                  <Image key={i.id} source={{ uri: i.url! }} accessibilityLabel={i.altText ?? p.title} style={{ width: 300, height: 200, borderRadius: 8, marginRight: 8, backgroundColor: colors.bg }} />
                ))}
              </ScrollView>
            ) : null}
            <Card>
              <Text style={{ color: colors.text, fontWeight: '700', fontSize: 22 }}>{priceOf(p)}</Text>
              {p.negotiable ? <Text style={{ color: colors.muted }}>Negotiable</Text> : null}
              <Text style={{ color: colors.text, fontWeight: '600', marginTop: 4 }}>{p.title}</Text>
              <Text style={{ color: colors.muted }}>
                {purposeLabel(p.purpose)} · {typeLabel(p.propertyType)}
              </Text>
              <Text style={{ color: colors.muted }}>{locationLabel(p.location)}</Text>
              {facts ? <Text style={{ color: colors.text, marginTop: 4 }}>{facts}</Text> : null}
              {furnishingLabel(p.furnishing) ? <Text style={{ color: colors.muted }}>{furnishingLabel(p.furnishing)}</Text> : null}
              {p.availabilityDate ? <Text style={{ color: colors.muted }}>Available {new Date(p.availabilityDate).toLocaleDateString()}</Text> : null}
              <Text style={{ color: colors.muted }}>Ref {p.reference}</Text>
            </Card>
            {p.status !== 'PUBLISHED' ? (
              <View accessibilityRole="alert">
                <Text style={{ color: colors.errText, fontWeight: '600', marginVertical: 8 }}>{statusLabel(p.status)}</Text>
              </View>
            ) : null}

            <SectionLabel>Contact</SectionLabel>
            <Card>
              {p.agent ? (
                <>
                  <Text style={{ color: colors.text, fontWeight: '600' }}>{p.agent.displayName}</Text>
                  {p.agency ? <Text style={{ color: colors.muted }}>{p.agency.name}</Text> : null}
                  {phone ? <View style={{ marginTop: 8 }}><Button label={`Call ${phone}`} onPress={() => void Linking.openURL(`tel:${phone}`)} /></View> : null}
                  {email ? <View style={{ marginTop: 8 }}><Button label={`Email ${email}`} variant="secondary" onPress={() => void Linking.openURL(`mailto:${email}`)} /></View> : null}
                </>
              ) : (
                <Text style={{ color: colors.muted }}>This listing shows no agent contact.</Text>
              )}
            </Card>

            <SaveToggle listingId={p.id} />
            <EnquiryPanel listingId={p.id} />
            <ViewingPanel listingId={p.id} />
            <ReportPanel listingId={p.id} />
            <RecentlyViewedTracker listingId={p.id} />

            {p.description ? (
              <>
                <SectionLabel>About this property</SectionLabel>
                <Card>
                  <Text style={{ color: colors.text }}>{p.description}</Text>
                </Card>
              </>
            ) : null}
            <List title="Amenities" items={p.amenities} />
            <List title="Utilities" items={p.utilities} />
          </>
        ) : null}
      </AsyncView>
    </ScrollView>
  );
}
