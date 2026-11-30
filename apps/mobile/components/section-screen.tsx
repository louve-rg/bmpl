import { useRouter } from 'expo-router';
import { useState } from 'react';
import { ScrollView } from 'react-native';
import { Banner, Button, colors, EmptyState } from './ui';
import { useAuth } from '../lib/auth-context';
import { errorMessage } from '../lib/http';
import { NAV_SECTIONS, needsRoleSwitch, type SectionId } from '../lib/nav';

/**
 * The home of one audience section. Today every section but Driver is a
 * placeholder — the point of the foundation is that the next slice replaces
 * this body with a stack, not that it rewrites the shell. Nothing here claims a
 * feature the app does not have.
 */
export function SectionScreen({ id }: { id: SectionId }) {
  const { me, switchRole } = useAuth();
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const section = NAV_SECTIONS.find((s) => s.id === id);
  if (!me || !section) return null;

  const wrongRole = needsRoleSwitch(section, me);

  async function activate() {
    if (!section?.needsActiveRole) return;
    setBusy(true);
    setError(null);
    try {
      await switchRole(section.needsActiveRole);
    } catch (e) {
      setError(errorMessage(e, 'Could not switch role.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.bg }} contentContainerStyle={{ padding: 20 }}>
      {error ? <Banner tone="error">{error}</Banner> : null}
      {id === 'driver' ? (
        wrongRole ? (
          <>
            <EmptyState title="Switch to Delivery Driver" body="Your deliveries show while Delivery Driver is your active role." />
            <Button label="Switch to Delivery Driver" onPress={() => void activate()} busy={busy} />
          </>
        ) : (
          <Button label="My deliveries" onPress={() => router.push('/jobs')} />
        )
      ) : (
        <EmptyState title={`${section.title} is not in the app yet`} body="It is available on the BML website for now." />
      )}
    </ScrollView>
  );
}
