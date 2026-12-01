import { useRouter } from 'expo-router';
import { ScrollView } from 'react-native';
import { Button, colors, EmptyState } from './ui';
import { useAuth } from '../lib/auth-context';
import { NAV_SECTIONS, sectionAction, type SectionId } from '../lib/nav';

/**
 * The home of one audience section. Today every section but Driver is a
 * placeholder — the point of the foundation is that the next slice replaces
 * this body with a stack, not that it rewrites the shell. Nothing here claims a
 * feature the app does not have. What a section offers is `sectionAction`
 * (lib/nav.ts); it never depends on which role is active.
 */
export function SectionScreen({ id }: { id: SectionId }) {
  const { me } = useAuth();
  const router = useRouter();
  const section = NAV_SECTIONS.find((s) => s.id === id);
  if (!me || !section) return null;

  const action = sectionAction(section);

  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.bg }} contentContainerStyle={{ padding: 20 }}>
      {action.kind === 'open' ? (
        <Button label="My deliveries" onPress={() => router.push(action.href as never)} />
      ) : (
        <EmptyState title={`${section.title} is not in the app yet`} body="It is available on the BML website for now." />
      )}
    </ScrollView>
  );
}
