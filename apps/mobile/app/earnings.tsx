import { ScrollView, Text } from 'react-native';
import { AsyncView, Card, colors, SectionLabel } from '../components/ui';
import { mobileApi } from '../lib/api';
import { formatPrice } from '../lib/marketplace';
import { useResource } from '../lib/use-resource';

/** The fields of GET /driver/earnings the phone shows. */
interface Earning {
  id: string;
  shipmentReference: string | null;
  vendorOrderId: string | null;
  currency: string;
  grossMinor: number;
  adjustmentsMinor: number;
  netMinor: number;
  status: string;
  calculatedAt: string;
  postedAt: string | null;
}
interface CurrencyTotal {
  currency: string;
  pendingMinor: number;
  postedMinor: number;
}
interface Earnings {
  // The API also sends flat pendingMinor/postedMinor, null once two currencies
  // are present. Only byCurrency says what a total is a total of (as on web).
  totals: { byCurrency: CurrencyTotal[]; completedDeliveries: number };
  earnings: Earning[];
}

const STATUS: Record<string, string> = { PENDING: 'Pending', POSTED: 'Posted to wallet', FAILED: 'Failed' };

/** What the driver has earned, exactly as the server reports it. Read only. */
export default function EarningsScreen() {
  const res = useResource<Earnings>(() => mobileApi.get<Earnings>('/driver/earnings'), (d) => d.earnings.length === 0);
  const rows = res.data?.earnings ?? [];
  // One figure per currency, each in its own; never summed or converted across currencies.
  const perCurrency = (pick: (t: CurrencyTotal) => number) =>
    (res.data?.totals.byCurrency ?? []).map((t) => formatPrice(pick(t), t.currency)).join(' · ') || '—';

  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.bg }} contentContainerStyle={{ padding: 16 }}>
      <AsyncView resolved={res} onRetry={() => void res.reload()} empty={{ title: 'No earnings yet', body: 'They appear here once a completed delivery is settled.' }}>
        {res.data ? (
          <Card>
            <SectionLabel>Totals</SectionLabel>
            <Text style={{ color: colors.text }}>Posted to wallet: {perCurrency((t) => t.postedMinor)}</Text>
            <Text style={{ color: colors.text }}>Pending: {perCurrency((t) => t.pendingMinor)}</Text>
            <Text style={{ color: colors.text }}>Completed deliveries: {res.data.totals.completedDeliveries}</Text>
          </Card>
        ) : null}
        {rows.map((e) => (
          <Card key={e.id}>
            <Text style={{ color: colors.text, fontWeight: '700' }}>{formatPrice(e.netMinor, e.currency)}</Text>
            <Text style={{ color: colors.muted }}>
              {e.shipmentReference ?? (e.vendorOrderId ? `Order #${e.vendorOrderId.slice(0, 8)}` : 'Delivery')} · {STATUS[e.status] ?? e.status} · {(e.postedAt ?? e.calculatedAt).slice(0, 10)}
            </Text>
            {e.adjustmentsMinor !== 0 ? (
              <Text style={{ color: colors.muted }}>
                Before adjustments {formatPrice(e.grossMinor, e.currency)}; adjustment {e.adjustmentsMinor > 0 ? '+' : '−'}
                {formatPrice(Math.abs(e.adjustmentsMinor), e.currency)}
              </Text>
            ) : null}
          </Card>
        ))}
      </AsyncView>
    </ScrollView>
  );
}
