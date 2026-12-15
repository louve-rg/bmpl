import { useEffect, useMemo, useRef, useState } from 'react';
import { Stack, useRouter } from 'expo-router';
import { Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { DISTRICTS, DISTRICT_LABELS, type District } from '@bmpl/shared';
import { AsyncView, Banner, Button, Card, colors, EmptyState, SectionLabel } from '../components/ui';
import { mobileApi } from '../lib/api';
import { createAttemptKeys } from '../lib/attempt-key';
import { checkoutAttemptStorage } from '../lib/attempt-storage';
import { cartApi, cartErrorMessage, isCartEmpty } from '../lib/cart';
import {
  addressProblem,
  affordability,
  anyDelivery,
  buildCheckoutRequest,
  checkoutApi,
  emptyAddress,
  estimateWords,
  placeErrorText,
  placeOrder,
  undeliverableText,
  type AddressForm,
  type Method,
  type QuoteResponse,
  type WalletSummary,
} from '../lib/checkout';
import { formatPrice } from '../lib/marketplace';
import { useResource } from '../lib/use-resource';

const carts = cartApi(mobileApi);
const api = checkoutApi(mobileApi);
const keys = createAttemptKeys(checkoutAttemptStorage);
const input = { borderWidth: 1, borderColor: colors.border, borderRadius: 10, padding: 10, fontSize: 16, backgroundColor: '#fff' } as const;

/**
 * Checkout. Mirrors web's checkout: a fulfilment choice per store, a delivery address when
 * any store delivers, the server's delivery quote, the wallet balance next to the total, and
 * one idempotent place-order. Every amount is the server's; nothing is priced here.
 */
export default function CheckoutScreen() {
  const router = useRouter();
  const res = useResource(carts.get, (c) => isCartEmpty(c));
  const cart = res.data;
  const [methods, setMethods] = useState<Record<string, Method>>({});
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [instructions, setInstructions] = useState<Record<string, string>>({});
  const [address, setAddress] = useState<AddressForm>(emptyAddress);
  const [quote, setQuote] = useState<QuoteResponse | null>(null);
  const [wallet, setWallet] = useState<WalletSummary | null>(null);
  const [placing, setPlacing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A ref is read synchronously, so a double tap in the same tick cannot post two orders.
  const placingRef = useRef(false);

  // Default every store to pickup the first time the cart arrives.
  useEffect(() => {
    if (cart) setMethods((m) => ({ ...Object.fromEntries(cart.vendors.map((v) => [v.vendorProfileId, 'PICKUP' as Method])), ...m }));
  }, [cart]);

  useEffect(() => {
    let live = true;
    api.wallet().then((w) => live && setWallet(w)).catch(() => live && setWallet(null));
    return () => {
      live = false;
    };
  }, []);

  const delivering = cart ? anyDelivery(cart, methods) : false;

  // Live delivery quote: refreshes as fulfilment choices or the district change.
  useEffect(() => {
    if (!cart || !delivering || !address.district) {
      setQuote(null);
      return;
    }
    let live = true;
    const vendors = cart.vendors.map((v) => ({ vendorProfileId: v.vendorProfileId, deliveryMethod: methods[v.vendorProfileId] ?? ('PICKUP' as Method) }));
    api
      .quote(address.district, vendors)
      .then((q) => live && setQuote(q))
      .catch(() => live && setQuote(null));
    return () => {
      live = false;
    };
  }, [cart, delivering, address.district, methods]);

  const quoteByVendor = useMemo(() => new Map((quote?.vendors ?? []).map((q) => [q.vendorProfileId, q])), [quote]);
  const feeMinor = delivering ? (quote?.deliveryFeeMinor ?? null) : 0;
  const totalMinor = cart ? (feeMinor != null ? cart.subtotalMinor + feeMinor : null) : null;
  const shownTotal = cart ? (totalMinor ?? cart.subtotalMinor) : 0;
  // No cart, no currency: nothing to compare, and no currency is assumed in its place.
  const canAfford = cart ? affordability(shownTotal, wallet, cart.currency) : { known: false as const };
  const undeliverable = (quote?.vendors ?? []).filter((q) => q.deliveryMethod === 'DELIVERY' && !q.deliverable);

  async function submit(payWithWallet: boolean) {
    if (!cart || placingRef.current) return;
    placingRef.current = true;
    setError(null);
    const gap = delivering ? addressProblem(address) : null;
    if (gap) {
      setError(gap);
      placingRef.current = false;
      return;
    }
    setPlacing(true);
    try {
      const order = await placeOrder(api, keys, buildCheckoutRequest(cart, { methods, notes, instructions }, address, payWithWallet), cart);
      router.replace((order.replayed ? `/orders/${order.id}?replayed=1` : `/orders/${order.id}?placed=1`) as never);
    } catch (e) {
      setError(placeErrorText(e));
      setPlacing(false);
      placingRef.current = false;
      // A payment refusal is worth re-reading the balance for: it may have changed.
      if (payWithWallet) api.wallet().then(setWallet).catch(() => {});
    }
  }

  const blocked = placing || Boolean(cart?.hasUnavailableItems) || undeliverable.length > 0;

  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.bg }} contentContainerStyle={{ padding: 16, flexGrow: 1 }}>
      <Stack.Screen options={{ title: 'Checkout' }} />
      <AsyncView resolved={res} onRetry={() => void res.reload()} describeError={(e) => cartErrorMessage(e, '') || null}>
        {cart ? (
          <>
            {cart.hasUnavailableItems ? <Banner tone="error">Some items are unavailable. Edit your cart before checking out.</Banner> : null}

            {cart.vendors.map((v) => {
              const method = methods[v.vendorProfileId] ?? 'PICKUP';
              const q = quoteByVendor.get(v.vendorProfileId);
              const est = q ? estimateWords(q.estimate) : null;
              return (
                <View key={v.vendorProfileId}>
                  <SectionLabel>{v.businessName}</SectionLabel>
                  <Card>
                    {v.items.map((l) => (
                      <View key={l.id} style={{ flexDirection: 'row', justifyContent: 'space-between', marginBottom: 4 }}>
                        <Text style={{ color: colors.text, flex: 1 }}>
                          {l.title}
                          {l.variantLabel || l.variantTitle ? ` (${l.variantLabel ?? l.variantTitle})` : ''} ×{l.quantity}
                        </Text>
                        <Text style={{ color: colors.text }}>{formatPrice(l.lineSubtotalMinor, l.currency)}</Text>
                      </View>
                    ))}
                    <Text style={{ color: colors.muted, textAlign: 'right' }}>{formatPrice(v.subtotalMinor, cart.currency)}</Text>

                    <Text style={{ color: colors.text, fontWeight: '600', marginTop: 8 }}>Fulfilment</Text>
                    <View style={{ flexDirection: 'row', gap: 8, marginTop: 4 }}>
                      {(['PICKUP', 'DELIVERY'] as Method[]).map((m) => (
                        <Pressable
                          key={m}
                          onPress={() => setMethods((s) => ({ ...s, [v.vendorProfileId]: m }))}
                          disabled={placing}
                          accessibilityRole="radio"
                          accessibilityState={{ checked: method === m }}
                          accessibilityLabel={`${v.businessName}: ${m === 'PICKUP' ? 'Pickup' : 'Delivery'}`}
                          style={{
                            minHeight: 44,
                            justifyContent: 'center',
                            paddingHorizontal: 14,
                            borderRadius: 22,
                            borderWidth: 1,
                            borderColor: method === m ? colors.brand : colors.border,
                            backgroundColor: method === m ? '#dbeafe' : '#fff',
                          }}
                        >
                          <Text style={{ color: colors.text }}>{(method === m ? '✓ ' : '') + (m === 'PICKUP' ? 'Pickup' : 'Delivery')}</Text>
                        </Pressable>
                      ))}
                    </View>

                    {method === 'DELIVERY' && q ? (
                      q.deliverable ? (
                        <Text style={{ color: colors.muted, marginTop: 6 }}>
                          Delivery: {q.freeApplied ? 'Free' : formatPrice(q.feeMinor, cart.currency)}
                          {est ? ` · Est. ${est}` : ''}
                        </Text>
                      ) : (
                        <Text style={{ color: colors.warnText, fontWeight: '600', marginTop: 6 }}>
                          {undeliverableText(q, address.district, cart.currency)}
                        </Text>
                      )
                    ) : null}

                    <TextInput
                      value={notes[v.vendorProfileId] ?? ''}
                      onChangeText={(t) => setNotes((s) => ({ ...s, [v.vendorProfileId]: t }))}
                      placeholder="Notes for this store (optional)"
                      maxLength={1000}
                      accessibilityLabel={`Notes for ${v.businessName}`}
                      style={{ ...input, marginTop: 10 }}
                    />
                    {method === 'DELIVERY' ? (
                      <TextInput
                        value={instructions[v.vendorProfileId] ?? ''}
                        onChangeText={(t) => setInstructions((s) => ({ ...s, [v.vendorProfileId]: t }))}
                        placeholder="Delivery instructions (optional)"
                        maxLength={1000}
                        accessibilityLabel={`Delivery instructions for ${v.businessName}`}
                        style={{ ...input, marginTop: 8 }}
                      />
                    ) : null}
                  </Card>
                </View>
              );
            })}

            {delivering ? <AddressBlock value={address} onChange={setAddress} disabled={placing} /> : null}

            <SectionLabel>Order summary</SectionLabel>
            <Card>
              <Row label="Items" value={String(cart.itemCount)} />
              <Row label="Subtotal" value={formatPrice(cart.subtotalMinor, cart.currency)} />
              {delivering ? <Row label="Delivery" value={feeMinor == null ? '…' : feeMinor === 0 ? 'Free' : formatPrice(feeMinor, cart.currency)} /> : null}
              <Row label="Total" value={formatPrice(shownTotal, cart.currency)} bold />
              <Text style={{ color: colors.muted, marginTop: 6 }}>Taxes and fees are not yet calculated.</Text>
            </Card>

            {undeliverable.length > 0 ? (
              <Banner tone="warn">Some stores can’t deliver to {DISTRICT_LABELS[address.district]}. Switch them to Pickup or change the address.</Banner>
            ) : null}
            {error ? <Banner tone="error">{error}</Banner> : null}
            {wallet ? <Row label="Wallet available" value={formatPrice(wallet.availableMinor, wallet.currency)} /> : null}
            {canAfford.message ? <Banner tone="warn">{canAfford.message}</Banner> : null}

            <View style={{ marginTop: 8 }}>
              <Button
                label={placing ? 'Paying…' : `Pay ${formatPrice(shownTotal, cart.currency)} with wallet`}
                onPress={() => void submit(true)}
                busy={placing}
                disabled={blocked || (canAfford.known && !canAfford.sufficient)}
              />
            </View>
            <View style={{ marginTop: 8 }}>
              <Button label="Place order without paying now" variant="secondary" onPress={() => void submit(false)} busy={placing} disabled={blocked} />
            </View>
          </>
        ) : null}
      </AsyncView>

      {res.view === 'empty' ? (
        <EmptyState title="Your cart is empty" body="Add something to your cart before checking out." actionLabel="Browse products" onAction={() => router.replace('/customer' as never)} />
      ) : null}
    </ScrollView>
  );
}

function Row({ label, value, bold }: { label: string; value: string; bold?: boolean }) {
  return (
    <View style={{ flexDirection: 'row', justifyContent: 'space-between', marginBottom: 4 }}>
      <Text style={{ color: bold ? colors.text : colors.muted, fontWeight: bold ? '700' : '400' }}>{label}</Text>
      <Text style={{ color: colors.text, fontWeight: bold ? '700' : '600' }}>{value}</Text>
    </View>
  );
}

function AddressBlock({ value, onChange, disabled }: { value: AddressForm; onChange: (a: AddressForm) => void; disabled: boolean }) {
  const set = <K extends keyof AddressForm>(k: K, v: AddressForm[K]) => onChange({ ...value, [k]: v });
  const field = (k: Exclude<keyof AddressForm, 'district'>, label: string, extra: object = {}) => (
    <View style={{ marginBottom: 10 }}>
      <Text style={{ color: colors.text, marginBottom: 2 }}>{label}</Text>
      <TextInput value={value[k]} onChangeText={(t) => set(k, t)} editable={!disabled} accessibilityLabel={label} style={input} {...extra} />
    </View>
  );
  return (
    <View>
      <SectionLabel>Delivery address & contact</SectionLabel>
      <Text style={{ color: colors.muted, marginBottom: 8 }}>Where the driver is taking it, and who to ask for.</Text>
      {field('fullName', 'Full name', { autoComplete: 'name' })}
      {field('phone', 'Phone', { keyboardType: 'phone-pad' })}
      {field('addressLine1', 'Street address')}
      {field('addressLine2', 'Address line 2 (optional)')}
      {field('city', 'City, town or village')}
      <Text style={{ color: colors.text, marginBottom: 4 }}>District</Text>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 12 }}>
        {DISTRICTS.map((d: District) => (
          <Pressable
            key={d}
            onPress={() => set('district', d)}
            disabled={disabled}
            accessibilityRole="button"
            accessibilityState={{ selected: value.district === d }}
            accessibilityLabel={`District ${DISTRICT_LABELS[d]}`}
            style={{
              minHeight: 44,
              justifyContent: 'center',
              paddingHorizontal: 12,
              borderRadius: 22,
              borderWidth: 1,
              borderColor: value.district === d ? colors.brand : colors.border,
              backgroundColor: value.district === d ? '#dbeafe' : '#fff',
            }}
          >
            <Text style={{ color: colors.text }}>{(value.district === d ? '✓ ' : '') + DISTRICT_LABELS[d]}</Text>
          </Pressable>
        ))}
      </View>
    </View>
  );
}
