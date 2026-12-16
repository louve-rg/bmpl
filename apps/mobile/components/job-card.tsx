import type { ReactNode } from 'react';
import { Pressable, Text, View } from 'react-native';
import { formatFee, formatWindow, hubHoursSummary, type JobSummary } from '../lib/driver-legs';
import { useLiveHubHours } from '../lib/use-live-hub-hours';
import { Banner, Button, Card, colors } from './ui';

export const dayAndTime = (iso: string) => new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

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

export interface ClaimProps {
  busy: boolean;
  disabled: boolean;
  error?: string;
  onClaim: () => void;
}

/**
 * One row of a driver's job list. With `claim` the job is not theirs yet, so there is no detail
 * screen to open (it would 404): the card carries the claim button instead of being pressable.
 */
export function JobCard({
  job: j,
  onOpen,
  onRefreshHours,
  claim,
  children,
}: {
  job: JobSummary;
  onOpen?: () => void;
  onRefreshHours: () => void;
  claim?: ClaimProps;
  children?: ReactNode;
}) {
  const card = (
    <Card>
      <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
        <Text style={{ fontWeight: '700', color: colors.text }}>{j.reference}</Text>
        <Text style={{ fontWeight: '600', color: colors.text }}>{formatFee(j.feeMinor, j.currency)}</Text>
      </View>
      <Text style={{ color: colors.brand, fontWeight: '600', marginTop: 2 }}>
        {j.kindLabel} · {j.statusLabel}
      </Text>
      <Place label="From" p={j.pickup} onRefreshHours={onRefreshHours} />
      <Place label="To" p={j.dropoff} onRefreshHours={onRefreshHours} />
      {j.load ? <Text style={{ color: colors.muted, marginTop: 4 }}>{j.load}</Text> : null}
      {children}
      {(j.availabilityWindows ?? []).map((w, i) => (
        <Text key={i} style={{ color: colors.muted, marginTop: 2 }}>
          {w.role === 'SENDER' ? 'Pickup window' : 'Delivery window'}: {formatWindow(w)}
        </Text>
      ))}
      {claim ? (
        <View style={{ marginTop: 8 }}>
          {j.claim?.dispatchExhaustedAt ? (
            <Text style={{ color: colors.muted, marginBottom: 4 }}>Waiting since {dayAndTime(j.claim.dispatchExhaustedAt)}</Text>
          ) : null}
          {claim.error ? <Banner tone="error">{claim.error}</Banner> : null}
          <Button
            label="Claim this job"
            accessibilityLabel={`Claim ${j.reference}`}
            onPress={claim.onClaim}
            busy={claim.busy}
            disabled={claim.disabled}
          />
          <Text style={{ color: colors.muted, fontSize: 12, marginTop: 4 }}>
            Claiming reserves this job for you. You still confirm each step on the next screen.
          </Text>
        </View>
      ) : null}
    </Card>
  );
  return onOpen ? (
    <Pressable onPress={onOpen} accessibilityRole="button">
      {card}
    </Pressable>
  ) : (
    card
  );
}
