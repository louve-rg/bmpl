import { useCallback, useEffect, useState } from 'react';
import { Redirect, useLocalSearchParams, useRouter } from 'expo-router';
import { ActivityIndicator, Linking, ScrollView, Text, TextInput, View } from 'react-native';
import { useAuth } from '../../lib/auth-context';
import { mobileApi } from '../../lib/api';
import { ApiError, errorMessage, isNetworkError } from '../../lib/http';
import { choosePhoto, uploadFile } from '../../lib/files';
import { driverApi } from '../../lib/driver-api';
import { checkReason, formatFee } from '../../lib/driver-legs';
import {
  addressParts,
  customerEnd,
  canAcceptDelivery,
  canDeclineDelivery,
  MAX_POD_PHOTOS,
  canCompleteDelivery,
  checkCompletion,
  checkPickupPin,
  completionBody,
  canReportProblem,
  checkProblem,
  nextDeliveryStep,
  type DeliveryAddress,
  type DeliveryJob,
  type DeliveryStep,
  type DeliveryPickup,
} from '../../lib/marketplace-delivery';
import { Banner, Button, Card, SectionLabel, colors } from '../../components/ui';
import { FailedAttemptReasons } from '../../components/failed-attempt-reasons';

const api = driverApi(mobileApi);

const inputStyle = {
  borderWidth: 1,
  borderColor: colors.border,
  borderRadius: 10,
  padding: 12,
  fontSize: 18,
  backgroundColor: '#fff',
  color: colors.text,
} as const;

function Place({ title, name, place, instructions, navigationUrl, phone, locked }: {
  title: string;
  name?: string | null;
  place: DeliveryAddress | DeliveryPickup | null;
  instructions?: string | null;
  navigationUrl?: string | null;
  phone?: string | null;
  locked?: boolean;
}) {
  const parts = addressParts(place);
  return (
    <Card>
      <SectionLabel>{title}</SectionLabel>
      {name ? <Text style={{ fontSize: 17, fontWeight: '700', color: colors.text }}>{name}</Text> : null}
      {parts.length > 0 ? <Text style={{ color: colors.muted, marginTop: 2 }}>{parts.join(', ')}</Text> : null}
      {parts.length === 0 && !name ? <Text style={{ color: colors.muted }}>Not on file.</Text> : null}
      {instructions ? (
        <Text style={{ backgroundColor: colors.warnBg, color: colors.warnText, padding: 10, borderRadius: 8, marginTop: 8 }}>{instructions}</Text>
      ) : null}
      {locked ? <Text style={{ color: colors.muted, marginTop: 8 }}>The street address, name and phone number appear once you accept.</Text> : null}
      <View style={{ flexDirection: 'row', gap: 8, marginTop: 10 }}>
        {navigationUrl ? (
          <View style={{ flex: 1 }}>
            <Button label="Navigate" onPress={() => void Linking.openURL(navigationUrl)} />
          </View>
        ) : null}
        {phone ? (
          <View style={{ flex: 1 }}>
            <Button label="Call" variant="secondary" onPress={() => void Linking.openURL(`tel:${phone}`)} />
          </View>
        ) : null}
      </View>
    </Card>
  );
}

/** One marketplace delivery on the driver's plate: read it, accept it or pass on it, confirm pickup, start the trip and mark arriving. complete the delivery with the recipient's code. report a problem. */
export default function DeliveryDetail() {
  const { me } = useAuth();
  const router = useRouter();
  const { id } = useLocalSearchParams<{ id: string }>();

  const [job, setJob] = useState<DeliveryJob | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<{ offline: boolean; message: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  /** A write got no answer: it may or may not have happened. Block a blind retry until the job is re-read. */
  const [uncertain, setUncertain] = useState<string | null>(null);
  const [declining, setDeclining] = useState(false);
  const [reason, setReason] = useState('');
  const [pin, setPin] = useState('');
  const [recipient, setRecipient] = useState('');
  const [notes, setNotes] = useState('');
  /** Storage keys of proof photos already uploaded. Kept across a no-answer so a retry does not upload them again. */
  const [photoKeys, setPhotoKeys] = useState<string[]>([]);
  const [photoBusy, setPhotoBusy] = useState(false);
  const [reporting, setReporting] = useState(false);
  const [problem, setProblem] = useState('');

  const load = useCallback(async (): Promise<boolean> => {
    try {
      setJob(await api.delivery(String(id)));
      setLoadError(null);
      return true;
    } catch (e) {
      const status = e instanceof ApiError ? e.status : null;
      setLoadError({
        offline: isNetworkError(e),
        message: isNetworkError(e) ? 'No connection.' : status === 404 ? 'This job is no longer yours.' : ((e as Error).message ?? 'Could not load this job.'),
      });
      return false;
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    // Another delivery (or a fresh visit): drop whatever was held, so a post-accept payload can never be read by a pre-accept render.
    setJob(null);
    setPin('');
    setRecipient('');
    setNotes('');
    setPhotoKeys([]);
    setReporting(false);
    setProblem('');
    setLoading(true);
    void load();
  }, [load]);

  if (!me) return <Redirect href="/login" />;

  /** Run a write. A network failure on a write is "unknown", never "failed" and never "done". */
  async function write(label: string, fn: () => Promise<unknown>, onDone?: () => void): Promise<void> {
    setBusy(true);
    setActionError(null);
    try {
      await fn();
      setUncertain(null);
      onDone?.();
      await load();
    } catch (e) {
      if (isNetworkError(e)) setUncertain(label);
      else setActionError((e as Error).message ?? 'Something went wrong.');
    } finally {
      setBusy(false);
    }
  }

  async function checkStatus() {
    setBusy(true);
    if (await load()) setUncertain(null);
    setBusy(false);
  }

  function submitDecline() {
    if (!job) return;
    const bad = checkReason(reason, 3);
    if (bad) {
      setActionError(bad);
      return;
    }
    void write('Pass on job', () => api.declineDelivery(job.id, reason.trim()), () => router.replace('/jobs'));
  }

  function advance(step: DeliveryStep) {
    if (!job) return;
    if (step.needsPin) {
      const bad = checkPickupPin(pin);
      if (bad) {
        setActionError(bad);
        return;
      }
    }
    void write(step.label, () => api.advanceDelivery(job.id, step.path, step.needsPin ? pin.trim() : undefined), () => setPin(''));
  }

  async function addPhoto() {
    if (!job) return;
    setPhotoBusy(true);
    setActionError(null);
    try {
      const file = await choosePhoto();
      if (!file) return;
      const key = await uploadFile(mobileApi, `/driver/jobs/${job.id}/pod/upload`, file, 'photo');
      setPhotoKeys((k) => [...k, key]);
    } catch (e) {
      setActionError(errorMessage(e, 'The photo was not added.'));
    } finally {
      setPhotoBusy(false);
    }
  }

  function complete() {
    if (!job) return;
    const bad = checkCompletion(pin, recipient);
    if (bad) {
      setActionError(bad);
      return;
    }
    void write('Complete delivery', () => api.completeDelivery(job.id, completionBody(pin, recipient, notes, photoKeys)));
  }

  function submitProblem() {
    if (!job) return;
    const bad = checkProblem(problem);
    if (bad) {
      setActionError(bad);
      return;
    }
    void write('Report a problem', () => api.reportDeliveryProblem(job.id, problem.trim()), () => {
      setReporting(false);
      setProblem('');
    });
  }

  const end = job ? customerEnd(job) : null;
  const step = job ? nextDeliveryStep(job) : null;

  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.bg }} contentContainerStyle={{ padding: 16 }}>
      {loading ? <ActivityIndicator style={{ marginTop: 32 }} /> : null}
      {loadError ? (
        <Banner tone={loadError.offline ? 'warn' : 'error'} actionLabel="Try again" onAction={() => void load()}>
          {loadError.message}
        </Banner>
      ) : null}

      {job ? (
        <>
          <Card>
            <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
              <Text style={{ fontWeight: '700', color: colors.text }}>Order {job.orderNumber}</Text>
              <Text style={{ fontWeight: '700', color: colors.text }}>{formatFee(job.feeMinor, job.currency)}</Text>
            </View>
            <Text style={{ color: colors.brand, fontWeight: '600', marginTop: 2 }}>{job.statusLabel}</Text>
            <Text style={{ color: colors.muted, marginTop: 2 }}>From {job.vendor.businessName}</Text>
            {job.isTest ? <Text style={{ color: colors.warnText, fontWeight: '600', marginTop: 4 }}>Simulation order. Not a real customer.</Text> : null}
          </Card>

          {job.items.length > 0 ? (
            <Card>
              <SectionLabel>Items</SectionLabel>
              {job.items.map((it, i) => (
                <Text key={i} style={{ color: colors.text, marginTop: 2 }}>
                  {it.quantity} × {it.productTitle}
                  {it.variantTitle ? ` (${it.variantTitle})` : ''}
                </Text>
              ))}
            </Card>
          ) : null}

          <Place
            title="1 · Pick up"
            name={job.pickupLocation?.label ?? job.vendor.businessName}
            place={job.pickupLocation}
            instructions={end?.unlocked ? job.pickupLocation?.pickupInstructions : null}
            navigationUrl={job.pickupLocation?.navigationUrl}
          />
          <Place
            title="2 · Deliver to"
            name={end?.unlocked ? end.place?.fullName : null}
            place={end?.place ?? null}
            instructions={end?.unlocked ? job.deliveryInstructions : null}
            navigationUrl={end?.unlocked ? job.navigationUrl : null}
            phone={end?.unlocked ? end.place?.phone : null}
            locked={!end?.unlocked}
          />

          {actionError ? <Banner tone="error">{actionError}</Banner> : null}
          {uncertain ? (
            <Banner tone="warn" actionLabel="Check status" onAction={() => void checkStatus()}>
              No connection. We can’t tell whether “{uncertain}” went through. Check the status before trying again.
            </Banner>
          ) : null}

          {declining ? (
            <Card>
              <SectionLabel>Why are you passing on this job?</SectionLabel>
              <TextInput value={reason} onChangeText={setReason} multiline placeholder="Reason" style={{ ...inputStyle, minHeight: 80, textAlignVertical: 'top' }} />
              <View style={{ flexDirection: 'row', gap: 8, marginTop: 10 }}>
                <View style={{ flex: 1 }}>
                  <Button label="Cancel" variant="secondary" onPress={() => { setDeclining(false); setReason(''); setActionError(null); }} />
                </View>
                <View style={{ flex: 1 }}>
                  <Button label="Pass on job" busy={busy} onPress={submitDecline} />
                </View>
              </View>
            </Card>
          ) : (
            <>
              {canAcceptDelivery(job) && !uncertain ? (
                <View style={{ marginBottom: 12 }}>
                  <Button label="Accept job" busy={busy} onPress={() => void write('Accept job', () => api.acceptDelivery(job.id))} />
                </View>
              ) : null}
              {canDeclineDelivery(job) && !uncertain ? <Button label="Pass on this job" variant="secondary" onPress={() => setDeclining(true)} /> : null}
              {step && !uncertain ? (
                <Card>
                  <SectionLabel>{step.needsPin ? 'At the pickup' : 'Next step'}</SectionLabel>
                  {step.needsPin ? (
                    <>
                      <Text style={{ color: colors.muted, marginBottom: 8 }}>Enter the pickup code the vendor gives you at hand-off.</Text>
                      <TextInput
                        value={pin}
                        onChangeText={setPin}
                        keyboardType="number-pad"
                        autoComplete="one-time-code"
                        placeholder="Pickup code"
                        style={{ ...inputStyle, marginBottom: 10 }}
                      />
                    </>
                  ) : null}
                  <Button label={step.label} busy={busy} onPress={() => advance(step)} />
                </Card>
              ) : null}
              {canCompleteDelivery(job) && !uncertain ? (
                <Card>
                  <SectionLabel>At the door</SectionLabel>
                  <Text style={{ color: colors.muted, marginBottom: 8 }}>The recipient gives you the delivery code. Enter it with their name.</Text>
                  <TextInput value={pin} onChangeText={setPin} keyboardType="number-pad" autoComplete="one-time-code" placeholder="Delivery code" style={{ ...inputStyle, marginBottom: 10 }} />
                  <TextInput value={recipient} onChangeText={setRecipient} placeholder="Who received the delivery?" style={{ ...inputStyle, marginBottom: 10 }} />
                  <TextInput value={notes} onChangeText={setNotes} multiline placeholder="Notes (optional)" style={{ ...inputStyle, minHeight: 64, textAlignVertical: 'top', marginBottom: 10 }} />
                  {photoKeys.length > 0 ? (
                    <Text style={{ color: colors.text, marginBottom: 6 }}>
                      {photoKeys.length === 1 ? '1 proof photo added' : `${photoKeys.length} proof photos added`}
                    </Text>
                  ) : null}
                  {photoKeys.length < MAX_POD_PHOTOS ? (
                    <View style={{ marginBottom: 10 }}>
                      <Button label="Add a proof photo (optional)" variant="secondary" busy={photoBusy} onPress={() => void addPhoto()} />
                    </View>
                  ) : null}
                  <Button label="Complete delivery" busy={busy || photoBusy} onPress={complete} />
                </Card>
              ) : null}
              {canReportProblem(job) && !uncertain ? (
                reporting ? (
                  <Card>
                    <SectionLabel>What went wrong?</SectionLabel>
                    <Text style={{ color: colors.muted, marginBottom: 8 }}>
                      This stops the delivery and tells the team. You cannot restart it from the phone; they will contact you.
                    </Text>
                    <FailedAttemptReasons onPick={setProblem} />
                    <TextInput value={problem} onChangeText={setProblem} multiline placeholder="Describe the problem" style={{ ...inputStyle, minHeight: 80, textAlignVertical: 'top' }} />
                    <View style={{ flexDirection: 'row', gap: 8, marginTop: 10 }}>
                      <View style={{ flex: 1 }}>
                        <Button label="Cancel" variant="secondary" onPress={() => { setReporting(false); setProblem(''); setActionError(null); }} />
                      </View>
                      <View style={{ flex: 1 }}>
                        <Button label="Send report" busy={busy} onPress={submitProblem} />
                      </View>
                    </View>
                  </Card>
                ) : (
                  <View style={{ marginTop: 12 }}>
                    <Button label="Report a problem" variant="secondary" onPress={() => setReporting(true)} />
                  </View>
                )
              ) : null}
            </>
          )}
        </>
      ) : null}
    </ScrollView>
  );
}
