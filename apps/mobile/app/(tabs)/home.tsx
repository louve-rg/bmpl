import { useCallback, useState } from 'react';
import { useFocusEffect, useRouter } from 'expo-router';
import { ScrollView, Text, View } from 'react-native';
import { Banner, Button, Card, colors, EmptyState, ListRow, SectionLabel } from '../../components/ui';
import { mobileApi } from '../../lib/api';
import { errorMessage } from '../../lib/http';
import { messagingApi } from '../../lib/messaging';
import { notificationsApi } from '../../lib/notifications';
import { useResource } from '../../lib/use-resource';
import { BELIZE_CONNECT_OPT_IN_NOTE, DISCOVERY_ENTRIES, canOptInToBelizeConnect, optInToBelizeConnect } from '../../lib/seeker-entry';
import { useAuth } from '../../lib/auth-context';
import { visibleSections } from '../../lib/nav';

/** Landing tab: who is signed in, and a way into each audience section they hold a role for. */
const notificationsClient = notificationsApi(mobileApi);
const messagingClient = messagingApi(mobileApi);

export default function Home() {
  const { me, offline, refreshMe } = useAuth();
  const router = useRouter();
  const unread = useResource<{ count: number }>(() => notificationsClient.unreadCount());
  const unreadMessages = useResource<{ count: number }>(() => messagingClient.unreadCount());
  // Coming back from the notifications screen must show the new number without a manual refresh.
  useFocusEffect(
    useCallback(() => {
      void unread.reload();
      void unreadMessages.reload();
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []),
  );
  const [optBusy, setOptBusy] = useState(false);
  const [optError, setOptError] = useState<string | null>(null);
  if (!me) return null;

  async function optIn() {
    if (optBusy) return;
    setOptBusy(true);
    setOptError(null);
    try {
      await optInToBelizeConnect(mobileApi);
      await refreshMe();
    } catch (e) {
      setOptError(errorMessage(e, 'Could not turn on Belize Connect.'));
    } finally {
      setOptBusy(false);
    }
  }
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

      <View style={{ borderRadius: 12, overflow: 'hidden', marginBottom: 8 }}>
        <ListRow
          title="Notifications"
          right={unread.data ? (unread.data.count > 0 ? `${unread.data.count} unread` : 'None unread') : undefined}
          onPress={() => router.push('/notifications' as never)}
        />
        <ListRow
          title="Messages"
          right={unreadMessages.data ? (unreadMessages.data.count > 0 ? `${unreadMessages.data.count} unread` : 'None unread') : undefined}
          onPress={() => router.push('/messages' as never)}
        />
      </View>

      <SectionLabel>Find and browse</SectionLabel>
      <View style={{ borderRadius: 12, overflow: 'hidden', marginBottom: 8 }}>
        {DISCOVERY_ENTRIES.map((e) => (
          <ListRow key={e.href} title={e.label} onPress={() => router.push(e.href as never)} />
        ))}
      </View>
      {canOptInToBelizeConnect(me) ? (
        <Card>
          <Text style={{ color: colors.text, fontWeight: '700' }}>Belize Connect workspace</Text>
          <Text style={{ color: colors.muted, marginBottom: 8 }}>{BELIZE_CONNECT_OPT_IN_NOTE} No approval is needed.</Text>
          {optError ? <Banner tone="error">{optError}</Banner> : null}
          <Button label="Turn on Belize Connect" onPress={() => void optIn()} busy={optBusy} />
        </Card>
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
