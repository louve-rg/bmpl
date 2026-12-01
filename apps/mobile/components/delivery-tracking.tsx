import { useCallback, useRef } from 'react';
import { useFocusEffect } from 'expo-router';
import { Text, View } from 'react-native';
import { AsyncView, Button, Card, colors, SectionLabel } from './ui';
import { mobileApi } from '../lib/api';
import {
  deliveryHeadline,
  estimateText,
  ordersApi,
  statusText,
  timelineNewestFirst,
  type DeliveryDetail,
} from '../lib/orders';
import { useResource } from '../lib/use-resource';

const api = ordersApi(mobileApi);

/** How often a focused tracking panel re-reads the delivery. Reading again only; nothing is inferred between reads. */
const REFRESH_MS = 30_000;

/**
 * Where one delivery is now. The headline, the driver, the estimate and the
 * history are what GET /deliveries/:id returned; the panel re-reads it while
 * the screen is focused. Delivery is "live" in that sense only — there is no
 * GPS position anywhere in this system, and none is shown.
 */
export function DeliveryTracking({ deliveryId }: { deliveryId: string }) {
  const res = useResource<DeliveryDetail>(() => api.delivery(deliveryId));
  const reloadRef = useRef(res.reload);
  reloadRef.current = res.reload;

  useFocusEffect(
    useCallback(() => {
      const t = setInterval(() => void reloadRef.current(), REFRESH_MS);
      return () => clearInterval(t);
    }, []),
  );

  const d = res.data;
  return (
    <View>
      <SectionLabel>Delivery tracking</SectionLabel>
      <AsyncView resolved={res} onRetry={() => void res.reload()} empty={{ title: 'No tracking yet' }}>
        {d ? (
          <Card>
            <Text style={{ color: colors.text, fontWeight: '700', fontSize: 16 }}>{deliveryHeadline(d)}</Text>
            {estimateText(d.estimate) ? <Text style={{ color: colors.muted }}>Estimated: {estimateText(d.estimate)}</Text> : null}
            {d.driver ? (
              <Text style={{ color: colors.text, marginTop: 8 }}>
                Driver: {d.driver.displayName}
                {d.driver.ratingAverage != null ? ` · ★ ${d.driver.ratingAverage.toFixed(1)}` : ''}
              </Text>
            ) : null}
            {d.vehicle ? (
              <Text style={{ color: colors.muted }}>
                {[d.vehicle.color, d.vehicle.make, d.vehicle.model].filter(Boolean).join(' ') || d.vehicle.type || ''}
                {d.vehicle.licencePlate ? ` · ${d.vehicle.licencePlate}` : ''}
              </Text>
            ) : null}
            {d.timeline.length > 0 ? (
              <View style={{ marginTop: 10 }}>
                <Text style={{ color: colors.muted, fontWeight: '600', marginBottom: 4 }}>History</Text>
                {timelineNewestFirst(d.timeline).map((t, i) => (
                  <View key={`${t.createdAt}-${i}`} style={{ marginBottom: 6 }}>
                    <Text style={{ color: colors.text }}>
                      {statusText(t.toStatus)} · {new Date(t.createdAt).toLocaleString()}
                    </Text>
                    {t.note ? <Text style={{ color: colors.muted }}>{t.note}</Text> : null}
                  </View>
                ))}
              </View>
            ) : null}
            <View style={{ marginTop: 8 }}>
              <Button label="Refresh" variant="secondary" onPress={() => void res.reload()} busy={res.loading} />
            </View>
          </Card>
        ) : null}
      </AsyncView>
    </View>
  );
}
