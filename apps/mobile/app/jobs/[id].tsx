import { useCallback, useEffect, useState } from 'react';
import { Redirect, useLocalSearchParams, useRouter } from 'expo-router';
import { ActivityIndicator, Linking, ScrollView, Text, TextInput, View } from 'react-native';
import { useAuth } from '../../lib/auth-context';
import { mobileApi } from '../../lib/api';
import { ApiError, isNetworkError } from '../../lib/http';
import { driverApi } from '../../lib/driver-api';
import {
  actionBody,
  awaitingTerminalStaff,
  canDecline,
  canReportIssue,
  checkAction,
  checkReason,
  handoverTries,
  formatFee,
  formatWindow,
  hubHoursSummary,
  isExceptionBlocked,
  legAction,
  showsOwnHandoffCode,
  type LegJob,
  type LegPlace,
} from '../../lib/driver-legs';
import { useLiveHubHours } from '../../lib/use-live-hub-hours';
import { PickupPhotos } from '../../components/pickup-photos';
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
  marginTop: 6,
} as const;

/**
 * MDF-1776: the mobile counterpart of apps/web ShipmentJourney.tsx's own
 * HubHours — same discipline (display only, never a gate; renders nothing
 * for `configured: false` rather than inventing a status).
 */
function HubHours({ hours, onRefresh }: { hours: LegPlace['hours']; onRefresh: () => void }) {
  const live = useLiveHubHours(hours, onRefresh);
  const summary = hubHoursSummary(live.hours, live.stale, live.selfUpdating);
  if (!summary) return null;
  return (
    <Text style={{ color: summary.tone === 'open' ? '#047857' : '#b45309', fontWeight: '600', marginTop: 4 }}>
      {summary.text}
      {summary.reason ? <Text style={{ color: colors.muted, fontWeight: '400' }}> ({summary.reason})</Text> : null}
    </Text>
  );
}

function PlaceCard({
  step,
  label,
  place,
  windows,
  windowLabel,
  contactLocked,
  onRefreshHours,
}: {
  step: number;
  label: string;
  place: LegPlace | null;
  windows: Array<{ startTime: string; endTime: string }>;
  windowLabel: string;
  contactLocked: boolean;
  onRefreshHours: () => void;
}) {
  if (!place) return null;
  return (
    <Card>
      <SectionLabel>
        {step} · {label}
      </SectionLabel>
      <Text style={{ fontSize: 17, fontWeight: '700', color: colors.text }}>{place.name ?? place.area ?? '—'}</Text>
      {place.address ? <Text style={{ color: colors.muted, marginTop: 2 }}>{place.address}</Text> : null}
      {place.area && place.name ? <Text style={{ color: colors.muted, marginTop: 2 }}>{place.area}</Text> : null}
      {place.kind === 'HUB' ? <HubHours hours={place.hours} onRefresh={onRefreshHours} /> : null}
      {windows.length > 0 ? (
        <Text style={{ color: colors.muted, marginTop: 4 }}>
          {windowLabel} {windows.map(formatWindow).join(', ')}
        </Text>
      ) : null}
      {place.instructions ? (
        <Text style={{ backgroundColor: colors.warnBg, color: colors.warnText, padding: 10, borderRadius: 8, marginTop: 8 }}>
          {place.instructions}
        </Text>
      ) : null}
      {contactLocked && place.kind === 'ADDRESS' ? (
        <Text style={{ color: colors.muted, marginTop: 8 }}>The name and phone number appear once you accept.</Text>
      ) : null}
      <View style={{ flexDirection: 'row', gap: 8, marginTop: 10 }}>
        {place.navigationUrl ? (
          <View style={{ flex: 1 }}>
            <Button label="Navigate" onPress={() => void Linking.openURL(place.navigationUrl!)} />
          </View>
        ) : null}
        {place.phone ? (
          <View style={{ flex: 1 }}>
            <Button label="Call" variant="secondary" onPress={() => void Linking.openURL(`tel:${place.phone}`)} />
          </View>
        ) : null}
      </View>
    </Card>
  );
}

export default function LegDetail() {
  const { me } = useAuth();
  const router = useRouter();
  const { id } = useLocalSearchParams<{ id: string }>();

  const [job, setJob] = useState<LegJob | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<{ offline: boolean; message: string; gone: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  /** A write got no answer: it may or may not have happened. Block a blind retry until we have re-read the job. */
  const [uncertain, setUncertain] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [receivedBy, setReceivedBy] = useState('');
  const [ownCode, setOwnCode] = useState<string | null>(null);
  const [ownCodeFailed, setOwnCodeFailed] = useState(false);
  /** Bumped when the driver asks again: the code is otherwise fetched only when the job or moment changes. */
  const [codeAsk, setCodeAsk] = useState(0);
  const [form, setForm] = useState<null | 'decline' | 'report'>(null);
  const [reason, setReason] = useState('');
  const [reported, setReported] = useState(false);

  const load = useCallback(async (): Promise<boolean> => {
    try {
      setJob(await api.leg(String(id)));
      setLoadError(null);
      return true;
    } catch (e) {
      const status = e instanceof ApiError ? e.status : null;
      setLoadError({
        offline: isNetworkError(e),
        gone: status === 404,
        message: isNetworkError(e)
          ? 'No connection.'
          : status === 404
            ? 'This job is no longer yours.'
            : ((e as Error).message ?? 'Could not load this job.'),
      });
      return false;
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  /** MDF-1783: out-of-date terminal hours re-read the job on their own. Quiet: a failure leaves the neutral label, not an error banner. */
  const refreshHours = useCallback(() => {
    api.leg(String(id)).then(setJob, () => undefined);
  }, [id]);

  // The courier's OWN code, fetched only on the two terminal-counter moments.
  const showCode = job ? showsOwnHandoffCode(job.jobKind, job.status) : false;
  useEffect(() => {
    if (!job || !showCode) {
      setOwnCode(null);
      setOwnCodeFailed(false);
      return;
    }
    let cancelled = false;
    setOwnCodeFailed(false);
    api
      .ownCode(job.id)
      .then((r) => !cancelled && setOwnCode(r?.code ?? null))
      .catch(() => !cancelled && setOwnCodeFailed(true));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [job?.id, showCode, codeAsk]);

  // Only staff can move the leg on from here (a terminal handoff, or resolving an open issue), so
  // look again every 10s.
  const waiting = job ? awaitingTerminalStaff(job) : false;
  const watching = waiting || (job ? isExceptionBlocked(job) : false);
  useEffect(() => {
    if (!watching) return;
    const t = setInterval(() => void load(), 10000);
    return () => clearInterval(t);
  }, [watching, load]);

  if (!me) return <Redirect href="/login" />;

  const action = job ? legAction(job) : null;
  const blocked = job ? isExceptionBlocked(job) : false;
  const tries = job ? handoverTries(action, job.pinAttemptsRemaining) : null;
  const locked = tries?.locked ?? false;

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
      if (isNetworkError(e)) {
        setUncertain(label);
      } else {
        setActionError((e as Error).message ?? 'Something went wrong.');
        // The server counts a wrong code: read the job again so the tries left are its figure, not a guess.
        if (action?.needsCode) void load();
      }
    } finally {
      setBusy(false);
    }
  }

  async function checkStatus() {
    setBusy(true);
    setCodeAsk((n) => n + 1);
    const ok = await load();
    if (ok) setUncertain(null);
    setBusy(false);
  }

  function run() {
    if (!job || !action) return;
    const bad = checkAction(action, code, receivedBy);
    if (bad) {
      setActionError(bad);
      return;
    }
    void write(
      action.label,
      () => api.act(job.id, action.path, actionBody(action, code, receivedBy)),
      () => {
        setCode('');
        setReceivedBy('');
      },
    );
  }

  function submitForm() {
    if (!job || !form) return;
    const min = form === 'report' ? 4 : 3;
    const bad = checkReason(reason, min);
    if (bad) {
      setActionError(bad);
      return;
    }
    if (form === 'decline') {
      void write('Decline job', () => api.decline(job.id, reason.trim()), () => router.replace('/jobs'));
    } else {
      void write('Report issue', () => api.reportIssue(job.id, reason.trim()), () => {
        setReported(true);
        setForm(null);
        setReason('');
      });
    }
  }

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: colors.bg }}
      contentContainerStyle={{ padding: 16 }}
      keyboardShouldPersistTaps="handled"
    >
      {loading ? <ActivityIndicator style={{ marginTop: 32 }} /> : null}

      {loadError ? (
        <Banner
          tone={loadError.offline ? 'warn' : 'error'}
          actionLabel={loadError.gone ? 'Back to my jobs' : 'Try again'}
          onAction={loadError.gone ? () => router.replace('/jobs') : () => void load()}
        >
          {loadError.message}
          {job && loadError.offline ? ' What you see may be out of date.' : ''}
        </Banner>
      ) : null}

      {job ? (
        <>
          <Text style={{ fontSize: 20, fontWeight: '800', color: colors.text }}>
            {job.jobKind === 'FIRST_MILE' ? 'Shipping pickup' : 'Shipping delivery'}
          </Text>
          <Text style={{ color: colors.muted, marginBottom: 8 }}>
            {job.reference} · {job.modeLabel} leg
          </Text>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', marginBottom: 12 }}>
            <Text style={{ fontWeight: '700', color: colors.brand }}>{job.statusLabel}</Text>
            <Text style={{ fontWeight: '700', color: colors.text }}>{formatFee(job.feeMinor)}</Text>
          </View>

          {blocked ? (
            <Banner tone="warn">
              An issue is open on this job. It cannot move forward until staff resolve it.
            </Banner>
          ) : null}
          {reported ? <Banner tone="info">Your report was sent. It is not saved on this screen if you leave it.</Banner> : null}

          <PlaceCard
            step={1}
            label="Collect from"
            place={job.pickup}
            windows={(job.availabilityWindows ?? []).filter((w) => w.role === 'SENDER')}
            windowLabel="Pickup window:"
            contactLocked={!(job.contactUnlocked ?? job.addressUnlocked)}
            onRefreshHours={refreshHours}
          />
          <PlaceCard
            step={2}
            label="Deliver to"
            place={job.dropoff}
            windows={(job.availabilityWindows ?? []).filter((w) => w.role === 'RECIPIENT')}
            windowLabel="Delivery window:"
            contactLocked={!(job.contactUnlocked ?? job.addressUnlocked)}
            onRefreshHours={refreshHours}
          />

          <Card>
            <SectionLabel>What you are moving</SectionLabel>
            <Text style={{ color: colors.text }}>
              {job.parcel.description || `${job.parcel.pieces} ${job.parcel.pieces === 1 ? 'parcel' : 'parcels'}`}
            </Text>
            {job.parcel.weightGrams != null ? (
              <Text style={{ color: colors.muted, marginTop: 2 }}>
                About {(job.parcel.weightGrams / 453.6).toFixed(1)} lb
              </Text>
            ) : null}
          </Card>

          <PickupPhotos job={job} onSaved={() => void load()} />

          {showCode ? (
            <Card>
              <SectionLabel>Present your code to terminal staff</SectionLabel>
              <Text style={{ color: colors.muted }}>
                {job.jobKind === 'FIRST_MILE'
                  ? 'Show this code to the terminal staff. They will enter it, and who is receiving the parcel, to confirm the handoff.'
                  : 'Show this code to the terminal staff. They will enter it to release the parcel to you.'}
              </Text>
              <Text style={{ fontSize: 30, fontWeight: '800', letterSpacing: 8, color: colors.text, marginTop: 8 }}>
                {ownCode ?? (ownCodeFailed ? '—' : '····')}
              </Text>
              {ownCodeFailed ? (
                <Banner tone="warn" actionLabel="Try again" onAction={() => void checkStatus()}>
                  Could not load your code. Check your connection and try again.
                </Banner>
              ) : null}
              {waiting ? (
                <Text style={{ color: colors.muted, marginTop: 8 }}>Waiting for terminal staff to confirm…</Text>
              ) : null}
            </Card>
          ) : null}

          {locked ? (
            <Banner tone="error">
              This handover is locked after too many wrong codes. Contact BMPL staff; they can unlock it.
            </Banner>
          ) : null}

          {action?.needsCode && !locked ? (
            <Card>
              <SectionLabel>{action.needsReceivedBy ? 'Finish the handover' : 'Confirm the collection code'}</SectionLabel>
              <Text style={{ color: colors.muted }}>
                {action.needsReceivedBy
                  ? `Ask ${job.handoffCodeHeldBy} for the code and enter it here.`
                  : 'Ask the sender for the collection code and enter it here.'}
              </Text>
              {tries?.text ? <Text style={{ color: colors.warnText, fontWeight: '600', marginTop: 6 }}>{tries.text}</Text> : null}
              <TextInput
                value={code}
                onChangeText={setCode}
                keyboardType="number-pad"
                autoComplete="one-time-code"
                placeholder="Code"
                style={{ ...inputStyle, letterSpacing: 6 }}
                maxLength={8}
              />
              {action.needsReceivedBy ? (
                <TextInput value={receivedBy} onChangeText={setReceivedBy} placeholder="Who took it" style={inputStyle} />
              ) : null}
            </Card>
          ) : null}

          {actionError ? <Banner tone="error">{actionError}</Banner> : null}

          {uncertain ? (
            <Banner tone="warn" actionLabel="Check status" onAction={() => void checkStatus()}>
              No connection. We can’t tell whether “{uncertain}” went through. Check the status before trying again.
            </Banner>
          ) : null}

          {form ? (
            <Card>
              <SectionLabel>{form === 'decline' ? 'Why are you passing on this job?' : 'What went wrong?'}</SectionLabel>
              {form === 'report' ? <FailedAttemptReasons onPick={setReason} /> : null}
              <TextInput
                value={reason}
                onChangeText={setReason}
                multiline
                placeholder="Reason"
                style={{ ...inputStyle, minHeight: 80, textAlignVertical: 'top' }}
              />
              <View style={{ flexDirection: 'row', gap: 8, marginTop: 10 }}>
                <View style={{ flex: 1 }}>
                  <Button
                    label="Cancel"
                    variant="secondary"
                    onPress={() => {
                      setForm(null);
                      setReason('');
                      setActionError(null);
                    }}
                  />
                </View>
                <View style={{ flex: 1 }}>
                  <Button
                    label={form === 'decline' ? 'Pass on job' : 'Send report'}
                    busy={busy}
                    onPress={submitForm}
                  />
                </View>
              </View>
            </Card>
          ) : (
            <>
              {action && !uncertain && !locked ? (
                <View style={{ marginBottom: 12 }}>
                  <Button label={action.label} busy={busy} onPress={run} />
                </View>
              ) : null}
              {!action && !blocked && !waiting && job.nextActionLabel ? (
                <Text style={{ color: colors.muted, marginBottom: 12 }}>Next: {job.nextActionLabel}</Text>
              ) : null}
              {canDecline(job) && !uncertain ? (
                <View style={{ marginBottom: 8 }}>
                  <Button label="Pass on this job" variant="secondary" onPress={() => { setForm('decline'); setActionError(null); }} />
                </View>
              ) : null}
              {canReportIssue(job) && !reported && !uncertain ? (
                <View style={{ marginBottom: 8 }}>
                  <Button label="Report an issue" variant="secondary" onPress={() => { setForm('report'); setActionError(null); }} />
                </View>
              ) : null}
            </>
          )}
          <View style={{ marginTop: 4 }}>
            <Button label="Refresh" variant="secondary" disabled={busy} onPress={() => void checkStatus()} />
          </View>
        </>
      ) : null}
    </ScrollView>
  );
}
