import { useCallback, useState } from 'react';
import { Stack, useFocusEffect, useRouter } from 'expo-router';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { AsyncView, Banner, Button, Card, colors } from '../../../components/ui';
import { mobileApi } from '../../../lib/api';
import { ApiError, errorMessage } from '../../../lib/http';
import { useResource } from '../../../lib/use-resource';
import {
  MAX_WORK_CATEGORIES,
  NO_PROFILE_NOTE,
  SELF_DECLARED_NOTE,
  toggleId,
  workCategoriesApi,
  type WorkCategoriesState,
} from '../../../lib/work-categories';

const api = workCategoriesApi(mobileApi);

/** Kinds of work the person says they will do. Self-declared; the API replaces the whole set on save. */
export default function WorkCategoriesScreen() {
  const res = useResource(api.load, (s) => s.categories.length === 0);
  // Coming back from the profile screen must show the new state without a manual refresh.
  useFocusEffect(
    useCallback(() => {
      void res.reload();
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []),
  );
  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.bg }} contentContainerStyle={{ padding: 16 }}>
      <Stack.Screen options={{ title: 'Kinds of work' }} />
      <AsyncView
        resolved={res}
        onRetry={() => void res.reload()}
        empty={{ title: 'No kinds of work are available yet', body: 'Check back later.' }}
      >
        {res.data ? <Editor key={res.data.selectedIds.join(',')} state={res.data} /> : null}
      </AsyncView>
    </ScrollView>
  );
}

function Editor({ state }: { state: WorkCategoriesState }) {
  const [selected, setSelected] = useState<string[]>(state.selectedIds);
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: 'info' | 'error'; text: string } | null>(null);

  if (!state.hasProfile) {
    return (
      <View>
        <Banner tone="warn">{NO_PROFILE_NOTE}</Banner>
        <Button label="Create your profile" onPress={() => router.push('/belize-connect/profile' as never)} />
      </View>
    );
  }

  async function save() {
    setBusy(true);
    setMsg(null);
    try {
      await api.save(selected);
      setMsg({ tone: 'info', text: selected.length ? 'Kinds of work saved.' : 'Kinds of work cleared.' });
    } catch (e) {
      setMsg({
        tone: 'error',
        text:
          e instanceof ApiError && e.status === 400
            ? 'One of the kinds of work you picked is no longer available. Go back, reopen this screen and save again. Nothing was changed.'
            : errorMessage(e, 'Could not save your kinds of work.'),
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <View>
      <Text style={{ color: colors.muted, marginBottom: 12 }}>{SELF_DECLARED_NOTE}</Text>
      {msg ? <Banner tone={msg.tone}>{msg.text}</Banner> : null}
      {selected.length === 0 ? (
        <Text style={{ color: colors.muted, marginBottom: 8 }}>You haven't chosen any kinds of work yet.</Text>
      ) : null}
      <Card>
        {state.categories.map((c) => {
          const on = selected.includes(c.id);
          const atMax = !on && selected.length >= MAX_WORK_CATEGORIES;
          return (
            <Pressable
              key={c.id}
              disabled={atMax}
              onPress={() => setSelected((s) => toggleId(s, c.id))}
              accessibilityRole="checkbox"
              accessibilityState={{ checked: on, disabled: atMax }}
              accessibilityLabel={c.name}
              style={{ minHeight: 44, flexDirection: 'row', alignItems: 'center', opacity: atMax ? 0.4 : 1 }}
            >
              <Text style={{ width: 28, color: colors.brand, fontSize: 18 }}>{on ? '☑' : '☐'}</Text>
              <Text style={{ color: colors.text, fontSize: 16 }}>{c.name}</Text>
            </Pressable>
          );
        })}
      </Card>
      <View style={{ marginTop: 12 }}>
        <Button label="Save kinds of work" onPress={() => void save()} busy={busy} />
      </View>
    </View>
  );
}
