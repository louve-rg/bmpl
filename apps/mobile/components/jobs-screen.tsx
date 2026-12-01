import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'expo-router';
import { FlatList, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { AsyncView, Button, Card, colors, LoadingState } from './ui';
import { mobileApi } from '../lib/api';
import {
  appendJobs,
  employmentText,
  hasMoreJobs,
  jobsApi,
  locationText,
  salaryText,
  type JobCard,
  type JobCategory,
  type JobPage,
} from '../lib/jobs';
import { resolveView } from '../lib/resource-state';

const api = jobsApi(mobileApi);
const SEARCH_DEBOUNCE_MS = 400;

function JobRow({ j, onPress }: { j: JobCard; onPress: () => void }) {
  const salary = salaryText(j.salary);
  return (
    <Pressable onPress={onPress} accessibilityRole="button" accessibilityLabel={j.title}>
      <Card>
        <Text style={{ fontWeight: '700', color: colors.text }}>{j.title}</Text>
        <Text style={{ color: colors.muted }}>{j.company.name}</Text>
        <Text style={{ color: colors.muted }}>
          {locationText(j)} · {employmentText(j)}
        </Text>
        {salary ? <Text style={{ color: colors.text, marginTop: 4 }}>{salary}</Text> : null}
      </Card>
    </Pressable>
  );
}

/**
 * Belize Connect job discovery. Search and category filtering and paging are
 * requested from the API (GET /jobs); this screen never filters or sorts what
 * came back, and shows exactly the salary the API chose to send.
 */
export function JobsScreen() {
  const router = useRouter();
  const [text, setText] = useState('');
  const [q, setQ] = useState('');
  const [category, setCategory] = useState<string | null>(null);
  const [categories, setCategories] = useState<JobCategory[]>([]);
  const [paged, setPaged] = useState<JobPage | null>(null);
  const [error, setError] = useState<unknown | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const seq = useRef(0);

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
      const res = await api.search({ q, category: category ?? undefined }, 1);
      if (mine !== seq.current) return;
      setPaged(appendJobs(null, res));
      setError(null);
    } catch (e) {
      if (mine !== seq.current) return;
      setError(e);
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, [q, category]);

  useEffect(() => {
    setPaged(null); // a changed filter starts a fresh list
    void loadFirst();
  }, [loadFirst]);

  async function loadMore() {
    if (!paged || loading || loadingMore || !hasMoreJobs(paged)) return;
    const mine = seq.current;
    setLoadingMore(true);
    try {
      const res = await api.search({ q, category: category ?? undefined }, paged.page + 1);
      if (mine !== seq.current) return;
      setPaged((cur) => appendJobs(cur, res));
    } catch (e) {
      if (mine === seq.current) setError(e);
    } finally {
      if (mine === seq.current) setLoadingMore(false);
    }
  }

  const resolved = { ...resolveView<JobPage>({ data: paged, error, loading }, (d) => d.items.length === 0), error };
  const filtered = Boolean(q || category);

  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      <View style={{ backgroundColor: '#fff', padding: 12 }}>
        <TextInput
          placeholder="Search jobs"
          value={text}
          onChangeText={setText}
          autoCapitalize="none"
          returnKeyType="search"
          accessibilityLabel="Search jobs"
          style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 10, padding: 10, fontSize: 16 }}
        />
        <View style={{ marginTop: 8 }}>
          <Button label="My applications" variant="secondary" onPress={() => router.push('/belize-connect/applications' as never)} />
          <View style={{ marginTop: 8 }}>
            <Button label="My job-seeker profile" variant="secondary" onPress={() => router.push('/belize-connect/profile' as never)} />
          </View>
          <View style={{ marginTop: 8 }}>
            <Button label="Kinds of work I will do" variant="secondary" onPress={() => router.push('/belize-connect/work' as never)} />
          </View>
        </View>
        {categories.length > 0 ? (
          <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginTop: 4 }}>
            {[{ id: null as string | null, slug: null as string | null, name: 'All' }, ...categories].map((c) => {
              const on = c.slug === category;
              return (
                <Pressable
                  key={c.id ?? 'all'}
                  onPress={() => setCategory(c.slug)}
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
                  <Text style={{ color: on ? '#fff' : colors.text, fontWeight: '600' }}>{c.name}</Text>
                </Pressable>
              );
            })}
          </ScrollView>
        ) : null}
      </View>

      <FlatList
        data={paged?.items ?? []}
        keyExtractor={(j) => j.id}
        contentContainerStyle={{ padding: 16, flexGrow: 1 }}
        renderItem={({ item }) => <JobRow j={item} onPress={() => router.push(`/belize-connect/job/${item.slug}` as never)} />}
        ListHeaderComponent={
          <AsyncView
            resolved={resolved}
            onRetry={() => void loadFirst()}
            empty={{
              title: filtered ? 'No jobs match' : 'No jobs are listed right now',
              body: filtered ? 'Try a different search or clear the filter.' : 'Check back soon.',
            }}
          >
            {null}
          </AsyncView>
        }
        ListFooterComponent={
          loadingMore ? (
            <LoadingState label="Loading more…" />
          ) : paged && hasMoreJobs(paged) ? (
            <Button label="Load more" variant="secondary" onPress={() => void loadMore()} />
          ) : null
        }
      />
    </View>
  );
}
