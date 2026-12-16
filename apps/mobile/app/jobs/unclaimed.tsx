import { useCallback, useRef, useState } from 'react';
import { Redirect, useFocusEffect } from 'expo-router';
import { ActivityIndicator, RefreshControl, ScrollView, Text } from 'react-native';
import { useAuth } from '../../lib/auth-context';
import { mobileApi } from '../../lib/api';
import { driverApi } from '../../lib/driver-api';
import { errorMessage, isNetworkError } from '../../lib/http';
import type { JobSummary } from '../../lib/driver-legs';
import { useClaimJob } from '../../lib/use-claim-job';
import { JobCard } from '../../components/job-card';
import { Banner, colors } from '../../components/ui';

const api = driverApi(mobileApi);

/** The whole pool the driver qualifies for, including jobs they passed on (GET /driver/jobs/claimable). */
export default function UnclaimedJobs() {
  const { me } = useAuth();
  const [jobs, setJobs] = useState<JobSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const seq = useRef(0);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    setRefreshing(true);
    try {
      const list = await api.claimable();
      if (mine !== seq.current) return;
      setJobs(list);
      setError(null);
    } catch (e) {
      if (mine !== seq.current) return;
      setError(isNetworkError(e) ? 'No connection.' : errorMessage(e, 'Could not load unclaimed jobs.'));
    } finally {
      if (mine === seq.current) setRefreshing(false);
    }
  }, []);
  const refreshHours = useCallback(() => void load(), [load]);
  const claims = useClaimJob(load);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );

  if (!me) return <Redirect href="/login" />;

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: colors.bg }}
      contentContainerStyle={{ padding: 16 }}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void load()} />}
    >
      <Text style={{ color: colors.muted, marginBottom: 8 }}>
        Work automatic dispatch could not place, narrowed to what you qualify for.
      </Text>
      {claims.notice ? <Banner tone="info">{claims.notice}</Banner> : null}
      {error ? (
        <Banner tone="error" actionLabel="Try again" onAction={() => void load()}>
          {error}
          {jobs ? ' This list may be out of date.' : ''}
        </Banner>
      ) : null}
      {jobs === null && !error ? <ActivityIndicator style={{ marginTop: 32 }} /> : null}
      {jobs?.length === 0 && !error ? (
        <Text style={{ color: colors.muted, textAlign: 'center', marginTop: 32 }}>No unclaimed jobs right now.</Text>
      ) : null}
      {(jobs ?? []).map((j) => (
        <JobCard
          key={j.id}
          job={j}
          onRefreshHours={refreshHours}
          claim={{
            busy: claims.claimingId === j.id,
            disabled: claims.claimingId !== null,
            error: claims.errors[j.id],
            onClaim: () => void claims.claim(j),
          }}
        >
          {j.claim?.youPassed ? (
            <Text style={{ color: colors.warnText, marginTop: 4 }}>You passed on this one. You can still claim it.</Text>
          ) : null}
        </JobCard>
      ))}
    </ScrollView>
  );
}
