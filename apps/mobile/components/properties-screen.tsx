import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'expo-router';
import { FlatList, Image, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { DISTRICTS, DISTRICT_LABELS, LISTING_PURPOSES, PROPERTY_TYPES, type District, type ListingPurpose, type PropertyType } from '@bmpl/shared';
import { AsyncView, Button, Card, colors, LoadingState } from './ui';
import { SaveSearchPanel } from './save-search-panel';
import { mobileApi } from '../lib/api';
import {
  appendProperties,
  factsLine,
  hasMoreProperties,
  invalidNumericFields,
  locationLabel,
  priceOf,
  propertiesApi,
  purposeLabel,
  statusLabel,
  typeLabel,
  type PropertyCard,
  type PropertyFilters,
  type PropertyPage,
} from '../lib/realestate';
import { resolveView } from '../lib/resource-state';

const api = propertiesApi(mobileApi);
const SEARCH_DEBOUNCE_MS = 400;

function Chips<T extends string>({ label, options, value, onChange, text }: { label: string; options: readonly T[]; value: T | undefined; onChange: (v: T | undefined) => void; text: (v: T) => string }) {
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginTop: 6 }} accessibilityLabel={label}>
      {[undefined, ...options].map((o) => {
        const on = o === value;
        return (
          <Pressable
            key={o ?? 'any'}
            onPress={() => onChange(o)}
            accessibilityRole="button"
            accessibilityLabel={`${label}: ${o ? text(o) : 'Any'}`}
            accessibilityState={{ selected: on }}
            style={{ paddingHorizontal: 14, minHeight: 36, justifyContent: 'center', borderRadius: 20, marginRight: 8, backgroundColor: on ? colors.brand : colors.bg }}
          >
            <Text style={{ color: on ? '#fff' : colors.text, fontWeight: '600' }}>{o ? text(o) : `Any ${label.toLowerCase()}`}</Text>
          </Pressable>
        );
      })}
    </ScrollView>
  );
}

const field = { borderWidth: 1, borderColor: colors.border, borderRadius: 10, padding: 10, fontSize: 16, flex: 1 } as const;

function PropertyRow({ p, onPress }: { p: PropertyCard; onPress: () => void }) {
  const facts = factsLine(p);
  return (
    <Pressable onPress={onPress} accessibilityRole="button" accessibilityLabel={p.title}>
      <Card>
        {p.primaryImageUrl ? <Image source={{ uri: p.primaryImageUrl }} accessibilityLabel={p.title} style={{ height: 160, borderRadius: 8, marginBottom: 8, backgroundColor: colors.bg }} /> : null}
        <Text style={{ fontWeight: '700', color: colors.text, fontSize: 18 }}>{priceOf(p)}</Text>
        {p.negotiable ? <Text style={{ color: colors.muted }}>Negotiable</Text> : null}
        <Text style={{ fontWeight: '600', color: colors.text }}>{p.title}</Text>
        <Text style={{ color: colors.muted }}>
          {purposeLabel(p.purpose)} · {typeLabel(p.propertyType)} · {locationLabel(p.location)}
        </Text>
        {facts ? <Text style={{ color: colors.muted }}>{facts}</Text> : null}
        {p.status !== 'PUBLISHED' ? <Text style={{ color: colors.errText, fontWeight: '600' }}>{statusLabel(p.status)}</Text> : null}
      </Card>
    </Pressable>
  );
}

/**
 * Real Estate discovery. Searching, filtering and paging are requested from the API
 * (GET /properties); this screen never filters, ranks or values what came back, and
 * shows each price in the listing's own currency, never converted.
 */
export function PropertiesScreen({ initial }: { initial?: PropertyFilters } = {}) {
  const router = useRouter();
  const [text, setText] = useState(initial?.q ?? '');
  const [q, setQ] = useState(initial?.q ?? '');
  const [purpose, setPurpose] = useState<ListingPurpose | undefined>(initial?.purpose);
  const [propertyType, setPropertyType] = useState<PropertyType | undefined>(initial?.propertyType);
  const [district, setDistrict] = useState<District | undefined>(initial?.district);
  const [bedrooms, setBedrooms] = useState(initial?.bedrooms ?? '');
  const [priceMin, setPriceMin] = useState(initial?.priceMin ?? '');
  const [priceMax, setPriceMax] = useState(initial?.priceMax ?? '');
  const [currency, setCurrency] = useState<'BZD' | 'USD'>(initial?.currency ?? 'BZD');
  const [paged, setPaged] = useState<PropertyPage | null>(null);
  const [error, setError] = useState<unknown | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const seq = useRef(0);

  useEffect(() => {
    const t = setTimeout(() => setQ(text), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [text]);

  const filters: PropertyFilters = { q, purpose, propertyType, district, bedrooms, priceMin, priceMax, currency };
  const bad = invalidNumericFields(filters);
  const filterKey = JSON.stringify(filters);

  const loadFirst = useCallback(async () => {
    if (invalidNumericFields(filters).length) return; // the API would fail on it; the message says why
    const mine = ++seq.current;
    setLoading(true);
    setLoadingMore(false);
    try {
      const res = await api.search(filters, 1);
      if (mine !== seq.current) return;
      setPaged(appendProperties(null, res));
      setError(null);
    } catch (e) {
      if (mine !== seq.current) return;
      setError(e);
    } finally {
      if (mine === seq.current) setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filterKey]);

  useEffect(() => {
    setPaged(null);
    void loadFirst();
  }, [loadFirst]);

  async function loadMore() {
    if (!paged || loading || loadingMore || !hasMoreProperties(paged)) return;
    const mine = seq.current;
    setLoadingMore(true);
    try {
      const res = await api.search(filters, paged.page + 1);
      if (mine !== seq.current) return;
      setPaged((cur) => appendProperties(cur, res));
    } catch (e) {
      if (mine === seq.current) setError(e);
    } finally {
      if (mine === seq.current) setLoadingMore(false);
    }
  }

  const resolved = { ...resolveView<PropertyPage>({ data: paged, error, loading }, (d) => d.items.length === 0), error };
  const filtered = Boolean(q || purpose || propertyType || district || bedrooms || priceMin || priceMax);
  const hasPrice = Boolean(priceMin.trim() || priceMax.trim());

  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      <ScrollView style={{ flexGrow: 0, maxHeight: 440, backgroundColor: '#fff' }} contentContainerStyle={{ padding: 12 }}>
        <View style={{ flexDirection: 'row', marginBottom: 8 }}>
          <View style={{ flex: 1, marginRight: 6 }}><Button label="Saved" variant="secondary" onPress={() => router.push('/property-seeker/saved' as never)} /></View>
          <View style={{ flex: 1, marginRight: 6 }}><Button label="Inquiries" variant="secondary" onPress={() => router.push('/property-seeker/enquiries' as never)} /></View>
          <View style={{ flex: 1 }}><Button label="Viewings" variant="secondary" onPress={() => router.push('/property-seeker/viewings' as never)} /></View>
        </View>
        <View style={{ flexDirection: 'row', marginBottom: 8 }}>
          <View style={{ flex: 1, marginRight: 6 }}><Button label="Saved searches" variant="secondary" onPress={() => router.push('/property-seeker/saved-searches' as never)} /></View>
          <View style={{ flex: 1 }}><Button label="Recently viewed" variant="secondary" onPress={() => router.push('/property-seeker/recent' as never)} /></View>
        </View>
        <TextInput placeholder="Search properties" value={text} onChangeText={setText} autoCapitalize="none" returnKeyType="search" accessibilityLabel="Search properties" style={{ ...field, flex: 0 }} />
        <Chips label="Purpose" options={LISTING_PURPOSES} value={purpose} onChange={setPurpose} text={purposeLabel} />
        <Chips label="Type" options={PROPERTY_TYPES} value={propertyType} onChange={setPropertyType} text={typeLabel} />
        <Chips label="District" options={DISTRICTS} value={district} onChange={setDistrict} text={(d) => DISTRICT_LABELS[d]} />
        <View style={{ flexDirection: 'row', marginTop: 8 }}>
          <TextInput placeholder={`Min price (${currency === 'USD' ? 'US$' : 'BZ$'})`} value={priceMin} onChangeText={setPriceMin} keyboardType="numeric" accessibilityLabel="Minimum price" style={{ ...field, marginRight: 8 }} />
          <TextInput placeholder={`Max price (${currency === 'USD' ? 'US$' : 'BZ$'})`} value={priceMax} onChangeText={setPriceMax} keyboardType="numeric" accessibilityLabel="Maximum price" style={field} />
        </View>
        {hasPrice ? <Chips label="Currency" options={['BZD', 'USD'] as const} value={currency} onChange={(c) => setCurrency(c ?? 'BZD')} text={(c) => (c === 'USD' ? 'US$' : 'BZ$')} /> : null}
        <TextInput placeholder="Bedrooms (minimum)" value={bedrooms} onChangeText={setBedrooms} keyboardType="numeric" accessibilityLabel="Minimum bedrooms" style={{ ...field, flex: 0, marginTop: 8 }} />
        {bad.length ? <Text accessibilityRole="alert" style={{ color: colors.errText, marginTop: 6 }}>Use plain numbers for price and bedrooms (no letters).</Text> : null}
        {!bad.length ? <SaveSearchPanel filters={filters} /> : null}
      </ScrollView>

      <FlatList
        data={paged?.items ?? []}
        keyExtractor={(p) => p.id}
        contentContainerStyle={{ padding: 16, flexGrow: 1 }}
        renderItem={({ item }) => <PropertyRow p={item} onPress={() => router.push(`/realestate/${item.slug}` as never)} />}
        ListHeaderComponent={
          <>
            {paged && !bad.length ? <Text style={{ color: colors.muted, marginBottom: 8 }}>{`${paged.total} propert${paged.total === 1 ? 'y' : 'ies'} found`}</Text> : null}
            <AsyncView resolved={resolved} onRetry={() => void loadFirst()} empty={{ title: filtered ? 'No properties match' : 'No properties are listed right now', body: filtered ? 'Try widening or clearing the filters.' : 'Check back soon.' }}>
              {null}
            </AsyncView>
          </>
        }
        ListFooterComponent={
          loadingMore ? <LoadingState label="Loading more…" /> : paged && hasMoreProperties(paged) ? <Button label="Load more" variant="secondary" onPress={() => void loadMore()} /> : null
        }
      />
    </View>
  );
}
