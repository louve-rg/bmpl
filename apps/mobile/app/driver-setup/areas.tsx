import { useCallback, useEffect, useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { DISTRICT_LABELS, DISTRICTS, type District } from '@bmpl/shared';
import { Banner, Button, Card, colors, ErrorState, LoadingState } from '../../components/ui';
import { Check } from '../../components/form';
import { mobileApi } from '../../lib/api';
import { errorMessage } from '../../lib/http';
import { driverAccountApi, type ServiceArea } from '../../lib/driver-account';

const api = driverAccountApi(mobileApi);

const toggle = <T,>(list: T[], item: T): T[] => (list.includes(item) ? list.filter((x) => x !== item) : [...list, item]);

/** Where the driver will deliver: districts, then optionally towns inside a saved district. */
export default function DriverAreasScreen() {
  const [areas, setAreas] = useState<ServiceArea[] | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [picked, setPicked] = useState<District[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const next = await api.serviceAreas();
      setAreas(next);
      setPicked(next.filter((a) => a.isActive).map((a) => a.district));
    } catch (e) {
      setLoadError(e);
    }
  }, []);
  useEffect(() => void load(), [load]);

  if (loadError) return <ErrorState error={loadError} onRetry={() => void load()} />;
  if (!areas) return <LoadingState />;

  async function save() {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      await api.setDistricts(picked);
      setMessage('Districts saved.');
      await load();
    } catch (e) {
      setError(errorMessage(e, 'Could not save your districts.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.bg }} contentContainerStyle={{ padding: 16 }}>
      <Card>
        <Text style={{ color: colors.text, fontWeight: '700' }}>Districts you deliver in</Text>
        {DISTRICTS.map((d) => (
          <Check key={d} label={DISTRICT_LABELS[d]} accessibilityLabel={`District: ${DISTRICT_LABELS[d]}`} checked={picked.includes(d)} onToggle={() => setPicked((p) => toggle(p, d))} />
        ))}
        {error ? <Banner tone="error">{error}</Banner> : null}
        {message ? <Banner tone="info">{message}</Banner> : null}
        <Button label="Save districts" busy={busy} onPress={() => void save()} />
      </Card>
      {areas
        .filter((a) => a.isActive)
        .map((a) => (
          <Towns key={a.district} area={a} onSaved={load} />
        ))}
    </ScrollView>
  );
}

/** Narrow one saved district to towns the server lists. No town is ever typed or invented here. */
function Towns({ area, onSaved }: { area: ServiceArea; onSaved: () => Promise<void> }) {
  const name = DISTRICT_LABELS[area.district];
  const current = (area.cities ?? []).filter((c) => c.isActive).map((c) => c.city);
  const [options, setOptions] = useState<string[] | null>(null);
  const [picked, setPicked] = useState<string[]>(current);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function open() {
    setBusy(true);
    setError(null);
    try {
      const { cities } = await api.towns(area.district);
      // A saved town the server no longer lists stays, so it can be unticked.
      setOptions([...new Set([...cities, ...current])].sort((a, b) => a.localeCompare(b)));
    } catch (e) {
      setError(errorMessage(e, 'Could not load the towns.'));
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    setBusy(true);
    setError(null);
    try {
      await api.setTowns(area.district, picked);
      await onSaved();
    } catch (e) {
      setError(errorMessage(e, 'Could not save the towns.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <Text style={{ color: colors.text, fontWeight: '700' }}>{name}</Text>
      <Text style={{ color: colors.muted, marginBottom: 8 }}>
        {current.length ? `Only: ${current.join(', ')}` : `All of ${name}.`}
      </Text>
      {error ? <Banner tone="error">{error}</Banner> : null}
      {options === null ? (
        <Button label={`Choose towns in ${name}`} variant="secondary" busy={busy} onPress={() => void open()} />
      ) : options.length === 0 ? (
        <Text style={{ color: colors.muted }}>No towns are listed for {name} yet, so you cover all of it.</Text>
      ) : (
        <View>
          {options.map((city) => (
            <Check key={city} label={city} checked={picked.includes(city)} onToggle={() => setPicked((p) => toggle(p, city))} />
          ))}
          <Text style={{ color: colors.muted, marginBottom: 8 }}>With no town ticked you cover all of {name}.</Text>
          <Button label={`Save towns in ${name}`} busy={busy} onPress={() => void save()} />
        </View>
      )}
    </Card>
  );
}
