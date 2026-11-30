import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'expo-router';
import { FlatList, Image, Pressable, Switch, Text, TextInput, View } from 'react-native';
import { AsyncView, Card, colors, LoadingState } from './ui';
import { mobileApi } from '../lib/api';
import {
  appendPage,
  emptyPaged,
  hasMorePages,
  marketplaceApi,
  priceView,
  type CategoryNode,
  type PagedItems,
  type ProductCard,
} from '../lib/marketplace';
import { resolveView } from '../lib/resource-state';

const api = marketplaceApi(mobileApi);
const SEARCH_DEBOUNCE_MS = 400;

export function ProductThumb({ url, size }: { url: string | null; size: number }) {
  return url ? (
    <Image source={{ uri: url }} style={{ width: size, height: size, borderRadius: 8, backgroundColor: colors.bg }} />
  ) : (
    <View
      style={{ width: size, height: size, borderRadius: 8, backgroundColor: colors.bg, alignItems: 'center', justifyContent: 'center' }}
    >
      <Text style={{ color: colors.muted, fontSize: 11 }}>No photo</Text>
    </View>
  );
}

function ProductRow({ p, onPress }: { p: ProductCard; onPress: () => void }) {
  const price = priceView(p);
  return (
    <Pressable onPress={onPress} accessibilityRole="button" accessibilityLabel={p.title}>
      <Card>
        <View style={{ flexDirection: 'row', gap: 12 }}>
          <ProductThumb url={p.primaryImageUrl} size={72} />
          <View style={{ flex: 1 }}>
            <Text style={{ fontWeight: '700', color: colors.text }} numberOfLines={2}>
              {p.title}
            </Text>
            <Text style={{ color: colors.muted }} numberOfLines={1}>
              {p.vendor.businessName} · {p.category.name}
            </Text>
            <Text style={{ marginTop: 4, color: colors.text, fontWeight: '600' }}>
              {price.current}
              {price.was ? <Text style={{ color: colors.muted, textDecorationLine: 'line-through' }}> {price.was}</Text> : null}
            </Text>
            {!p.inStock ? <Text style={{ color: colors.errText }}>Out of stock</Text> : null}
          </View>
        </View>
      </Card>
    </Pressable>
  );
}

/**
 * Customer marketplace browse. Search, category and in-stock filtering and
 * paging are all requested from the API (GET /marketplace/products); this
 * screen never filters or sorts what came back.
 */
export function ShopScreen() {
  const router = useRouter();
  const [text, setText] = useState('');
  const [q, setQ] = useState('');
  const [categoryId, setCategoryId] = useState<string | null>(null);
  const [inStock, setInStock] = useState(false);
  const [categories, setCategories] = useState<CategoryNode[]>([]);
  const [paged, setPaged] = useState<PagedItems>(emptyPaged);
  const [error, setError] = useState<unknown | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const seq = useRef(0);

  // Debounce the text; the API is asked once typing pauses.
  useEffect(() => {
    const t = setTimeout(() => setQ(text), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [text]);

  useEffect(() => {
    // Categories are a nicety: failing to load them never blocks browsing.
    api.categories().then(setCategories).catch(() => {});
  }, []);

  const loadFirst = useCallback(async () => {
    const mine = ++seq.current;
    setLoading(true);
    setLoadingMore(false);
    try {
      const res = await api.list({ q, categoryId, inStock }, 1);
      if (mine !== seq.current) return;
      setPaged(appendPage(emptyPaged, res));
      setError(null);
    } catch (e) {
      if (mine !== seq.current) return;
      setError(e);
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, [q, categoryId, inStock]);

  useEffect(() => {
    // A changed filter starts a fresh list; the old items must not linger under new filters.
    setPaged(emptyPaged);
    void loadFirst();
  }, [loadFirst]);

  async function loadMore() {
    if (loading || loadingMore || paged.page === 0 || !hasMorePages(paged)) return;
    const mine = seq.current;
    setLoadingMore(true);
    try {
      const res = await api.list({ q, categoryId, inStock }, paged.page + 1);
      if (mine !== seq.current) return;
      setPaged((cur) => appendPage(cur, res));
      setError(null);
    } catch (e) {
      if (mine === seq.current) setError(e);
    } finally {
      if (mine === seq.current) setLoadingMore(false);
    }
  }

  const resolved = {
    ...resolveView<PagedItems>(
      { data: paged.page > 0 ? paged : null, error, loading },
      (d) => d.items.length === 0,
    ),
    error,
  };

  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      <View style={{ backgroundColor: '#fff', padding: 12 }}>
        <TextInput
          placeholder="Search products"
          value={text}
          onChangeText={setText}
          autoCapitalize="none"
          returnKeyType="search"
          accessibilityLabel="Search products"
          style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 10, padding: 10, fontSize: 16 }}
        />
        <Pressable
          onPress={() => router.push('/cart' as never)}
          accessibilityRole="button"
          style={{ minHeight: 44, justifyContent: 'center', alignSelf: 'flex-end' }}
        >
          <Text style={{ color: colors.brand, fontWeight: '700' }}>View cart</Text>
        </Pressable>
        {categories.length > 0 ? (
          <FlatList
            horizontal
            showsHorizontalScrollIndicator={false}
            data={[{ id: null as string | null, name: 'All' }, ...categories]}
            keyExtractor={(c) => c.id ?? 'all'}
            style={{ marginTop: 10 }}
            renderItem={({ item }) => {
              const on = item.id === categoryId;
              return (
                <Pressable
                  onPress={() => setCategoryId(item.id)}
                  accessibilityRole="button"
                  accessibilityState={{ selected: on }}
                  style={{
                    paddingHorizontal: 14,
                    minHeight: 40,
                    justifyContent: 'center',
                    borderRadius: 20,
                    marginRight: 8,
                    backgroundColor: on ? colors.brand : colors.bg,
                  }}
                >
                  <Text style={{ color: on ? '#fff' : colors.text, fontWeight: '600' }}>{item.name}</Text>
                </Pressable>
              );
            }}
          />
        ) : null}
        <View style={{ flexDirection: 'row', alignItems: 'center', marginTop: 8 }}>
          <Switch value={inStock} onValueChange={setInStock} accessibilityLabel="In stock only" />
          <Text style={{ marginLeft: 8, color: colors.text }}>In stock only</Text>
        </View>
      </View>

      <FlatList
        data={paged.items}
        keyExtractor={(p) => p.id}
        contentContainerStyle={{ padding: 16, flexGrow: 1 }}
        onEndReached={() => void loadMore()}
        onEndReachedThreshold={0.5}
        refreshing={loading && paged.page > 0}
        onRefresh={() => void loadFirst()}
        renderItem={({ item }) => <ProductRow p={item} onPress={() => router.push(`/products/${item.slug}` as never)} />}
        ListHeaderComponent={
          <AsyncView
            resolved={resolved}
            onRetry={() => void loadFirst()}
            empty={{
              title: q || categoryId || inStock ? 'No products match' : 'No products yet',
              body: q || categoryId || inStock ? 'Try a different search or clear the filters.' : undefined,
            }}
          >
            {null}
          </AsyncView>
        }
        ListFooterComponent={
          loadingMore ? (
            <LoadingState label="Loading more…" />
          ) : null
        }
      />
    </View>
  );
}
