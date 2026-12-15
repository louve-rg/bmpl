import { useState } from 'react';
import { useRouter } from 'expo-router';
import { Pressable, ScrollView, Text, View } from 'react-native';
import type { RoleCode } from '@bmpl/shared';
import { Banner, Button, Card, colors, SectionLabel } from '../../components/ui';
import { useAuth } from '../../lib/auth-context';
import { errorMessage } from '../../lib/http';
import { visibleSections } from '../../lib/nav';

/** Account: identity, the approved-role switcher, every role with its status, sign out. */
export default function Account() {
  const { me, switchRole, signOut } = useAuth();
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (!me) return null;

  async function pick(roleCode: RoleCode) {
    if (busy || roleCode === me!.activeRole) return;
    setBusy(true);
    setError(null);
    try {
      await switchRole(roleCode);
    } catch (e) {
      setError(errorMessage(e, 'Could not switch role.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.bg }} contentContainerStyle={{ padding: 20 }}>
      <Text style={{ fontSize: 18, fontWeight: '700', color: colors.text }}>
        {me.firstName} {me.lastName}
      </Text>
      <Text style={{ color: colors.muted, marginBottom: 20 }}>{me.email}</Text>

      {error ? <Banner tone="error">{error}</Banner> : null}

      {visibleSections(me).some((s) => s.id === 'customer') ? (
        <Button label="My orders" variant="secondary" onPress={() => router.push('/orders')} />
      ) : null}

      {visibleSections(me).some((s) => s.id === 'driver') ? null : (
        <View style={{ marginBottom: 16 }}>
          <Button label="Deliver with BML" variant="secondary" onPress={() => router.push('/driver-setup/apply' as never)} />
        </View>
      )}

      <SectionLabel>Active role</SectionLabel>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 24 }}>
        {me.roles
          .filter((r) => r.isSelectable)
          .map((r) => {
            const active = r.roleCode === me.activeRole;
            return (
              <Pressable
                key={r.roleCode}
                onPress={() => void pick(r.roleCode)}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                style={{
                  paddingHorizontal: 14,
                  paddingVertical: 10,
                  borderRadius: 20,
                  backgroundColor: active ? colors.brand : '#fff',
                  borderWidth: 1,
                  borderColor: active ? colors.brand : colors.border,
                }}
              >
                <Text style={{ color: active ? '#fff' : '#334155', fontWeight: '600' }}>{r.label}</Text>
              </Pressable>
            );
          })}
      </View>

      <SectionLabel>Your roles</SectionLabel>
      <Card>
        {me.roles.map((r) => (
          <View key={r.roleCode} style={{ flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 8 }}>
            <Text style={{ color: colors.text, fontWeight: '500' }}>{r.label}</Text>
            <Text style={{ color: r.status === 'APPROVED' ? colors.okText : colors.warnText, fontSize: 13 }}>
              {r.status.replace(/_/g, ' ')}
            </Text>
          </View>
        ))}
      </Card>

      <Button label="Sign out" variant="secondary" onPress={() => void signOut()} />
    </ScrollView>
  );
}
