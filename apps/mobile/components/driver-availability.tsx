import { useEffect, useState } from 'react';
import { Text, View } from 'react-native';
import { Banner, Button, Card, colors } from './ui';
import { mobileApi } from '../lib/api';
import { errorMessage } from '../lib/http';
import { driverApi } from '../lib/driver-api';

const api = driverApi(mobileApi);

/**
 * Online / offline for the driver, against PATCH /driver/availability. New work is only offered
 * to a driver who is ONLINE, and the server decides who may go online (licence, approved vehicle,
 * service areas). The phone does not pre-judge that: the control is always offered unless the
 * driver is already online, and a refusal is shown in the server's own words with the status left
 * as the server last reported it. Silent if the driver has no profile or it cannot be read.
 */
export function DriverAvailability({ onChanged }: { onChanged?: () => void } = {}) {
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    api
      .profile()
      .then((p) => live && setStatus(p?.availability ?? null))
      .catch(() => live && setStatus(null));
    return () => {
      live = false;
    };
  }, []);

  async function change(next: 'ONLINE' | 'OFFLINE') {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const p = await api.setAvailability(next);
      setStatus(p.availability);
      onChanged?.();
    } catch (e) {
      setError(errorMessage(e, 'Could not change your availability.'));
    } finally {
      setBusy(false);
    }
  }

  if (!status) return null;
  const online = status === 'ONLINE';
  return (
    <Card>
      <Text style={{ color: colors.muted }}>Availability</Text>
      <Text style={{ color: colors.text, fontWeight: '700', fontSize: 18 }}>{LABEL[status] ?? status}</Text>
      {online ? null : <Text style={{ color: colors.muted }}>New jobs are only offered to drivers who are online.</Text>}
      {error ? <Banner tone="error">{error}</Banner> : null}
      <View style={{ marginTop: 8 }}>
        <Button
          label={online ? 'Go offline' : 'Go online'}
          variant={online ? 'secondary' : 'primary'}
          busy={busy}
          onPress={() => void change(online ? 'OFFLINE' : 'ONLINE')}
        />
      </View>
    </Card>
  );
}

const LABEL: Record<string, string> = { ONLINE: 'Online', OFFLINE: 'Offline', UNAVAILABLE: 'Unavailable', SUSPENDED: 'Suspended' };
