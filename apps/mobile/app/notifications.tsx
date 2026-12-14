import { useEffect, useRef, useState } from 'react';
import { Stack, useRouter } from 'expo-router';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { NOTIFICATION_CATEGORIES, NOTIFICATION_CATEGORY_LABELS, type NotificationCategory } from '@bmpl/shared';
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
  // The same two filters web offers: one category (or all) and unread-only. The server does the filtering.
  const [category, setCategory] = useState<NotificationCategory | null>(null);
  const [unreadOnly, setUnreadOnly] = useState(false);
  const filters = { unread: unreadOnly, category: category ?? undefined };
  const filtered = unreadOnly || category !== null;
  const res = useResource<NotificationPage>(() => api.list(undefined, filters), (d) => d.items.length === 0);
  const count = useResource<{ count: number }>(() => api.unreadCount());
  const [extra, setExtra] = useState<NotificationItem[]>([]);
  const [next, setNext] = useState<string | null | undefined>(undefined);
  const [readIds, setReadIds] = useState<string[]>([]);
  const [dismissed, setDismissed] = useState<string[]>([]);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    setExtra([]);
    setNext(undefined);
    setReadIds([]);
    setError(null);
    void res.reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [category, unreadOnly]);
  const [error, setError] = useState<string | null>(null);

  const cursor = next === undefined ? res.data?.nextCursor ?? null : next;
  const items = [...(res.data?.items ?? []), ...extra].filter((n) => !dismissed.includes(n.id));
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
      const p = await api.list(cursor, filters);
      setExtra((c) => [...c, ...p.items]);
      setNext(p.nextCursor);
    } catch (e) {
      setError(errorMessage(e, 'Could not load more notifications.'));
    }
  }
  async function dismiss(n: NotificationItem) {
    setError(null);
    try {
      await api.remove(n.id);
      setDismissed((c) => [...c, n.id]);
      void count.reload();
    } catch (e) {
      setError(errorMessage(e, 'Could not dismiss this notification.'));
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
      <View style={{ marginBottom: 8 }}>
        <Button label="Notification settings" variant="secondary" onPress={() => router.push('/notification-preferences' as never)} />
      </View>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: 8 }}>
        {[null, ...NOTIFICATION_CATEGORIES].map((c) => {
          const on = c === category;
          const label = c === null ? 'All' : NOTIFICATION_CATEGORY_LABELS[c];
          return (
            <Pressable
              key={c ?? 'ALL'}
              onPress={() => setCategory(c)}
              accessibilityRole="button"
              accessibilityLabel={`Show ${label}`}
              accessibilityState={{ selected: on }}
              style={{ minHeight: 44, paddingHorizontal: 14, justifyContent: 'center', borderRadius: 20, marginRight: 8, backgroundColor: on ? colors.brand : '#fff', borderWidth: 1, borderColor: on ? colors.brand : colors.border }}
            >
              <Text style={{ color: on ? '#fff' : colors.text, fontWeight: '600' }}>{label}</Text>
            </Pressable>
          );
        })}
      </ScrollView>
      <Pressable
        onPress={() => setUnreadOnly((v) => !v)}
        accessibilityRole="switch"
        accessibilityLabel="Unread only"
        accessibilityState={{ checked: unreadOnly }}
        style={{ minHeight: 44, flexDirection: 'row', alignItems: 'center', marginBottom: 8 }}
      >
        <Text style={{ color: colors.brand, fontWeight: '700', marginRight: 8 }}>{unreadOnly ? '☑' : '☐'}</Text>
        <Text style={{ color: colors.text }}>Unread only</Text>
      </Pressable>
      <AsyncView resolved={res} onRetry={() => void res.reload()} empty={{ title: filtered ? 'Nothing matches this filter' : 'No notifications', body: filtered ? 'Change or clear the filter to see more.' : 'You are all caught up.' }}>
        <Text style={{ color: colors.muted, marginBottom: 8 }}>{unread === null ? '' : unread === 0 ? 'Nothing unread.' : `${unread} unread`}</Text>
        {unread ? <View style={{ marginBottom: 8 }}><Button label={filtered ? 'Mark all read (every category)' : 'Mark all read'} variant="secondary" onPress={() => void markAll()} /></View> : null}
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
              <View style={{ marginBottom: 8, flexDirection: 'row' }}>
                {!read && !target ? <View style={{ flex: 1, marginRight: 8 }}><Button label="Mark read" variant="secondary" onPress={() => void markRead(n)} /></View> : null}
                <View style={{ flex: 1 }}>
                  <Button label="Dismiss" variant="secondary" onPress={() => void dismiss(n)} />
                </View>
              </View>
            </View>
          );
        })}
        {cursor ? <Button label="Load more" variant="secondary" onPress={() => void more()} /> : null}
      </AsyncView>
    </ScrollView>
  );
}
