import { useCallback } from 'react';
import { Stack, useFocusEffect, useRouter } from 'expo-router';
import { ScrollView } from 'react-native';
import { AsyncView, colors, ListRow } from '../../components/ui';
import { mobileApi } from '../../lib/api';
import { isNoOrders, ordersApi, statusText, ordersErrorMessage } from '../../lib/orders';
import { formatPrice } from '../../lib/marketplace';
import { useResource } from '../../lib/use-resource';

const api = ordersApi(mobileApi);

/** The customer's orders, newest first, exactly as GET /orders returns them. */
export default function OrdersScreen() {
  const router = useRouter();
  const res = useResource(api.list, isNoOrders);

  useFocusEffect(
    useCallback(() => {
      void res.reload();
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []),
  );

  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.bg }}>
      <Stack.Screen options={{ title: 'My orders' }} />
      <AsyncView
        resolved={res}
        onRetry={() => void res.reload()}
        describeError={ordersErrorMessage}
        empty={{ title: 'You have no orders yet', body: 'When you place an order, it shows up here.' }}
      >
        {res.data?.map((o) => (
          <ListRow
            key={o.id}
            title={o.orderNumber}
            subtitle={`${statusText(o.status)} · ${new Date(o.placedAt).toLocaleDateString()} · ${o.vendors.join(', ')}`}
            right={formatPrice(o.totalMinor, o.currency)}
            onPress={() => router.push({ pathname: '/orders/[id]', params: { id: o.id } })}
          />
        ))}
      </AsyncView>
    </ScrollView>
  );
}
