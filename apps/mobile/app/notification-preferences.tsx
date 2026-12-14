import { useState } from 'react';
import { Stack } from 'expo-router';
import { ScrollView, Switch, Text, View } from 'react-native';
import { NEVER_SUPPRESSED_CATEGORIES, NOTIFICATION_CATEGORY_LABELS, type NotificationCategory } from '@bmpl/shared';
import { AsyncView, Banner, Card, colors } from '../components/ui';
import { mobileApi } from '../lib/api';
import { errorMessage } from '../lib/http';
import { notificationsApi, type NotificationPreference } from '../lib/notifications';
import { useResource } from '../lib/use-resource';

const api = notificationsApi(mobileApi);

export const OFF_MEANS_NONE = 'Turn a kind off and you get no notification of that kind at all.';
export const ALWAYS_ON = "Always on. You can't turn this off.";

/**
 * Which kinds of notification the person gets (web's preferences route). Only the in-app switch:
 * it is the one choice the API acts on. The categories are whatever the server returns, and the
 * ones it never suppresses are shown on and locked, because a saved "off" would be ignored.
 */
export default function NotificationPreferencesScreen() {
  const res = useResource<NotificationPreference[]>(() => api.preferences());
  // What this screen changed, kept per category: a save's reply lists every category and may
  // predate another switch, so it is never written over the list.
  const [changed, setChanged] = useState<Partial<Record<NotificationCategory, boolean>>>({});
  const [saving, setSaving] = useState<NotificationCategory[]>([]);
  const [error, setError] = useState<string | null>(null);

  async function set(category: NotificationCategory, inApp: boolean) {
    setError(null);
    setChanged((c) => ({ ...c, [category]: inApp }));
    setSaving((s) => [...s, category]);
    try {
      await api.setInApp(category, inApp);
    } catch (e) {
      setChanged((c) => ({ ...c, [category]: !inApp }));
      setError(errorMessage(e, 'Could not save that change.'));
    } finally {
      setSaving((s) => s.filter((x) => x !== category));
    }
  }

  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.bg }} contentContainerStyle={{ padding: 16 }}>
      <Stack.Screen options={{ title: 'Notification settings' }} />
      {error ? <Banner tone="error">{error}</Banner> : null}
      <AsyncView resolved={res} onRetry={() => void res.reload()}>
        <Text style={{ color: colors.muted, marginBottom: 8 }}>{OFF_MEANS_NONE}</Text>
        {(res.data ?? []).map((p) => {
          const locked = NEVER_SUPPRESSED_CATEGORIES.includes(p.category);
          const label = NOTIFICATION_CATEGORY_LABELS[p.category] ?? p.category;
          return (
            <Card key={p.category}>
              <View style={{ minHeight: 44, flexDirection: 'row', alignItems: 'center' }}>
                <View style={{ flex: 1, marginRight: 12 }}>
                  <Text style={{ color: colors.text, fontWeight: '600' }}>{label}</Text>
                  {locked ? <Text style={{ color: colors.muted, fontSize: 12 }}>{ALWAYS_ON}</Text> : null}
                </View>
                <Switch
                  value={locked || (changed[p.category] ?? p.inApp)}
                  onValueChange={(v) => void set(p.category, v)}
                  disabled={locked || saving.includes(p.category)}
                  accessibilityLabel={label}
                />
              </View>
            </Card>
          );
        })}
      </AsyncView>
    </ScrollView>
  );
}
