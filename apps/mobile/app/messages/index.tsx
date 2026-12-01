import { useCallback } from 'react';
import { useFocusEffect, useRouter } from 'expo-router';
import { RefreshControl, ScrollView, View } from 'react-native';
import { AsyncView, colors, ListRow } from '../../components/ui';
import { mobileApi } from '../../lib/api';
import { messagingApi, type ConversationSummary } from '../../lib/messaging';
import { relativeTime } from '../../lib/notifications';
import { useResource } from '../../lib/use-resource';

const api = messagingApi(mobileApi);

/** Your conversations, newest first, as the server lists them (it returns at most 100). */
export default function Messages() {
  const router = useRouter();
  const res = useResource<ConversationSummary[]>(() => api.list(), (d) => d.length === 0);
  // Coming back from a thread must show it as read without a manual refresh.
  useFocusEffect(
    useCallback(() => {
      void res.reload();
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []),
  );
  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: colors.bg }}
      contentContainerStyle={{ padding: 16 }}
      refreshControl={<RefreshControl refreshing={res.loading && !!res.data} onRefresh={() => void res.reload()} />}
    >
      <AsyncView resolved={res} onRetry={() => void res.reload()} empty={{ title: 'No messages yet', body: 'Conversations about your orders and deliveries appear here.' }}>
        <View style={{ borderRadius: 12, overflow: 'hidden' }}>
          {(res.data ?? []).map((c) => (
            <ListRow
              key={c.id}
              title={c.unreadCount > 0 ? `${c.subject} (${c.unreadCount} new)` : c.subject}
              subtitle={c.lastMessage ? c.lastMessage.preview : 'No messages yet'}
              right={c.lastMessageAt ? relativeTime(c.lastMessageAt) : undefined}
              onPress={() => router.push(`/messages/${c.id}` as never)}
            />
          ))}
        </View>
      </AsyncView>
    </ScrollView>
  );
}
