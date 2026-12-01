import { useCallback } from 'react';
import { Stack, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { ScrollView, Text, View } from 'react-native';
import { DeliveryTracking } from '../../components/delivery-tracking';
import { CancelOrder, DeliveryCode, PickupCode } from '../../components/order-codes';
import { AsyncView, Banner, Card, colors, SectionLabel } from '../../components/ui';
import { mobileApi } from '../../lib/api';
import { deliveryInlineText, estimateText, ordersApi, statusText, type VendorOrderView, ordersErrorMessage } from '../../lib/orders';
import { formatPrice } from '../../lib/marketplace';
import { useResource } from '../../lib/use-resource';

const api = ordersApi(mobileApi);

/** One order: the status, lines, amounts and per-store delivery tracking the API returns. */
export default function OrderDetailScreen() {
  const { id, placed, replayed } = useLocalSearchParams<{ id: string; placed?: string; replayed?: string }>();
  const res = useResource(() => api.get(String(id)));

  useFocusEffect(
    useCallback(() => {
      void res.reload();
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [id]),
  );

  const o = res.data;
  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.bg }} contentContainerStyle={{ padding: 16 }}>
      <Stack.Screen options={{ title: o?.orderNumber ?? 'Order' }} />
      <AsyncView resolved={res} onRetry={() => void res.reload()}
        describeError={ordersErrorMessage} empty={{ title: 'Order not found' }}>
        {o ? (
          <>
            {replayed ? (
              <Banner tone="info">This order was already placed. This is the original order.</Banner>
            ) : placed ? (
              <Banner tone="info">Order placed.</Banner>
            ) : null}
            <Card>
              <Text style={{ color: colors.text, fontWeight: '700', fontSize: 18 }}>{statusText(o.status)}</Text>
              <Text style={{ color: colors.muted }}>Placed {new Date(o.placedAt).toLocaleString()}</Text>
            </Card>
            {o.status !== 'CANCELLED' ? <CancelOrder orderId={o.id} onCancelled={() => void res.reload()} /> : null}

            {o.deliveryAddress ? (
              <>
                <SectionLabel>Delivery address</SectionLabel>
                <Card>
                  <Text style={{ color: colors.text }}>
                    {[o.deliveryAddress.fullName, o.deliveryAddress.addressLine1, o.deliveryAddress.addressLine2, o.deliveryAddress.city, o.deliveryAddress.district, o.deliveryAddress.landmark]
                      .filter(Boolean)
                      .join('\n')}
                  </Text>
                </Card>
              </>
            ) : null}

            {o.vendorOrders.map((vo) => (
              <StoreOrder key={vo.id} vo={vo} />
            ))}

            <Card>
              <Row label="Subtotal" value={formatPrice(o.subtotalMinor, o.currency)} />
              {o.vendorOrders.some((v) => v.deliveryMethod === 'DELIVERY') ? (
                <Row label="Delivery" value={o.deliveryFeeMinor === 0 ? 'Free' : formatPrice(o.deliveryFeeMinor, o.currency)} />
              ) : null}
              <Row label="Total" value={formatPrice(o.totalMinor, o.currency)} bold />
            </Card>
          </>
        ) : null}
      </AsyncView>
    </ScrollView>
  );
}

function StoreOrder({ vo }: { vo: VendorOrderView }) {
  const est = vo.delivery ? estimateText(vo.delivery.estimate) : null;
  return (
    <View>
      <SectionLabel>{vo.vendor.businessName}</SectionLabel>
      <Card>
        <Text style={{ color: colors.text, fontWeight: '600' }}>
          {statusText(vo.status)} · {vo.deliveryMethod === 'DELIVERY' ? 'Delivery' : 'Pickup'}
        </Text>
        {vo.items.map((it, i) => (
          <View key={i} style={{ flexDirection: 'row', justifyContent: 'space-between', marginTop: 8 }}>
            <View style={{ flex: 1, paddingRight: 8 }}>
              <Text style={{ color: colors.text }}>{it.productTitle}</Text>
              {it.variantTitle ? <Text style={{ color: colors.muted }}>{it.variantTitle}</Text> : null}
              <Text style={{ color: colors.muted }}>
                {formatPrice(it.unitPriceMinor, it.currency)} × {it.quantity}
              </Text>
            </View>
            <Text style={{ color: colors.text, fontWeight: '600' }}>{formatPrice(it.subtotalMinor, it.currency)}</Text>
          </View>
        ))}
        {vo.delivery ? (
          <Text style={{ color: colors.muted, marginTop: 8 }}>
            {deliveryInlineText(vo.delivery)} · {vo.delivery.freeApplied ? 'Free delivery' : formatPrice(vo.delivery.feeMinor, vo.currency)}
            {est ? ` · Est. ${est}` : ''}
          </Text>
        ) : null}
        {vo.customerNotes ? <Text style={{ color: colors.muted, marginTop: 4 }}>Notes: {vo.customerNotes}</Text> : null}
        <Row label="Store subtotal" value={formatPrice(vo.subtotalMinor, vo.currency)} />
      </Card>
      {vo.deliveryMethod === 'DELIVERY' && vo.delivery?.id ? (
        <>
          <DeliveryTracking deliveryId={vo.delivery.id} />
          <DeliveryCode deliveryId={vo.delivery.id} />
        </>
      ) : null}
      {vo.deliveryMethod === 'PICKUP' ? <PickupCode vendorOrderId={vo.id} /> : null}
    </View>
  );
}

function Row({ label, value, bold }: { label: string; value: string; bold?: boolean }) {
  return (
    <View style={{ flexDirection: 'row', justifyContent: 'space-between', marginTop: 6 }}>
      <Text style={{ color: bold ? colors.text : colors.muted, fontWeight: bold ? '700' : '400' }}>{label}</Text>
      <Text style={{ color: colors.text, fontWeight: bold ? '700' : '500' }}>{value}</Text>
    </View>
  );
}
