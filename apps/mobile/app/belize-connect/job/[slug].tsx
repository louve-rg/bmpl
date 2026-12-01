import { Stack, useLocalSearchParams } from 'expo-router';
import { ScrollView, Text, View } from 'react-native';
import { JobApplyPanel } from '../../../components/job-apply';
import { AsyncView, Card, colors, SectionLabel } from '../../../components/ui';
import { mobileApi } from '../../../lib/api';
import { closedNotice, employmentText, jobsApi, locationText, salaryText, type JobDetail } from '../../../lib/jobs';
import { useResource } from '../../../lib/use-resource';

const api = jobsApi(mobileApi);

function Block({ title, body }: { title: string; body: string | null }) {
  return body ? (
    <>
      <SectionLabel>{title}</SectionLabel>
      <Card>
        <Text style={{ color: colors.text }}>{body}</Text>
      </Card>
    </>
  ) : null;
}

/** One job, as GET /jobs/:slug returns it. Whether it takes applications is the server's `availability`. */
export default function JobDetailScreen() {
  const { slug } = useLocalSearchParams<{ slug: string }>();
  const res = useResource<JobDetail>(() => api.detail(String(slug)));
  const j = res.data;
  const notice = j ? closedNotice(j.availability) : null;
  const salary = j ? salaryText(j.salary) : null;

  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.bg }} contentContainerStyle={{ padding: 16 }}>
      <Stack.Screen options={{ title: j?.title ?? 'Job' }} />
      <AsyncView resolved={res} onRetry={() => void res.reload()} empty={{ title: 'Job not found' }}>
        {j ? (
          <>
            <Card>
              <Text style={{ color: colors.text, fontWeight: '700', fontSize: 18 }}>{j.title}</Text>
              <Text style={{ color: colors.muted }}>{j.company.name}</Text>
              <Text style={{ color: colors.muted }}>
                {locationText(j)} · {employmentText(j)}
              </Text>
              {salary ? <Text style={{ color: colors.text, marginTop: 6 }}>{salary}</Text> : null}
              {j.applicationDeadline ? (
                <Text style={{ color: colors.muted, marginTop: 4 }}>Apply by {new Date(j.applicationDeadline).toLocaleDateString()}</Text>
              ) : null}
            </Card>
            {notice ? (
              <View accessibilityRole="alert">
                <Text style={{ color: colors.errText, fontWeight: '600', marginVertical: 8 }}>{notice}</Text>
              </View>
            ) : (
              <View style={{ marginVertical: 8 }}>
                <JobApplyPanel job={j} />
              </View>
            )}
            <Block title="About the job" body={j.description} />
            <Block title="Responsibilities" body={j.responsibilities} />
            <Block title="Requirements" body={j.requirements} />
            <Block title="Preferred" body={j.preferredQualifications} />
            {j.benefits.length > 0 ? <Block title="Benefits" body={j.benefits.join('\n')} /> : null}
          </>
        ) : null}
      </AsyncView>
    </ScrollView>
  );
}
