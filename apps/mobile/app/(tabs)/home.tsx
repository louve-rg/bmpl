import { useRouter } from 'expo-router';
import { ScrollView, Text, View } from 'react-native';
import { Banner, colors, EmptyState, ListRow, SectionLabel } from '../../components/ui';
import { useAuth } from '../../lib/auth-context';
import { visibleSections } from '../../lib/nav';

/** Landing tab: who is signed in, and a way into each audience section they hold a role for. */
export default function Home() {
  const { me, offline, refreshMe } = useAuth();
  const router = useRouter();
  if (!me) return null;
  const sections = visibleSections(me);

  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.bg }} contentContainerStyle={{ padding: 20 }}>
      <Text style={{ fontSize: 22, fontWeight: '700', color: colors.text }}>Hi, {me.firstName}</Text>
      <Text style={{ color: colors.muted, marginBottom: 20 }}>{me.email}</Text>

      {offline ? (
        <Banner tone="warn" actionLabel="Try again" onAction={() => void refreshMe()}>
          No connection. Showing what was last saved on this phone.
        </Banner>
      ) : null}

      <SectionLabel>Your areas</SectionLabel>
      {sections.length === 0 ? (
        <EmptyState
          title="Nothing to show yet"
          body="None of your roles has an area in the app yet. Your account details are under Account."
        />
      ) : (
        <View style={{ borderRadius: 12, overflow: 'hidden' }}>
          {sections.map((s) => (
            <ListRow key={s.id} title={s.title} onPress={() => router.push(`/${s.id}`)} />
          ))}
        </View>
      )}
    </ScrollView>
  );
}
