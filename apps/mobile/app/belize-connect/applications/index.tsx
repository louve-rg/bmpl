import { useCallback } from 'react';
import { Stack, useFocusEffect, useRouter } from 'expo-router';
import { ScrollView } from 'react-native';
import { AsyncView, colors, ListRow } from '../../../components/ui';
import { mobileApi } from '../../../lib/api';
import { applicationStatusText, jobsApi } from '../../../lib/jobs';
import { useResource } from '../../../lib/use-resource';

const api = jobsApi(mobileApi);

/** The person's own applications, newest first, with the status the API holds. */
export default function ApplicationsScreen() {
  const router = useRouter();
  const res = useResource(api.applications, (a) => a.length === 0);
  useFocusEffect(
    useCallback(() => {
      void res.reload();
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []),
  );
  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.bg }}>
      <Stack.Screen options={{ title: 'My applications' }} />
      <AsyncView
        resolved={res}
        onRetry={() => void res.reload()}
        empty={{ title: 'You have not applied to any jobs yet', body: 'Jobs you apply to on BML show up here.' }}
      >
        {res.data?.map((a) => (
          <ListRow
            key={a.id}
            title={a.jobTitle}
            subtitle={`${a.company} · ${new Date(a.submittedAt).toLocaleDateString()}`}
            right={applicationStatusText(a.status)}
            onPress={() => router.push(`/belize-connect/applications/${a.id}` as never)}
          />
        ))}
      </AsyncView>
    </ScrollView>
  );
}
