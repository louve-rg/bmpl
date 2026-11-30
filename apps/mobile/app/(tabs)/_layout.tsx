import { Redirect, Tabs } from 'expo-router';
import { colors, LoadingState } from '../../components/ui';
import { useAuth } from '../../lib/auth-context';
import { NAV_SECTIONS, visibleSections } from '../../lib/nav';

/**
 * The signed-in shell. Tabs are Home, one per audience section the user holds
 * an approved role for, and Account. Hidden sections stay registered with
 * `href: null` so a deep link to one still resolves — to a screen that the API
 * (not this menu) is the authority on. Visibility is not authorization.
 */
export default function TabsLayout() {
  const { loading, me } = useAuth();
  if (loading) return <LoadingState />;
  if (!me) return <Redirect href="/login" />;

  const shown = new Set(visibleSections(me).map((s) => s.id));

  return (
    <Tabs
      screenOptions={{
        headerStyle: { backgroundColor: colors.brand },
        headerTintColor: '#fff',
        tabBarActiveTintColor: colors.brand,
      }}
    >
      <Tabs.Screen name="home" options={{ title: 'Home', tabBarLabel: 'Home' }} />
      {NAV_SECTIONS.map((s) => (
        <Tabs.Screen
          key={s.id}
          name={s.id}
          options={{ title: s.title, tabBarLabel: s.title, href: shown.has(s.id) ? undefined : null }}
        />
      ))}
      <Tabs.Screen name="account" options={{ title: 'Account', tabBarLabel: 'Account' }} />
    </Tabs>
  );
}
