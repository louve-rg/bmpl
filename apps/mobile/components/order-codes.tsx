import { useEffect, useState } from 'react';
import { Text, View } from 'react-native';
import { Banner, Button, Card, colors } from './ui';
import { mobileApi } from '../lib/api';
import { errorMessage } from '../lib/http';
import { ordersApi, type PickupPinView } from '../lib/orders';

const api = ordersApi(mobileApi);
const code = { color: colors.text, fontWeight: '700', fontSize: 28, letterSpacing: 6 } as const;

/**
 * The customer's delivery code, as web's DeliveryCodeReveal: revealed on request
 * (GET /deliveries/:id/pin), to be shared with the driver on arrival. Whether it exists, and
 * whether it has been verified, is the API's answer; a refusal is shown in the server's words.
 */
export function DeliveryCode({ deliveryId }: { deliveryId: string }) {
  const [pin, setPin] = useState<string | null>(null);
  const [verified, setVerified] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function reveal() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api.deliveryPin(deliveryId);
      if (r.verificationStatus === 'VERIFIED') {
        setVerified(true);
        setPin(null);
      } else {
        setPin(r.deliveryPin);
      }
    } catch (e) {
      setError(errorMessage(e, 'Could not load your delivery code.'));
    } finally {
      setBusy(false);
    }
  }

  if (verified) return <Text style={{ color: colors.okText, marginTop: 8 }}>Delivery code verified.</Text>;
  return (
    <View style={{ marginTop: 8 }}>
      {error ? <Banner tone="error">{error}</Banner> : null}
      {pin ? (
        <Card>
          <Text style={{ color: colors.muted }}>Delivery code</Text>
          <Text style={code} accessibilityLabel={`Delivery code ${pin}`}>{pin}</Text>
          <Text style={{ color: colors.muted }}>Share this code with your driver on arrival.</Text>
        </Card>
      ) : (
        <Button label="Show delivery code" variant="secondary" onPress={() => void reveal()} busy={busy} />
      )}
    </View>
  );
}

/**
 * The store pickup code for a PICKUP vendor-order, as web's CustomerPickupCode: the code while
 * the order is READY_FOR_PICKUP, "Collected" once picked up, nothing otherwise. Only mount for
 * PICKUP vendor-orders. It loads by itself and stays silent if the API will not say.
 */
export function PickupCode({ vendorOrderId }: { vendorOrderId: string }) {
  const [pin, setPin] = useState<PickupPinView | null>(null);
  useEffect(() => {
    let live = true;
    api
      .pickupPin(vendorOrderId)
      .then((p) => live && setPin(p))
      .catch(() => live && setPin(null));
    return () => {
      live = false;
    };
  }, [vendorOrderId]);

  if (!pin) return null;
  if (pin.status === 'READY_FOR_PICKUP' && pin.pickupPin) {
    return (
      <Card>
        <Text style={{ color: colors.muted }}>Pickup code</Text>
        <Text style={code} accessibilityLabel={`Pickup code ${pin.pickupPin}`}>{pin.pickupPin}</Text>
        <Text style={{ color: colors.muted }}>Show this code to the store to collect your order.</Text>
      </Card>
    );
  }
  if (pin.status === 'PICKED_UP') {
    return (
      <Card>
        <Text style={{ color: colors.okText, fontWeight: '600' }}>Collected</Text>
        {pin.pickedUpAt ? <Text style={{ color: colors.muted }}>{new Date(pin.pickedUpAt).toLocaleString()}</Text> : null}
      </Card>
    );
  }
  return null;
}

/**
 * Cancel the whole order. The phone does NOT know the cancel window (only the server does,
 * and it can change between loading and tapping), so the control is offered on any order that
 * is not already cancelled, and the server's answer decides, in its own words.
 */
export function CancelOrder({ orderId, onCancelled }: { orderId: string; onCancelled: () => void }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function cancel() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.cancel(orderId);
      setAsking(false);
      onCancelled();
    } catch (e) {
      setAsking(false);
      setError(errorMessage(e, 'We could not cancel this order.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <View style={{ marginTop: 8 }}>
      {error ? <Banner tone="error">{error}</Banner> : null}
      {asking ? (
        <Card>
          <Text style={{ color: colors.text }}>
            Cancel this order? If payment was already authorized, the amount will be returned to your BML wallet balance. This cannot be undone.
          </Text>
          <View style={{ marginTop: 8 }}><Button label="Yes, cancel order" onPress={() => void cancel()} busy={busy} /></View>
          <View style={{ marginTop: 8 }}><Button label="Keep order" variant="secondary" onPress={() => setAsking(false)} /></View>
        </Card>
      ) : (
        <Button label="Cancel order" variant="secondary" onPress={() => setAsking(true)} />
      )}
    </View>
  );
}
