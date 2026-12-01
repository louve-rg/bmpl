import { useState } from 'react';
import { Stack } from 'expo-router';
import { Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { DISTRICTS, DISTRICT_LABELS, type District, type SeekerEmploymentStatus } from '@bmpl/shared';
import { AsyncView, Banner, Button, colors, SectionLabel } from '../../../components/ui';
import { mobileApi } from '../../../lib/api';
import { ApiError, errorMessage } from '../../../lib/http';
import { useResource } from '../../../lib/use-resource';
import {
  CANNOT_REMOVE_NOTE,
  EMPLOYMENT_STATUS_CHOICES,
  EMPLOYMENT_STATUS_LABELS,
  SELF_DECLARED_PROFILE_NOTE,
  canSaveProfile,
  formFrom,
  profileUpdate,
  seekerProfileApi,
  unremovableFields,
  type ProfileForm,
  type SeekerProfile,
  type TextField,
} from '../../../lib/seeker-profile';

const api = seekerProfileApi(mobileApi);
const input = { borderWidth: 1, borderColor: colors.border, borderRadius: 10, padding: 10, fontSize: 16, backgroundColor: '#fff' } as const;

/** Create or edit the job-seeker profile basics. Self-declared. */
export default function SeekerProfileScreen() {
  const res = useResource(api.load);
  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.bg }} contentContainerStyle={{ padding: 16 }}>
      <Stack.Screen options={{ title: 'My job-seeker profile' }} />
      <AsyncView resolved={res} onRetry={() => void res.reload()}>
        {res.data ? <Editor initial={res.data.profile} /> : null}
      </AsyncView>
    </ScrollView>
  );
}

function Editor({ initial }: { initial: SeekerProfile | null }) {
  const [saved, setSaved] = useState<SeekerProfile | null>(initial);
  const [form, setForm] = useState<ProfileForm>(formFrom(initial));
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: 'info' | 'error'; text: string } | null>(null);
  const set = <K extends keyof ProfileForm>(k: K, v: ProfileForm[K]) => setForm((f) => ({ ...f, [k]: v }));
  const stuck = unremovableFields(saved, form);

  async function save() {
    if (!canSaveProfile(form)) {
      setMsg({ tone: 'error', text: 'Enter the name you go by to continue.' });
      return;
    }
    setBusy(true);
    setMsg(null);
    try {
      const next = await api.save(profileUpdate(saved, form));
      setMsg({ tone: 'info', text: saved ? 'Profile saved.' : 'Profile created.' });
      setSaved(next);
      setForm(formFrom(next));
    } catch (e) {
      setMsg({
        tone: 'error',
        text:
          e instanceof ApiError && e.status === 403
            ? 'Your account cannot manage a job-seeker profile.'
            : errorMessage(e, 'Could not save your profile.'),
      });
    } finally {
      setBusy(false);
    }
  }

  const field = (k: 'preferredName' | TextField, label: string, extra: object = {}) => (
    <View style={{ marginBottom: 12 }}>
      <SectionLabel>{label}</SectionLabel>
      <TextInput
        value={form[k]}
        onChangeText={(v) => set(k, v)}
        accessibilityLabel={label}
        autoCapitalize={k === 'contactEmail' ? 'none' : 'sentences'}
        style={input}
        {...extra}
      />
      {k !== 'preferredName' && stuck.includes(k) ? <Text style={{ color: colors.warnText, marginTop: 4 }}>{CANNOT_REMOVE_NOTE}</Text> : null}
    </View>
  );

  const chips = <T extends string>(items: readonly T[], label: (t: T) => string, value: T | null, onPick: (t: T) => void) => (
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 12 }}>
      {items.map((t) => (
        <Pressable
          key={t}
          onPress={() => onPick(t)}
          accessibilityRole="button"
          accessibilityState={{ selected: value === t }}
          accessibilityLabel={label(t)}
          style={{
            minHeight: 44,
            justifyContent: 'center',
            paddingHorizontal: 12,
            borderRadius: 22,
            borderWidth: 1,
            borderColor: value === t ? colors.brand : colors.border,
            backgroundColor: value === t ? '#dbeafe' : '#fff',
          }}
        >
          <Text style={{ color: colors.text }}>{(value === t ? '✓ ' : '') + label(t)}</Text>
        </Pressable>
      ))}
    </View>
  );

  return (
    <View>
      <Text style={{ color: colors.muted, marginBottom: 12 }}>
        {SELF_DECLARED_PROFILE_NOTE} {saved ? '' : 'Only your name is needed to start.'}
      </Text>
      {msg ? <Banner tone={msg.tone}>{msg.text}</Banner> : null}
      {field('preferredName', 'Name you go by (required)')}
      {field('headline', 'Headline')}
      {field('summary', 'About you', { multiline: true, numberOfLines: 4 })}
      {field('contactEmail', 'Contact email', { keyboardType: 'email-address' })}
      {field('contactPhone', 'Contact phone', { keyboardType: 'phone-pad' })}
      <SectionLabel>District</SectionLabel>
      {chips<District>(DISTRICTS, (d) => DISTRICT_LABELS[d], form.district, (d) => set('district', d))}
      <SectionLabel>Where you are with work</SectionLabel>
      {chips<SeekerEmploymentStatus>(EMPLOYMENT_STATUS_CHOICES, (s) => EMPLOYMENT_STATUS_LABELS[s], form.employmentStatus, (s) => set('employmentStatus', s))}
      <Button label={saved ? 'Save profile' : 'Create profile'} onPress={() => void save()} busy={busy} />
    </View>
  );
}
