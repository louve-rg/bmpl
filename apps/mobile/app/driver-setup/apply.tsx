import { useRouter } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { Banner, Button, Card, colors, ErrorState, LoadingState } from '../../components/ui';
import { Field } from '../../components/form';
import { mobileApi } from '../../lib/api';
import { errorMessage } from '../../lib/http';
import { chooseDocument, choosePhoto, fileProblem, UPLOAD_LIMITS, uploadFile, type PickedFile } from '../../lib/files';

const ROLE = 'DELIVERY_DRIVER';

interface Applicable {
  roleCode: string;
  requiredDocuments: string[];
  status: string | null;
  canApply: boolean;
}
interface Application {
  id: string;
  roleCode: string;
  status: string;
  reviews: Array<{ note: string | null }>;
}

const STATUS: Record<string, string> = {
  PENDING: 'Your application is under review.',
  MORE_INFO_REQUIRED: 'The reviewer needs more information.',
  APPROVED: 'You are an approved delivery driver.',
  SUSPENDED: 'Your driver role is suspended.',
  REJECTED: 'Your last application was not approved.',
  REVOKED: 'Your driver role was removed.',
};

/** The delivery driver application: the documents the role lists, sent to the existing /roles routes. */
export default function DriverApplicationScreen() {
  const router = useRouter();
  const [role, setRole] = useState<Applicable | null>(null);
  const [application, setApplication] = useState<Application | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [files, setFiles] = useState<Record<string, PickedFile>>({});
  /** Keys already stored, by file, so trying again does not upload the same file twice. */
  const [keys] = useState(() => new Map<PickedFile, string>());
  const [reply, setReply] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const [roles, applications] = await Promise.all([
        mobileApi.get<Applicable[]>('/roles/applicable'),
        mobileApi.get<Application[]>('/roles/applications'),
      ]);
      const mine = roles.find((r) => r.roleCode === ROLE);
      if (!mine) throw new Error('The driver application is not available.');
      setRole(mine);
      setApplication(applications.find((a) => a.roleCode === ROLE) ?? null);
    } catch (e) {
      setLoadError(e);
    }
  }, []);
  useEffect(() => void load(), [load]);

  if (loadError) return <ErrorState error={loadError} onRetry={() => void load()} />;
  if (!role) return <LoadingState />;

  async function attach(slot: string, choose: () => Promise<PickedFile | null>) {
    setError(null);
    try {
      const file = await choose();
      if (!file) return;
      const problem = fileProblem(file, 'document');
      if (problem) return setError(problem);
      setFiles((now) => ({ ...now, [slot]: file }));
    } catch (e) {
      setError(errorMessage(e, 'Could not open your files.'));
    }
  }

  async function store(slot: string, file: PickedFile): Promise<string> {
    const stored = keys.get(file);
    if (stored) return stored;
    try {
      const key = await uploadFile(mobileApi, `/roles/applications/${ROLE}/documents/upload`, file, 'document');
      keys.set(file, key);
      return key;
    } catch (e) {
      throw new Error(`${slot} was not uploaded: ${errorMessage(e)}`);
    }
  }

  async function send(slots: string[], post: (documentKeys: string[]) => Promise<unknown>, done: string) {
    if (busy) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    let uploaded = false;
    try {
      const documentKeys: string[] = [];
      for (const slot of slots) documentKeys.push(await store(slot, files[slot]!));
      uploaded = true;
      await post(documentKeys);
      setMessage(done);
      setFiles({});
      setReply('');
      await load();
    } catch (e) {
      setError(`${errorMessage(e, 'That did not go through.')}${uploaded ? '' : ' Your application has not been submitted.'}`);
    } finally {
      setBusy(false);
    }
  }

  function apply() {
    const missing = role!.requiredDocuments.filter((d) => !files[d]);
    if (missing.length) return setError(`Still to attach: ${missing.join(', ')}.`);
    void send(
      role!.requiredDocuments,
      (documentKeys) => mobileApi.post('/roles/applications', { roleCode: ROLE, documentKeys }),
      'Your application was submitted for review.',
    );
  }

  const slot = (name: string) => (
    <Card key={name}>
      <Text style={{ color: colors.text, fontWeight: '700' }}>{name}</Text>
      {files[name] ? <Text style={{ color: colors.okText, marginTop: 4 }}>{`Attached for ${name}: ${files[name]!.name}`}</Text> : null}
      <View style={{ flexDirection: 'row', marginTop: 8 }}>
        <View style={{ flex: 1, marginRight: 6 }}>
          <Button label="Choose a file" accessibilityLabel={`Choose a file: ${name}`} variant="secondary" disabled={busy} onPress={() => void attach(name, chooseDocument)} />
        </View>
        <View style={{ flex: 1 }}>
          <Button label="Choose a photo" accessibilityLabel={`Choose a photo: ${name}`} variant="secondary" disabled={busy} onPress={() => void attach(name, choosePhoto)} />
        </View>
      </View>
    </Card>
  );

  const note = [...(application?.reviews ?? [])].reverse().find((r) => r.note)?.note;
  const awaiting = application?.status === 'MORE_INFO_REQUIRED';
  const status = awaiting ? 'MORE_INFO_REQUIRED' : role.status;

  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.bg }} contentContainerStyle={{ padding: 16 }}>
      {message ? <Banner tone="info">{message}</Banner> : null}
      {status ? <Text style={{ color: colors.text, fontWeight: '700', marginBottom: 8 }}>{STATUS[status] ?? status}</Text> : null}
      {note ? <Banner tone="warn">{`Reviewer: ${note}`}</Banner> : null}

      <View style={{ marginBottom: 12 }}>
        <Button label="My details and licence" variant="secondary" onPress={() => router.push('/driver-setup/profile' as never)} />
        <View style={{ marginTop: 8 }}>
          <Button label="My vehicles" variant="secondary" onPress={() => router.push('/driver-setup/vehicles' as never)} />
        </View>
      </View>

      {role.canApply ? (
        <View>
          <Text style={{ color: colors.muted, marginBottom: 8 }}>{`Each file: ${UPLOAD_LIMITS.document.text}.`}</Text>
          {role.requiredDocuments.map(slot)}
          {error ? <Banner tone="error">{error}</Banner> : null}
          <Button label="Submit application" busy={busy} onPress={apply} />
        </View>
      ) : null}

      {awaiting ? (
        <View>
          <Text style={{ color: colors.muted, marginBottom: 8 }}>{`A file is optional: ${UPLOAD_LIMITS.document.text}.`}</Text>
          <Field label="Your reply to the reviewer" value={reply} onChange={setReply} />
          {slot('Your reply')}
          {error ? <Banner tone="error">{error}</Banner> : null}
          <Button
            label="Send reply"
            busy={busy}
            disabled={!reply.trim()}
            onPress={() =>
              void send(
                files['Your reply'] ? ['Your reply'] : [],
                (documentKeys) => mobileApi.post(`/roles/applications/${application!.id}/more-info`, { message: reply.trim(), documentKeys }),
                'Your reply was sent.',
              )
            }
          />
        </View>
      ) : null}
    </ScrollView>
  );
}
