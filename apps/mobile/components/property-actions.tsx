import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'expo-router';
import { Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import type { PropertyReportReason } from '@bmpl/shared';
import { Banner, Button, Card, colors } from './ui';
import { mobileApi } from '../lib/api';
import { errorMessage } from '../lib/http';
import {
  ENQUIRY_TYPES,
  ENQUIRY_TYPE_LABELS,
  REPORT_REASONS,
  REPORT_REASON_LABELS,
  buildEnquiryBody,
  buildReportBody,
  reportProblem,
  buildViewingBody,
  enquiryProblem,
  seekerApi,
  viewingProblem,
  type ContactPreference,
  type EnquiryForm,
  type ViewingForm,
} from '../lib/property-seeker';

const api = seekerApi(mobileApi);
const input = { borderWidth: 1, borderColor: colors.border, borderRadius: 10, padding: 10, fontSize: 16 } as const;

function Chips<T extends string>({ label, options, value, onChange, text }: { label: string; options: readonly T[]; value: T | null; onChange: (v: T | null) => void; text: (v: T) => string }) {
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginVertical: 6 }}>
      {options.map((o) => {
        const on = o === value;
        return (
          <Pressable
            key={o}
            onPress={() => onChange(on ? null : o)}
            accessibilityRole="button"
            accessibilityLabel={`${label}: ${text(o)}`}
            accessibilityState={{ selected: on }}
            style={{ paddingHorizontal: 14, minHeight: 36, justifyContent: 'center', borderRadius: 20, marginRight: 8, backgroundColor: on ? colors.brand : colors.bg }}
          >
            <Text style={{ color: on ? '#fff' : colors.text, fontWeight: '600' }}>{text(o)}</Text>
          </Pressable>
        );
      })}
    </ScrollView>
  );
}

/** Save / unsave. Saved state comes from the server; a failure is shown in its own words and the state rolls back. */
export function SaveToggle({ listingId }: { listingId: string }) {
  const [saved, setSaved] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    api
      .savedIds()
      .then((r) => live && setSaved(r.listingIds.includes(listingId)))
      .catch(() => live && setSaved(false)); // not knowing is shown as not saved; the server answers on tap
    return () => {
      live = false;
    };
  }, [listingId]);
  async function toggle() {
    if (busy) return;
    const was = Boolean(saved);
    setBusy(true);
    setError(null);
    setSaved(!was);
    try {
      await (was ? api.unsave(listingId) : api.save(listingId));
    } catch (e) {
      setSaved(was);
      setError(errorMessage(e, 'Could not update your saved properties.'));
    } finally {
      setBusy(false);
    }
  }
  return (
    <View style={{ marginBottom: 8 }}>
      {error ? <Banner tone="error">{error}</Banner> : null}
      <Button label={saved ? 'Saved — tap to remove' : 'Save this property'} variant="secondary" onPress={() => void toggle()} disabled={saved === null} />
    </View>
  );
}

/** Send an inquiry. A refusal (your own listing, a listing that is gone, an account that cannot enquire) is the server's words. */
export function EnquiryPanel({ listingId }: { listingId: string }) {
  const router = useRouter();
  const [form, setForm] = useState<EnquiryForm>({ type: 'GENERAL', message: '', preferredContact: null, contactPhone: '' });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const set = (p: Partial<EnquiryForm>) => setForm((f) => ({ ...f, ...p }));

  async function send() {
    if (sending.current) return;
    const problem = enquiryProblem(form);
    if (problem) {
      setError(problem);
      return;
    }
    sending.current = true;
    setBusy(true);
    setError(null);
    try {
      const created = await api.createEnquiry(buildEnquiryBody(listingId, form));
      set({ message: '' });
      router.push(`/property-seeker/enquiries/${created.id}` as never);
    } catch (e) {
      setError(errorMessage(e, 'Unable to send your inquiry.'));
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  return (
    <Card>
      <Text style={{ color: colors.text, fontWeight: '700', marginBottom: 4 }}>Send an inquiry</Text>
      {error ? <Banner tone="error">{error}</Banner> : null}
      <Chips label="Inquiry type" options={ENQUIRY_TYPES} value={form.type} onChange={(t) => set({ type: t ?? 'GENERAL' })} text={(t) => ENQUIRY_TYPE_LABELS[t]} />
      <TextInput value={form.message} onChangeText={(message) => set({ message })} multiline placeholder="Your message" accessibilityLabel="Inquiry message" style={{ ...input, minHeight: 90, textAlignVertical: 'top' }} />
      <Chips label="Preferred contact" options={['EMAIL', 'PHONE', 'MESSAGE'] as ContactPreference[]} value={form.preferredContact} onChange={(preferredContact) => set({ preferredContact })} text={(c) => c.charAt(0) + c.slice(1).toLowerCase()} />
      <TextInput value={form.contactPhone} onChangeText={(contactPhone) => set({ contactPhone })} keyboardType="phone-pad" placeholder="Phone (optional)" accessibilityLabel="Contact phone" style={{ ...input, marginBottom: 10 }} />
      <Button label="Send inquiry" onPress={() => void send()} busy={busy} />
    </Card>
  );
}

/** Request a viewing. Sends the date and time the person typed, nothing inferred. */
export function ViewingPanel({ listingId }: { listingId: string }) {
  const router = useRouter();
  const [form, setForm] = useState<ViewingForm>({ requestedDate: '', requestedTime: '', message: '' });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const set = (p: Partial<ViewingForm>) => setForm((f) => ({ ...f, ...p }));

  async function send() {
    if (sending.current) return;
    const problem = viewingProblem(form);
    if (problem) {
      setError(problem);
      return;
    }
    sending.current = true;
    setBusy(true);
    setError(null);
    try {
      const created = await api.createViewing(buildViewingBody(listingId, form));
      router.push(`/property-seeker/viewings/${created.id}` as never);
    } catch (e) {
      setError(errorMessage(e, 'Unable to request a viewing.'));
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  return (
    <Card>
      <Text style={{ color: colors.text, fontWeight: '700', marginBottom: 4 }}>Request a viewing</Text>
      {error ? <Banner tone="error">{error}</Banner> : null}
      <TextInput value={form.requestedDate} onChangeText={(requestedDate) => set({ requestedDate })} placeholder="Preferred date (YYYY-MM-DD)" accessibilityLabel="Preferred date" autoCapitalize="none" style={{ ...input, marginBottom: 8 }} />
      <TextInput value={form.requestedTime} onChangeText={(requestedTime) => set({ requestedTime })} placeholder="Preferred time (optional)" accessibilityLabel="Preferred time" autoCapitalize="none" style={{ ...input, marginBottom: 8 }} />
      <TextInput value={form.message} onChangeText={(message) => set({ message })} multiline placeholder="Message (optional)" accessibilityLabel="Viewing message" style={{ ...input, minHeight: 60, textAlignVertical: 'top', marginBottom: 10 }} />
      <Button label="Request viewing" onPress={() => void send()} busy={busy} />
    </Card>
  );
}

/** Records the visit for "Recently viewed", as web's tracker does on the detail page. Silent on failure: it is a convenience. */
export function RecentlyViewedTracker({ listingId }: { listingId: string }) {
  useEffect(() => {
    api.recordView(listingId).catch(() => {});
  }, [listingId]);
  return null;
}

/** "Report this listing", as web's ReportDialog: a reason, optional details. The server decides what happens next. */
export function ReportPanel({ listingId }: { listingId: string }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState<PropertyReportReason>('SCAM');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const sending = useRef(false);

  async function send() {
    if (sending.current) return;
    const problem = reportProblem(note);
    if (problem) {
      setError(problem);
      return;
    }
    sending.current = true;
    setBusy(true);
    setError(null);
    try {
      await api.report(listingId, buildReportBody(reason, note));
      setDone(true);
      setOpen(false);
    } catch (e) {
      setError(errorMessage(e, 'Unable to submit your report.'));
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  if (done) return <Text style={{ color: colors.muted, marginTop: 12 }}>Thanks — this report was submitted for review.</Text>;
  if (!open) return <View style={{ marginTop: 12 }}><Button label="Report this listing" variant="secondary" onPress={() => setOpen(true)} /></View>;
  return (
    <Card>
      <Text style={{ color: colors.text, fontWeight: '700', marginBottom: 4 }}>Report this listing</Text>
      {error ? <Banner tone="error">{error}</Banner> : null}
      <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginVertical: 6 }}>
        {REPORT_REASONS.map((r) => {
          const on = r === reason;
          return (
            <Pressable key={r} onPress={() => setReason(r)} accessibilityRole="button" accessibilityLabel={`Reason: ${REPORT_REASON_LABELS[r]}`} accessibilityState={{ selected: on }}
              style={{ paddingHorizontal: 14, minHeight: 36, justifyContent: 'center', borderRadius: 20, marginRight: 8, backgroundColor: on ? colors.brand : colors.bg }}>
              <Text style={{ color: on ? '#fff' : colors.text, fontWeight: '600' }}>{REPORT_REASON_LABELS[r]}</Text>
            </Pressable>
          );
        })}
      </ScrollView>
      <TextInput value={note} onChangeText={setNote} multiline placeholder="Details (optional)" accessibilityLabel="Report details" style={{ ...input, minHeight: 60, textAlignVertical: 'top', marginBottom: 10 }} />
      <Button label="Submit report" onPress={() => void send()} busy={busy} />
      <View style={{ marginTop: 8 }}><Button label="Cancel" variant="secondary" onPress={() => setOpen(false)} /></View>
    </Card>
  );
}
