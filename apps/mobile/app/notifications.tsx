import { useState } from 'react';
import { Stack, useRouter } from 'expo-router';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { NOTIFICATION_CATEGORY_LABELS } from '@bmpl/shared';
import { AsyncView, Banner, Button, Card, colors } from '../components/ui';
import { mobileApi } from '../lib/api';
import { useAuth } from '../lib/auth-context';
import { errorMessage } from '../lib/http';
import { mobileTarget, notificationsApi, relativeTime, type NotificationItem, type NotificationPage } from '../lib/notifications';
import { useResource } from '../lib/use-resource';

const api = notificationsApi(mobileApi);

/**
 * The person's in-app notifications (web's notification centre, same routes). Read-state is
 * the server's; the unread number comes from GET /notifications/unread-count, never counted
 * here. A notification opens its subject ONLY where a phone screen exists for it; otherwise it
 * is readable and offers no tap. In-app only: nothing here is pushed or emailed.
 */
export default function NotificationsScreen() {
  const router = useRouter();
  const { me } = useAuth();
  const roles = (me?.roles ?? []).filter((r) => r.status === 'APPROVED').map((r) => r.roleCode);
  const res = useResource<NotificationPage>(() => api.list(), (d) => d.items.length === 0);
  const count = useResource<{ count: number }>(() => api.unreadCount());
  const [extra, setExtra] = useState<NotificationItem[]>([]);
  const [next, setNext] = useState<string | null | undefined>(undefined);
  const [readIds, setReadIds] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);

  const cursor = next === undefined ? res.data?.nextCursor ?? null : next;
  const items = [...(res.data?.items ?? []), ...extra];
  const isRead = (n: NotificationItem) => n.read || readIds.includes(n.id);
  const unread = count.data ? Math.max(0, count.data.count - readIds.length) : null;

  async function markRead(n: NotificationItem) {
    if (isRead(n)) return;
    setReadIds((c) => [...c, n.id]);
    try {
      await api.markRead(n.id);
      void count.reload();
    } catch (e) {
      setReadIds((c) => c.filter((x) => x !== n.id));
      setError(errorMessage(e, 'Could not mark this notification as read.'));
    }
  }
  async function markAll() {
    setError(null);
    try {
      await api.markAllRead();
      setReadIds(items.map((n) => n.id));
      void count.reload();
    } catch (e) {
      setError(errorMessage(e, 'Could not mark all as read.'));
    }
  }
  async function more() {
    if (!cursor) return;
    try {
      const p = await api.list(cursor);
      setExtra((c) => [...c, ...p.items]);
      setNext(p.nextCursor);
    } catch (e) {
      setError(errorMessage(e, 'Could not load more notifications.'));
    }
  }
  function open(n: NotificationItem, target: string) {
    void markRead(n);
    router.push(target as never);
  }

  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.bg }} contentContainerStyle={{ padding: 16 }}>
      <Stack.Screen options={{ title: 'Notifications' }} />
      {error ? <Banner tone="error">{error}</Banner> : null}
      <AsyncView resolved={res} onRetry={() => void res.reload()} empty={{ title: 'No notifications', body: 'You are all caught up.' }}>
        <Text style={{ color: colors.muted, marginBottom: 8 }}>{unread === null ? '' : unread === 0 ? 'Nothing unread.' : `${unread} unread`}</Text>
        {unread ? <View style={{ marginBottom: 8 }}><Button label="Mark all read" variant="secondary" onPress={() => void markAll()} /></View> : null}
        {items.map((n) => {
          const target = mobileTarget(n, roles);
          const read = isRead(n);
          const body = (
            <Card>
              <Text style={{ color: colors.muted, fontSize: 12 }}>
                {!read ? '● Unread · ' : ''}
                {NOTIFICATION_CATEGORY_LABELS[n.category] ?? n.category} · {relativeTime(n.createdAt)}
              </Text>
              <Text style={{ color: colors.text, fontWeight: read ? '500' : '700' }}>{n.title}</Text>
              <Text style={{ color: colors.muted }}>{n.body}</Text>
              {target ? <Text style={{ color: colors.brand, marginTop: 4 }}>Open</Text> : null}
            </Card>
          );
          return (
            <View key={n.id}>
              {target ? (
                <Pressable onPress={() => open(n, target)} accessibilityRole="button" accessibilityLabel={`Open: ${n.title}`}>
                  {body}
                </Pressable>
              ) : (
                body
              )}
              {!read && !target ? <View style={{ marginBottom: 8 }}><Button label="Mark read" variant="secondary" onPress={() => void markRead(n)} /></View> : null}
            </View>
          );
        })}
        {cursor ? <Button label="Load more" variant="secondary" onPress={() => void more()} /> : null}
      </AsyncView>
    </ScrollView>
  );
}
