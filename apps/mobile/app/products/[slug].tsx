import { useLocalSearchParams } from 'expo-router';
import { Image, ScrollView, Text, View } from 'react-native';
import { AsyncView, Card, colors, SectionLabel } from '../../components/ui';
import { mobileApi } from '../../lib/api';
import { availabilityLabel, marketplaceApi, priceView, type ProductDetail } from '../../lib/marketplace';
import { useResource } from '../../lib/use-resource';

const api = marketplaceApi(mobileApi);

/** Product detail: everything shown is what GET /marketplace/products/:slug returned. */
export default function ProductDetailScreen() {
  const { slug } = useLocalSearchParams<{ slug: string }>();
  const res = useResource(() => api.detail(String(slug)), () => false);
  const p = res.data;

  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.bg }} contentContainerStyle={{ padding: 16 }}>
      <AsyncView resolved={res} onRetry={() => void res.reload()} empty={{ title: 'Product not found' }}>
        {p ? <Detail p={p} /> : null}
      </AsyncView>
    </ScrollView>
  );
}

function Detail({ p }: { p: ProductDetail }) {
  const price = priceView(p);
  const images = p.images.filter((i) => i.url);
  return (
    <>
      {images.length > 0 ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: 12 }}>
          {images.map((i) => (
            <Image
              key={i.id}
              source={{ uri: i.url! }}
              accessibilityLabel={i.altText ?? p.title}
              style={{ width: 280, height: 280, borderRadius: 12, marginRight: 8, backgroundColor: '#fff' }}
            />
          ))}
        </ScrollView>
      ) : (
        <Card>
          <Text style={{ color: colors.muted }}>No photos for this product.</Text>
        </Card>
      )}

      <Text style={{ fontSize: 22, fontWeight: '700', color: colors.text }}>{p.title}</Text>
      {p.brand ? <Text style={{ color: colors.muted }}>{p.brand}</Text> : null}
      <Text style={{ fontSize: 20, fontWeight: '700', color: colors.text, marginTop: 8 }}>
        {price.current}
        {price.was ? <Text style={{ color: colors.muted, textDecorationLine: 'line-through', fontSize: 16 }}> {price.was}</Text> : null}
      </Text>
      <Text style={{ marginTop: 4, color: p.availability.outOfStock ? colors.errText : colors.okText, fontWeight: '600' }}>
        {availabilityLabel(p.availability)}
      </Text>
      <Text style={{ color: colors.muted, marginTop: 8 }}>
        Sold by {p.vendor.businessName} · {p.category.name}
      </Text>
      {p.ratingCount > 0 && p.ratingAverage != null ? (
        <Text style={{ color: colors.muted }}>
          Rated {p.ratingAverage.toFixed(1)} ({p.ratingCount})
        </Text>
      ) : null}

      {p.variants.length > 0 ? (
        <View style={{ marginTop: 16 }}>
          <SectionLabel>Options</SectionLabel>
          <Card>
            {p.variants.map((v) => {
              const vp = priceView({ priceMinor: v.priceMinor, salePriceMinor: v.salePriceMinor, currency: p.currency });
              return (
                <View key={v.id} style={{ paddingVertical: 6 }}>
                  <Text style={{ color: colors.text, fontWeight: '600' }}>{v.title}</Text>
                  <Text style={{ color: colors.muted }}>
                    {v.priceMinor == null && v.salePriceMinor == null ? 'Same price as the product' : vp.current}
                    {' · '}
                    {availabilityLabel(v.availability)}
                  </Text>
                </View>
              );
            })}
          </Card>
        </View>
      ) : null}

      <View style={{ marginTop: 16 }}>
        <SectionLabel>About this product</SectionLabel>
        <Text style={{ color: colors.text }}>{p.description?.trim() ? p.description : 'No description provided.'}</Text>
      </View>
    </>
  );
}
