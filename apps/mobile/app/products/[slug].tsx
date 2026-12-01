import { useState } from 'react';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { Image, Pressable, ScrollView, Text, View } from 'react-native';
import { AsyncView, Banner, Button, Card, colors, SectionLabel } from '../../components/ui';
import { mobileApi } from '../../lib/api';
import { addState, cartApi, selectedPrice } from '../../lib/cart';
import { errorMessage } from '../../lib/http';
import { availabilityLabel, marketplaceApi, type ProductDetail } from '../../lib/marketplace';
import { useResource } from '../../lib/use-resource';

const api = marketplaceApi(mobileApi);
const cart = cartApi(mobileApi);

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
  const router = useRouter();
  const [variantId, setVariantId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [added, setAdded] = useState(false);

  const hasVariants = p.variants.length > 0;
  const selected = p.variants.find((v) => v.id === variantId) ?? null;
  // Price and availability follow the SELECTED variant, not the product default.
  const price = selectedPrice(p, selected);
  const availability = selected ? selected.availability : p.availability;
  const can = addState(hasVariants, selected, p.availability);
  const images = p.images.filter((i) => i.url);

  async function add() {
    if (!can.ok) return;
    setBusy(true);
    setError(null);
    setAdded(false);
    try {
      await cart.add(p.id, selected ? selected.id : null, 1);
      setAdded(true);
    } catch (e) {
      setError(errorMessage(e, 'Could not add to cart.'));
    } finally {
      setBusy(false);
    }
  }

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
      <Text style={{ marginTop: 4, color: availability.outOfStock ? colors.errText : colors.okText, fontWeight: '600' }}>
        {availabilityLabel(availability)}
      </Text>
      <Text style={{ color: colors.muted, marginTop: 8 }}>
        Sold by {p.vendor.businessName} · {p.category.name}
      </Text>
      {p.ratingCount > 0 && p.ratingAverage != null ? (
        <Text style={{ color: colors.muted }}>
          Rated {p.ratingAverage.toFixed(1)} ({p.ratingCount})
        </Text>
      ) : null}

      {hasVariants ? (
        <View style={{ marginTop: 16 }}>
          <SectionLabel>Choose an option</SectionLabel>
          {p.variants.map((v) => {
            const on = v.id === variantId;
            const vp = selectedPrice(p, v);
            return (
              <Pressable
                key={v.id}
                onPress={() => {
                  setVariantId(v.id);
                  setAdded(false);
                }}
                accessibilityRole="radio"
                accessibilityState={{ selected: on, disabled: false }}
                style={{
                  backgroundColor: '#fff',
                  borderRadius: 10,
                  borderWidth: 2,
                  borderColor: on ? colors.brand : colors.border,
                  padding: 12,
                  marginBottom: 8,
                  minHeight: 56,
                }}
              >
                <Text style={{ color: colors.text, fontWeight: '600' }}>{v.title}</Text>
                <Text style={{ color: colors.muted }}>
                  {vp.current} · {availabilityLabel(v.availability)}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}

      <View style={{ marginTop: 12 }}>
        {error ? <Banner tone="error">{error}</Banner> : null}
        {added ? (
          <Banner tone="info" actionLabel="View cart" onAction={() => router.push('/cart' as never)}>
            Added to your cart.
          </Banner>
        ) : null}
        <Button label={can.ok ? 'Add to cart' : (can.reason ?? 'Unavailable')} onPress={() => void add()} busy={busy} />
        {!can.ok ? (
          <Text style={{ color: colors.muted, marginTop: 6 }} accessibilityLiveRegion="polite">
            {can.reason}
          </Text>
        ) : null}
      </View>

      <View style={{ marginTop: 16 }}>
        <SectionLabel>About this product</SectionLabel>
        <Text style={{ color: colors.text }}>{p.description?.trim() ? p.description : 'No description provided.'}</Text>
      </View>
    </>
  );
}
