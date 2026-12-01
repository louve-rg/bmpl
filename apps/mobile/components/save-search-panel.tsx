import { useRef, useState } from 'react';
import { Pressable, Text, TextInput, View } from 'react-native';
import { Banner, Button, Card, colors } from './ui';
import { mobileApi } from '../lib/api';
import { errorMessage } from '../lib/http';
import type { PropertyFilters } from '../lib/realestate';
import { ALERT_CHANNEL_NOTE, describeSavedFilters, hasSavableFilters, savedFiltersOf, savedSearchesApi } from '../lib/saved-searches';

const api = savedSearchesApi(mobileApi);

/**
 * Saves the CURRENT search for the signed-in customer, optionally with new-listing alerts,
 * as web's SaveSearchButton does: filters stored as entered, nothing converted, and the
 * server's refusal (for example a non-customer account) shown in its own words.
 */
export function SaveSearchPanel({ filters, onSaved }: { filters: PropertyFilters; onSaved?: () => void }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [alerts, setAlerts] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const sending = useRef(false);

  if (!hasSavableFilters(filters)) return null;
  const toSave = savedFiltersOf(filters);
  const summary = describeSavedFilters(toSave);

  async function save() {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setError(null);
    try {
      await api.create(name.trim() || summary.slice(0, 80), toSave, alerts);
      setDone(true);
      setOpen(false);
      onSaved?.();
    } catch (e) {
      setError(errorMessage(e, 'Could not save this search.'));
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  if (done) return <Text style={{ color: colors.muted, marginTop: 8 }} accessibilityRole="alert">Search saved. Find it under Saved searches.</Text>;
  if (!open) return <View style={{ marginTop: 8 }}><Button label="Save this search" variant="secondary" onPress={() => setOpen(true)} /></View>;
  return (
    <Card>
      <Text style={{ color: colors.text }}>Saving: {summary}</Text>
      {error ? <Banner tone="error">{error}</Banner> : null}
      <TextInput value={name} onChangeText={setName} maxLength={80} placeholder="Name (optional)" accessibilityLabel="Search name" style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 10, padding: 10, fontSize: 16, marginVertical: 8 }} />
      <Pressable onPress={() => setAlerts(!alerts)} accessibilityRole="switch" accessibilityLabel="Alert me about new matching listings" accessibilityState={{ checked: alerts }} style={{ minHeight: 40, justifyContent: 'center' }}>
        <Text style={{ color: colors.text }}>{alerts ? '☑' : '☐'} Alert me when a new matching listing is published</Text>
      </Pressable>
      {alerts ? <Text style={{ color: colors.muted, marginBottom: 8 }}>{ALERT_CHANNEL_NOTE}</Text> : null}
      <Button label="Save search" onPress={() => void save()} busy={busy} />
      <View style={{ marginTop: 8 }}><Button label="Cancel" variant="secondary" onPress={() => setOpen(false)} /></View>
    </Card>
  );
}
