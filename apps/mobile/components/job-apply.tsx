import { useEffect, useState } from 'react';
import { Linking, Pressable, Text, TextInput, View } from 'react-native';
import { useRouter } from 'expo-router';
import { JOB_APPLICATION_STATUS_LABELS, type JobApplicationStatus } from '@bmpl/shared';
import { Banner, Button, colors, SectionLabel } from './ui';
import { mobileApi } from '../lib/api';
import {
  REQUIRED_MISSING_MESSAGE,
  YES_NO_ANSWERS,
  applyErrorText,
  buildSubmission,
  isDuplicateApplication,
  unanswered,
  type AnswerMap,
} from '../lib/job-apply';
import { jobsApi, type JobDetail, type JobQuestion } from '../lib/jobs';

const api = jobsApi(mobileApi);
const input = { borderWidth: 1, borderColor: colors.border, borderRadius: 10, padding: 10, fontSize: 16, backgroundColor: '#fff' } as const;

/**
 * Apply from the job detail screen. Shown only while the listing is taking applications
 * (the screen decides that from the server's `availability`). Collects a cover letter and
 * the answers to the job's screening questions; every refusal is the server's own message.
 */
export function JobApplyPanel({ job }: { job: JobDetail }) {
  const router = useRouter();
  const [existing, setExisting] = useState<{ id: string; status: JobApplicationStatus } | null>(null);
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState(false);

  useEffect(() => {
    let live = true;
    // Already applied (and not withdrawn)? Show its status instead of a second Apply. A withdrawn one may re-apply.
    api
      .applications()
      .then((list) => {
        const mine = list.find((a) => a.jobSlug === job.slug && a.status !== 'WITHDRAWN');
        if (live && mine) setExisting({ id: mine.id, status: mine.status });
      })
      .catch(() => {
        /* the server still refuses a duplicate; the button just stays */
      });
    return () => {
      live = false;
    };
  }, [job.slug]);

  const goApplications = () => router.push('/belize-connect/applications' as never);

  if (done) {
    return (
      <View>
        <Banner tone="info">Application submitted.</Banner>
        <Button label="My applications" variant="secondary" onPress={goApplications} />
      </View>
    );
  }
  if (existing) {
    return (
      <View>
        <Banner tone="info">You applied: {JOB_APPLICATION_STATUS_LABELS[existing.status]}</Banner>
        <Button label="Track this application" variant="secondary" onPress={() => router.push(`/belize-connect/applications/${existing.id}` as never)} />
      </View>
    );
  }
  if (job.applicationMethod === 'EXTERNAL_URL' && job.externalUrl) {
    const url = job.externalUrl;
    return <Button label="Apply on company site" onPress={() => void Linking.openURL(url)} />;
  }
  if (job.applicationMethod === 'EMAIL' && job.applicationEmail) {
    const url = `mailto:${job.applicationEmail}?subject=${encodeURIComponent(`Application: ${job.title}`)}`;
    return <Button label="Apply by email" onPress={() => void Linking.openURL(url)} />;
  }
  if (!open) return <Button label="Apply now" onPress={() => setOpen(true)} />;
  return <ApplyForm job={job} onSubmitted={() => setDone(true)} onCancel={() => setOpen(false)} onSeeApplications={goApplications} />;
}

function ApplyForm({
  job,
  onSubmitted,
  onCancel,
  onSeeApplications,
}: {
  job: JobDetail;
  onSubmitted: () => void;
  onCancel: () => void;
  onSeeApplications: () => void;
}) {
  const questions = job.questions ?? [];
  const [coverLetter, setCoverLetter] = useState('');
  const [answers, setAnswers] = useState<AnswerMap>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ text: string; duplicate: boolean } | null>(null);

  const setText = (qid: string, text: string) => setAnswers((p) => ({ ...p, [qid]: { text, choices: p[qid]?.choices ?? [] } }));
  const choose = (qid: string, c: string) => setAnswers((p) => ({ ...p, [qid]: { text: '', choices: [c] } }));
  const toggle = (qid: string, c: string) =>
    setAnswers((p) => {
      const cur = p[qid]?.choices ?? [];
      return { ...p, [qid]: { text: '', choices: cur.includes(c) ? cur.filter((x) => x !== c) : [...cur, c] } };
    });

  async function submit() {
    setError(null);
    if (unanswered(questions, answers).length > 0) {
      setError({ text: REQUIRED_MISSING_MESSAGE, duplicate: false });
      return;
    }
    setBusy(true);
    try {
      await api.apply(buildSubmission(job.id, questions, answers, coverLetter));
      onSubmitted();
    } catch (e) {
      setError({ text: applyErrorText(e), duplicate: isDuplicateApplication(e) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <View>
      {error ? (
        <Banner tone="error" actionLabel={error.duplicate ? 'See my applications' : undefined} onAction={error.duplicate ? onSeeApplications : undefined}>
          {error.text}
        </Banner>
      ) : null}
      <SectionLabel>Cover letter (optional)</SectionLabel>
      <TextInput
        value={coverLetter}
        onChangeText={setCoverLetter}
        multiline
        numberOfLines={5}
        accessibilityLabel="Cover letter"
        style={{ ...input, minHeight: 100, textAlignVertical: 'top', marginBottom: 12 }}
      />
      {questions.length > 0 ? <SectionLabel>Screening questions</SectionLabel> : null}
      {questions.map((q) => (
        <Question key={q.id} q={q} value={answers[q.id]} onText={(t) => setText(q.id, t)} onChoose={(c) => choose(q.id, c)} onToggle={(c) => toggle(q.id, c)} />
      ))}
      <Button label="Submit application" onPress={() => void submit()} busy={busy} />
      <View style={{ marginTop: 8 }}>
        <Button label="Cancel" variant="secondary" onPress={onCancel} />
      </View>
    </View>
  );
}

function Option({ label, on, kind, onPress }: { label: string; on: boolean; kind: 'radio' | 'check'; onPress: () => void }) {
  const mark = kind === 'radio' ? (on ? '◉' : '○') : on ? '☑' : '☐';
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole={kind === 'radio' ? 'radio' : 'checkbox'}
      accessibilityState={{ checked: on }}
      accessibilityLabel={label}
      style={{ minHeight: 44, flexDirection: 'row', alignItems: 'center' }}
    >
      <Text style={{ width: 28, color: colors.brand, fontSize: 18 }}>{mark}</Text>
      <Text style={{ color: colors.text, fontSize: 16 }}>{label}</Text>
    </Pressable>
  );
}

function Question({
  q,
  value,
  onText,
  onChoose,
  onToggle,
}: {
  q: JobQuestion;
  value: { text: string; choices: string[] } | undefined;
  onText: (t: string) => void;
  onChoose: (c: string) => void;
  onToggle: (c: string) => void;
}) {
  const label = `${q.prompt}${q.required ? ' *' : ''}`;
  const chosen = value?.choices ?? [];
  let body: JSX.Element;
  if (q.type === 'YES_NO') {
    body = (
      <View>
        {YES_NO_ANSWERS.map((o) => (
          <Option key={o} label={o} kind="radio" on={value?.text === o} onPress={() => onText(o)} />
        ))}
      </View>
    );
  } else if (q.type === 'SINGLE_CHOICE') {
    body = (
      <View>
        {(q.options ?? []).map((o) => (
          <Option key={o} label={o} kind="radio" on={chosen.includes(o)} onPress={() => onChoose(o)} />
        ))}
      </View>
    );
  } else if (q.type === 'MULTIPLE_CHOICE') {
    body = (
      <View>
        {(q.options ?? []).map((o) => (
          <Option key={o} label={o} kind="check" on={chosen.includes(o)} onPress={() => onToggle(o)} />
        ))}
      </View>
    );
  } else {
    body = (
      <TextInput
        value={value?.text ?? ''}
        onChangeText={onText}
        accessibilityLabel={label}
        multiline={q.type === 'LONG_TEXT'}
        numberOfLines={q.type === 'LONG_TEXT' ? 3 : 1}
        keyboardType={q.type === 'NUMBER' ? 'numeric' : 'default'}
        placeholder={q.type === 'DATE' ? 'YYYY-MM-DD' : undefined}
        autoCapitalize={q.type === 'DATE' || q.type === 'NUMBER' ? 'none' : 'sentences'}
        style={input}
      />
    );
  }
  return (
    <View style={{ marginBottom: 14 }}>
      <Text style={{ color: colors.text, fontWeight: '600', marginBottom: 4 }}>{label}</Text>
      {body}
    </View>
  );
}
