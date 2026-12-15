import { useCallback, useEffect, useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { VEHICLE_TYPES, type VehicleType } from '@bmpl/shared';
import { Banner, Button, Card, colors, EmptyState, ErrorState, LoadingState } from '../../components/ui';
import { Check, Choice, Field } from '../../components/form';
import { mobileApi } from '../../lib/api';
import { choosePhoto, UPLOAD_LIMITS, uploadFile } from '../../lib/files';
import { errorMessage } from '../../lib/http';
import { changedFields, dateField, driverAccountApi, type Vehicle } from '../../lib/driver-account';

const api = driverAccountApi(mobileApi);

const TYPES: Record<VehicleType, string> = { CAR: 'Car', MOTORCYCLE: 'Motorcycle', SCOOTER: 'Scooter', BICYCLE: 'Bicycle', VAN: 'Van', TRUCK: 'Truck', OTHER: 'Other' };
const REVIEW: Record<string, string> = { PENDING: 'Waiting for review', APPROVED: 'Approved', REJECTED: 'Rejected' };

const formOf = (v: Vehicle | null) => ({
  type: (v?.type ?? 'CAR') as string,
  make: v?.make ?? '',
  model: v?.model ?? '',
  year: v?.year == null ? '' : String(v.year),
  color: v?.color ?? '',
  licencePlate: v?.licencePlate ?? '',
  registrationNumber: v?.registrationNumber ?? '',
  registrationExpiry: dateField(v?.registrationExpiry),
  insuranceProvider: v?.insuranceProvider ?? '',
  insurancePolicyNumber: v?.insurancePolicyNumber ?? '',
  insuranceExpiry: dateField(v?.insuranceExpiry),
  isPrimary: v?.isPrimary ?? false,
  isActive: v?.isActive ?? true,
});

/** The driver's vehicles. Approval is decided by BML staff; this screen only shows it. */
export default function DriverVehiclesScreen() {
  const [vehicles, setVehicles] = useState<Vehicle[] | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  /** null = closed; 'new' = adding; otherwise the vehicle being edited. */
  const [editing, setEditing] = useState<Vehicle | 'new' | null>(null);
  const [f, setF] = useState(formOf(null));
  /** Keys of photos uploaded for the form that is open; sent with Save. */
  const [photoKeys, setPhotoKeys] = useState<string[]>([]);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      setVehicles(await api.vehicles());
    } catch (e) {
      setLoadError(e);
    }
  }, []);
  useEffect(() => void load(), [load]);

  if (loadError) return <ErrorState error={loadError} onRetry={() => void load()} />;
  if (!vehicles) return <LoadingState />;

  const open = (v: Vehicle | 'new') => {
    setEditing(v);
    setF(formOf(v === 'new' ? null : v));
    setPhotoKeys([]);
    setError(null);
    setConfirming(null);
  };
  const set = (key: keyof typeof f) => (value: string | boolean) => setF((now) => ({ ...now, [key]: value }));

  async function run(work: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await work();
      setEditing(null);
      setConfirming(null);
      await load();
    } catch (e) {
      setError(errorMessage(e, 'Could not save the vehicle.'));
    } finally {
      setBusy(false);
    }
  }

  async function addPhoto() {
    setError(null);
    setBusy(true);
    try {
      const file = await choosePhoto();
      if (!file) return;
      const key = await uploadFile(mobileApi, '/driver/vehicles/photo/upload', file, 'photo');
      setPhotoKeys((now) => [...now, key]);
    } catch (e) {
      setError(errorMessage(e, 'The photo was not uploaded.'));
    } finally {
      setBusy(false);
    }
  }

  function save() {
    const target = editing === 'new' ? null : editing;
    const { isPrimary, isActive, ...fields } = f;
    // A new vehicle sends only what was typed or chosen; the server has its own defaults.
    const next = target ? f : { ...fields, ...(isPrimary ? { isPrimary } : {}), ...(isActive ? {} : { isActive }) };
    const body = changedFields(next, target ? formOf(target) : null, ['year', 'registrationExpiry', 'insuranceExpiry']);
    if (typeof body.year === 'string') body.year = Number(body.year);
    if (photoKeys.length) body.photoKeys = photoKeys;
    if (target && Object.keys(body).length === 0) return setEditing(null);
    void run(() => (target ? api.updateVehicle(target.id, body) : api.addVehicle(body)));
  }

  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.bg }} contentContainerStyle={{ padding: 16 }}>
      {error ? <Banner tone="error">{error}</Banner> : null}
      {editing ? (
        <View>
          <Choice label="Type" options={VEHICLE_TYPES} value={f.type as VehicleType} onChange={set('type')} text={(t) => TYPES[t]} />
          <Field label="Make" value={f.make} onChange={set('make')} />
          <Field label="Model" value={f.model} onChange={set('model')} />
          <Field label="Year (optional)" value={f.year} onChange={set('year')} keyboard="numeric" />
          <Field label="Colour (optional)" value={f.color} onChange={set('color')} />
          <Field label="Licence plate" value={f.licencePlate} onChange={set('licencePlate')} />
          <Field label="Registration number (optional)" value={f.registrationNumber} onChange={set('registrationNumber')} />
          <Field label="Registration expiry (YYYY-MM-DD)" value={f.registrationExpiry} onChange={set('registrationExpiry')} />
          <Field label="Insurance provider (optional)" value={f.insuranceProvider} onChange={set('insuranceProvider')} />
          <Field label="Insurance policy number (optional)" value={f.insurancePolicyNumber} onChange={set('insurancePolicyNumber')} />
          <Field label="Insurance expiry (YYYY-MM-DD)" value={f.insuranceExpiry} onChange={set('insuranceExpiry')} />
          <Check label="Primary vehicle" checked={f.isPrimary} onToggle={() => set('isPrimary')(!f.isPrimary)} />
          {editing === 'new' ? null : <Check label="Active" checked={f.isActive} onToggle={() => set('isActive')(!f.isActive)} />}
          {editing === 'new' ? null : (
            <Banner tone="warn">Changing the plate, registration number or an expiry date sends this vehicle back for review.</Banner>
          )}
          <Text style={{ color: colors.muted, marginBottom: 4 }}>
            Vehicle photos: {UPLOAD_LIMITS.photo.text}.{editing === 'new' ? '' : ' New photos replace the ones on file.'}
            {photoKeys.length ? ` ${photoKeys.length} ready to save.` : ''}
          </Text>
          <View style={{ marginBottom: 8 }}>
            <Button label="Add vehicle photo" variant="secondary" disabled={busy || photoKeys.length >= 8} onPress={() => void addPhoto()} />
          </View>
          <Button label="Save vehicle" busy={busy} onPress={save} />
          <View style={{ marginTop: 8 }}>
            <Button label="Cancel" variant="secondary" onPress={() => setEditing(null)} />
          </View>
        </View>
      ) : (
        <View>
          {vehicles.length === 0 ? <EmptyState title="No vehicles yet" body="Add a vehicle so it can be reviewed." /> : null}
          {vehicles.map((v) => (
            <Card key={v.id}>
              <Text style={{ color: colors.text, fontWeight: '700' }}>{[v.year, v.make, v.model].filter(Boolean).join(' ')}</Text>
              <Text style={{ color: colors.muted }}>
                {TYPES[v.type] ?? v.type} · Plate {v.licencePlate}
                {v.isPrimary ? ' · Primary' : ''}
                {v.isActive ? '' : ' · Inactive'}
              </Text>
              <Text style={{ color: colors.text, marginTop: 4 }}>
                {REVIEW[v.approvalStatus] ?? v.approvalStatus}
                {v.rejectionReason ? `: ${v.rejectionReason}` : ''}
              </Text>
              <View style={{ marginTop: 8 }}>
                <Button label="Edit" variant="secondary" onPress={() => open(v)} />
              </View>
              <View style={{ marginTop: 8 }}>
                {confirming === v.id ? (
                  <Button label="Delete this vehicle" busy={busy} onPress={() => void run(() => api.deleteVehicle(v.id))} />
                ) : (
                  <Button label="Delete" variant="secondary" onPress={() => setConfirming(v.id)} />
                )}
              </View>
            </Card>
          ))}
          <Button label="Add vehicle" onPress={() => open('new')} />
        </View>
      )}
    </ScrollView>
  );
}
