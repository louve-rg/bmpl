import { useCallback, useEffect, useState } from 'react';
import { ScrollView, Text } from 'react-native';
import { DISTRICT_LABELS, DISTRICTS, VEHICLE_OWNERSHIP, type District, type VehicleOwnership } from '@bmpl/shared';
import { Banner, Button, colors, ErrorState, LoadingState } from '../../components/ui';
import { Check, Choice, Field } from '../../components/form';
import { mobileApi } from '../../lib/api';
import { errorMessage } from '../../lib/http';
import { changedFields, dateField, driverAccountApi, type DriverDetails } from '../../lib/driver-account';

const api = driverAccountApi(mobileApi);

const OWNERSHIP: Record<VehicleOwnership, string> = { OWNED: 'Owned', LEASED: 'Leased', BORROWED: 'Borrowed', NONE: 'None' };

const formOf = (p: DriverDetails | null) => ({
  legalName: p?.legalName ?? '',
  displayName: p?.displayName ?? '',
  phone: p?.phone ?? '',
  homeDistrict: (p?.homeDistrict ?? DISTRICTS[0]) as string,
  homeAddress: p?.homeAddress ?? '',
  emergencyContactName: p?.emergencyContactName ?? '',
  emergencyContactPhone: p?.emergencyContactPhone ?? '',
  licenceNumber: p?.licenceNumber ?? '',
  licenceExpiry: dateField(p?.licenceExpiry),
  vehicleOwnership: (p?.vehicleOwnership ?? 'NONE') as string,
  termsAccepted: p?.termsAccepted ?? false,
});

/** The driver's own details and licence. The server validates; its words are shown. */
export default function DriverDetailsScreen() {
  const [saved, setSaved] = useState<DriverDetails | null | undefined>(undefined);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [f, setF] = useState(formOf(null));
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const p = await api.details();
      setSaved(p);
      setF(formOf(p));
    } catch (e) {
      setLoadError(e);
    }
  }, []);
  useEffect(() => void load(), [load]);

  if (loadError) return <ErrorState error={loadError} onRetry={() => void load()} />;
  if (saved === undefined) return <LoadingState />;

  const set = (key: keyof typeof f) => (value: string | boolean) => {
    setF((now) => ({ ...now, [key]: value }));
    setMessage(null);
  };

  async function save() {
    setBusy(true);
    setError(null);
    setMessage(null);
    const body = changedFields(f, saved ? formOf(saved) : null, ['licenceExpiry']);
    try {
      if (saved && Object.keys(body).length === 0) {
        setMessage('Nothing has changed.');
        return;
      }
      if (saved) await api.updateDetails(body);
      else await api.createDetails(body);
      setSaved(await api.details());
      setMessage('Saved.');
    } catch (e) {
      setError(errorMessage(e, 'Could not save your details.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.bg }} contentContainerStyle={{ padding: 16 }}>
      <Field label="Legal name" value={f.legalName} onChange={set('legalName')} />
      <Field label="Display name" value={f.displayName} onChange={set('displayName')} />
      <Field label="Phone" value={f.phone} onChange={set('phone')} keyboard="phone-pad" />
      <Choice label="Home district" options={DISTRICTS} value={f.homeDistrict as District} onChange={set('homeDistrict')} text={(d) => DISTRICT_LABELS[d]} />
      <Field label="Home address (optional)" value={f.homeAddress} onChange={set('homeAddress')} />
      <Field label="Emergency contact name (optional)" value={f.emergencyContactName} onChange={set('emergencyContactName')} />
      <Field label="Emergency contact phone (optional)" value={f.emergencyContactPhone} onChange={set('emergencyContactPhone')} keyboard="phone-pad" />
      <Field label="Licence number" value={f.licenceNumber} onChange={set('licenceNumber')} />
      <Field label="Licence expiry (YYYY-MM-DD)" value={f.licenceExpiry} onChange={set('licenceExpiry')} />
      <Choice label="Vehicle ownership" options={VEHICLE_OWNERSHIP} value={f.vehicleOwnership as VehicleOwnership} onChange={set('vehicleOwnership')} text={(o) => OWNERSHIP[o]} />
      <Check label="I accept the driver terms and conditions" checked={f.termsAccepted} onToggle={() => set('termsAccepted')(!f.termsAccepted)} />
      <Text style={{ color: colors.muted, marginBottom: 10 }}>Photos and application documents are added on the BML website.</Text>
      {error ? <Banner tone="error">{error}</Banner> : null}
      {message ? <Banner tone="info">{message}</Banner> : null}
      <Button label="Save details" busy={busy} onPress={() => void save()} />
    </ScrollView>
  );
}
