import { useCallback, useState } from 'react';
import { useFocusEffect, useRouter } from 'expo-router';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { ProductThumb } from '../components/shop-screen';
import { AsyncView, Banner, Button, Card, colors, EmptyState, SectionLabel } from '../components/ui';
import { mobileApi } from '../lib/api';
import { cartApi, cartErrorMessage, isCartEmpty, isNotCustomerError, lineNote, subtotalLabel, type CartLine } from '../lib/cart';
import { formatPrice } from '../lib/marketplace';
import { useResource } from '../lib/use-resource';

const api = cartApi(mobileApi);


/**
 * The cart. Every amount shown (unit price, line total, vendor subtotal, cart
 * subtotal) is what GET /cart returned; every change is sent to the API and the
 * cart is then re-read, so what is on screen is the server's cart, not a local one.
 */
export default function CartScreen() {
  const router = useRouter();
  const res = useResource(api.get, (c) => isCartEmpty(c));
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const cart = res.data;

  useFocusEffect(
    useCallback(() => {
      void res.reload();
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []),
  );

  async function mutate(id: string, run: () => Promise<unknown>) {
    setBusyId(id);
    setError(null);
    try {
      await run();
      await res.reload();
    } catch (e) {
      setError(cartErrorMessage(e, 'Could not update your cart.'));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.bg }} contentContainerStyle={{ padding: 16, flexGrow: 1 }}>
      {error ? <Banner tone="error">{error}</Banner> : null}
      <AsyncView resolved={res} onRetry={() => void res.reload()} describeError={(e) => (isNotCustomerError(e) ? cartErrorMessage(e, '') : null)}>
        {cart ? (
          <>
            {cart.hasUnavailableItems ? (
              <Banner tone="warn">Some items cannot be bought right now. They are not included in the subtotal.</Banner>
            ) : null}
            {cart.hasPriceChanges ? <Banner tone="warn">A price changed since you added an item. Check the amounts below.</Banner> : null}

            {cart.vendors.map((g) => (
              <View key={g.vendorProfileId}>
                <SectionLabel>{g.businessName}</SectionLabel>
                {g.items.map((l) => (
                  <Line
                    key={l.id}
                    l={l}
                    busy={busyId === l.id}
                    onQty={(q) => void mutate(l.id, () => api.setQuantity(l.id, q))}
                    onRemove={() => void mutate(l.id, () => api.remove(l.id))}
                  />
                ))}
                <Text style={{ color: colors.muted, textAlign: 'right', marginBottom: 12 }}>
                  Subtotal from {g.businessName}: {formatPrice(g.subtotalMinor, cart.currency)}
                </Text>
              </View>
            ))}

            <Card>
              <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
                <Text style={{ fontWeight: '700', color: colors.text, fontSize: 16 }}>Subtotal</Text>
                <Text style={{ fontWeight: '700', color: colors.text, fontSize: 16 }}>{subtotalLabel(cart)}</Text>
              </View>
            </Card>
            <View style={{ marginTop: 12 }}>
              <Button label="Checkout" onPress={() => router.push('/checkout' as never)} disabled={cart.hasUnavailableItems} />
              {cart.hasUnavailableItems ? (
                <Text style={{ color: colors.muted, marginTop: 6 }}>Remove the items that cannot be bought right now to check out.</Text>
              ) : null}
            </View>
          </>
        ) : null}
      </AsyncView>

      {/* A genuinely empty cart is its own state, with a way back to browsing. */}
      {res.view === 'empty' ? (
        <EmptyState
          title="Your cart is empty"
          body="Find something in the shop and add it here."
          actionLabel="Browse products"
          onAction={() => router.replace('/customer' as never)}
        />
      ) : null}
    </ScrollView>
  );
}

function Line({ l, busy, onQty, onRemove }: { l: CartLine; busy: boolean; onQty: (q: number) => void; onRemove: () => void }) {
  const note = lineNote(l);
  const atMax = l.available != null && l.quantity >= l.available;
  return (
    <Card>
      <View style={{ flexDirection: 'row', gap: 12 }}>
        <ProductThumb url={l.imageUrl} size={64} />
        <View style={{ flex: 1 }}>
          <Text style={{ fontWeight: '700', color: colors.text }} numberOfLines={2}>
            {l.title}
          </Text>
          {l.variantTitle || l.variantLabel ? <Text style={{ color: colors.muted }}>{l.variantLabel ?? l.variantTitle}</Text> : null}
          <Text style={{ color: colors.text, marginTop: 2 }}>{formatPrice(l.unitPriceMinor, l.currency)} each</Text>
          <Text style={{ color: colors.text, fontWeight: '600' }}>{formatPrice(l.lineSubtotalMinor, l.currency)}</Text>
        </View>
      </View>
      {note ? <Text style={{ color: colors.warnText, marginTop: 6 }}>{note}</Text> : null}
      <View style={{ flexDirection: 'row', alignItems: 'center', marginTop: 8, gap: 8 }}>
        <Stepper label="Decrease quantity" text="−" disabled={busy || l.quantity <= 1} onPress={() => onQty(l.quantity - 1)} />
        <Text style={{ minWidth: 28, textAlign: 'center', fontWeight: '700', color: colors.text }}>{l.quantity}</Text>
        <Stepper label="Increase quantity" text="+" disabled={busy || atMax} onPress={() => onQty(l.quantity + 1)} />
        <View style={{ flex: 1 }} />
        <Pressable
          onPress={onRemove}
          disabled={busy}
          accessibilityRole="button"
          accessibilityLabel={`Remove ${l.title}`}
          style={{ minHeight: 44, justifyContent: 'center', paddingHorizontal: 8 }}
        >
          <Text style={{ color: colors.errText, fontWeight: '700' }}>Remove</Text>
        </Pressable>
      </View>
      {atMax ? <Text style={{ color: colors.muted, marginTop: 4 }}>Only {l.available} available.</Text> : null}
    </Card>
  );
}

function Stepper({ label, text, disabled, onPress }: { label: string; text: string; disabled: boolean; onPress: () => void }) {
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={label}
      style={{
        width: 44,
        height: 44,
        borderRadius: 22,
        borderWidth: 1,
        borderColor: colors.border,
        alignItems: 'center',
        justifyContent: 'center',
        opacity: disabled ? 0.4 : 1,
      }}
    >
      <Text style={{ fontSize: 20, color: colors.text }}>{text}</Text>
    </Pressable>
  );
}
