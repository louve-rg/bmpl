import { useCallback, useRef, useState } from 'react';
import { Redirect, useFocusEffect, useRouter } from 'expo-router';
import { ActivityIndicator, Pressable, RefreshControl, ScrollView, Text, View } from 'react-native';
import { useAuth } from '../../lib/auth-context';
import { mobileApi } from '../../lib/api';
import { isNetworkError } from '../../lib/http';
import { driverApi } from '../../lib/driver-api';
import {
  JOB_VIEWS,
  VIEW_LABELS,
  formatFee,
  formatWindow,
  hubHoursSummary,
  type JobSummary,
  type JobView,
} from '../../lib/driver-legs';
import { useLiveHubHours } from '../../lib/use-live-hub-hours';
import { Banner, Card, colors } from '../../components/ui';
import { isShownSummary } from '../../lib/marketplace-delivery';
import { DriverAvailability } from '../../components/driver-availability';
import { DriverEligibility } from '../../components/driver-eligibility';

const api = driverApi(mobileApi);

const dayAndTime = (iso: string) => new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const timeOf = (d: Date) => d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });

function Place({ label, p, onRefreshHours }: { label: string; p: JobSummary['pickup']; onRefreshHours: () => void }) {
  // MDF-1776: additive — "· Terminal" and hours only ever add to this line,
  // never replace the name/area text that was already here.
  const live = useLiveHubHours(p.kind === 'HUB' ? p.hours : null, onRefreshHours);
  const summary = p.kind === 'HUB' ? hubHoursSummary(live.hours, live.stale, live.selfUpdating) : null;
  return (
    <View>
      <Text style={{ color: colors.text, marginTop: 2 }}>
        <Text style={{ color: colors.muted }}>{label} </Text>
        {p.name ?? p.area ?? '—'}
        {p.name && p.area ? `, ${p.area}` : ''}
        {p.kind === 'HUB' ? <Text style={{ color: colors.muted }}> · Terminal</Text> : null}
      </Text>
      {summary ? (
        <Text style={{ color: summary.tone === 'open' ? '#047857' : '#b45309', fontWeight: '600', fontSize: 13 }}>
          {summary.text}
        </Text>
      ) : null}
    </View>
  );
}

export default function Jobs() {
  const { me } = useAuth();
  const router = useRouter();
  const [view, setView] = useState<JobView>('assigned');
  const [jobs, setJobs] = useState<JobSummary[] | null>(null);
  const [counts, setCounts] = useState<Partial<Record<JobView, number>>>({});
  const [error, setError] = useState<{ offline: boolean; message: string } | null>(null);
  const [loadedAt, setLoadedAt] = useState<Date | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [eligibilityKey, setEligibilityKey] = useState(0);
  const seq = useRef(0);
  // Until the driver picks a tab, open the first one that has work in it.
  const chosen = useRef(false);

  const load = useCallback(async (v: JobView) => {
    const mine = ++seq.current;
    setRefreshing(true);
    try {
      // A badge counts what its tab SHOWS, so every tab's list is read. The server's counts route
      // also counts marketplace and unclaimed work, which this screen hides.
      const lists = await Promise.all(JOB_VIEWS.map((x) => (x === v ? api.list(x) : api.list(x).catch(() => null))));
      if (mine !== seq.current) return;
      const c: Partial<Record<JobView, number>> = {};
      JOB_VIEWS.forEach((x, i) => {
        const l = lists[i];
        if (l) c[x] = l.filter(isShownSummary).length;
      });
      setJobs(lists[JOB_VIEWS.indexOf(v)]!);
      setCounts(c);
      if (!chosen.current && c[v] === 0) {
        const next = (['active', 'assigned', 'available'] as JobView[]).find((x) => (c[x] ?? 0) > 0);
        if (next) {
          chosen.current = true;
          setView(next);
          return;
        }
      }
      setLoadedAt(new Date());
      setError(null);
    } catch (e) {
      if (mine !== seq.current) return;
      // Keep the last list on screen; say plainly that it is stale and why.
      setError({
        offline: isNetworkError(e),
        message: isNetworkError(e) ? 'No connection.' : ((e as Error).message ?? 'Could not load your jobs.'),
      });
    } finally {
      if (mine === seq.current) setRefreshing(false);
    }
  }, []);

  /** MDF-1783: out-of-date terminal hours re-read the list on their own; one stable function for every row. */
  const refreshHours = useCallback(() => void load(view), [load, view]);

  useFocusEffect(
    useCallback(() => {
      void load(view);
    }, [load, view]),
  );

  if (!me) return <Redirect href="/login" />;

  function pick(v: JobView) {
    chosen.current = true;
    setView(v);
    setJobs(null);
    setError(null);
  }

  const legs = (jobs ?? []).filter(isShownSummary);
  const hidden = (jobs ?? []).length - legs.length;

  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      <View style={{ flexDirection: 'row', backgroundColor: '#fff', paddingHorizontal: 8 }}>
        {JOB_VIEWS.map((v) => {
          const on = v === view;
          return (
            <Pressable
              key={v}
              onPress={() => pick(v)}
              accessibilityRole="tab"
              style={{
                flex: 1,
                minHeight: 48,
                alignItems: 'center',
                justifyContent: 'center',
                borderBottomWidth: 3,
                borderBottomColor: on ? colors.brand : 'transparent',
              }}
            >
              <Text style={{ fontWeight: '700', color: on ? colors.brand : colors.muted, fontSize: 13 }}>
                {VIEW_LABELS[v]}
                {counts[v] === undefined ? '' : ` (${counts[v]})`}
              </Text>
            </Pressable>
          );
        })}
      </View>

      <ScrollView
        contentContainerStyle={{ padding: 16 }}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void load(view)} />}
      >
        <DriverAvailability onChanged={() => setEligibilityKey((k) => k + 1)} />
        <DriverEligibility refreshKey={eligibilityKey} />
        {error ? (
          <Banner
            tone={error.offline ? 'warn' : 'error'}
            actionLabel="Try again"
            onAction={() => void load(view)}
          >
            {error.message}
            {jobs && loadedAt ? ` Showing the list as of ${timeOf(loadedAt)}; it may be out of date.` : ''}
          </Banner>
        ) : null}

        {jobs === null && !error ? <ActivityIndicator style={{ marginTop: 32 }} /> : null}

        {jobs !== null && legs.length === 0 && hidden === 0 ? (
          <Text style={{ color: colors.muted, textAlign: 'center', marginTop: 32 }}>
            Nothing {VIEW_LABELS[view].toLowerCase()} right now.
          </Text>
        ) : null}

        {legs.map((j) => (
          <Pressable key={j.id} onPress={() => router.push(j.kind === 'MARKETPLACE' ? `/deliveries/${j.id}` : `/jobs/${j.id}`)} accessibilityRole="button">
            <Card>
              <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
                <Text style={{ fontWeight: '700', color: colors.text }}>{j.reference}</Text>
                <Text style={{ fontWeight: '600', color: colors.text }}>{formatFee(j.feeMinor, j.currency)}</Text>
              </View>
              <Text style={{ color: colors.brand, fontWeight: '600', marginTop: 2 }}>
                {j.kindLabel} · {j.statusLabel}
              </Text>
              <Place label="From" p={j.pickup} onRefreshHours={refreshHours} />
              <Place label="To" p={j.dropoff} onRefreshHours={refreshHours} />
              {j.load ? <Text style={{ color: colors.muted, marginTop: 4 }}>{j.load}</Text> : null}
              {view === 'available' && j.offerExpiresAt ? (
                <Text style={{ color: colors.warnText, fontWeight: '600', marginTop: 4 }}>Offer expires {dayAndTime(j.offerExpiresAt)}</Text>
              ) : null}
              {(j.availabilityWindows ?? []).map((w, i) => (
                <Text key={i} style={{ color: colors.muted, marginTop: 2 }}>
                  {w.role === 'SENDER' ? 'Pickup window' : 'Delivery window'}: {formatWindow(w)}
                </Text>
              ))}
            </Card>
          </Pressable>
        ))}

        {hidden > 0 ? (
          <Text style={{ color: colors.muted, marginTop: 8 }}>
            {legs.length === 0
              ? `${hidden} ${hidden === 1 ? 'job here is unclaimed work' : 'jobs here are unclaimed work'}, which you handle on the website. Not shown here.`
              : `${hidden} more ${hidden === 1 ? 'job is' : 'jobs are'} unclaimed work, which you handle on the website. Not shown here.`}
          </Text>
        ) : null}
      </ScrollView>
    </View>
  );
}
