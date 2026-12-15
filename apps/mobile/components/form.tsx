import { Pressable, Text, TextInput, View } from 'react-native';
import { colors } from './ui';

/** A labelled text box. The label is also the accessible name. */
export function Field({ label, value, onChange, keyboard }: { label: string; value: string; onChange: (v: string) => void; keyboard?: 'numeric' | 'phone-pad' }) {
  return (
    <View style={{ marginBottom: 10 }}>
      <Text style={{ color: colors.muted, marginBottom: 4 }}>{label}</Text>
      <TextInput
        value={value}
        onChangeText={onChange}
        keyboardType={keyboard}
        accessibilityLabel={label}
        style={{ backgroundColor: '#fff', borderWidth: 1, borderColor: colors.border, borderRadius: 8, minHeight: 44, paddingHorizontal: 10, color: colors.text }}
      />
    </View>
  );
}

/** A tick row. */
export function Check({ label, checked, onToggle, accessibilityLabel }: { label: string; checked: boolean; onToggle: () => void; accessibilityLabel?: string }) {
  return (
    <Pressable onPress={onToggle} accessibilityRole="checkbox" accessibilityState={{ checked }} aria-checked={checked} accessibilityLabel={accessibilityLabel ?? label} style={{ minHeight: 44, flexDirection: 'row', alignItems: 'center' }}>
      <Text style={{ color: colors.brand, fontSize: 18, width: 28 }}>{checked ? '☑' : '☐'}</Text>
      <Text style={{ color: colors.text, flex: 1 }}>{label}</Text>
    </Pressable>
  );
}

/** One choice out of a fixed list. */
export function Choice<T extends string>({ label, options, value, onChange, text }: { label: string; options: readonly T[]; value: T; onChange: (v: T) => void; text: (o: T) => string }) {
  return (
    <View style={{ marginBottom: 10 }}>
      <Text style={{ color: colors.muted, marginBottom: 4 }}>{label}</Text>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap' }}>
        {options.map((o) => (
          <Pressable
            key={o}
            onPress={() => onChange(o)}
            accessibilityRole="button"
            accessibilityState={{ selected: o === value }}
            accessibilityLabel={`${label}: ${text(o)}`}
            style={{ minHeight: 44, justifyContent: 'center', paddingHorizontal: 12, marginRight: 6, marginBottom: 6, borderRadius: 22, borderWidth: 1, borderColor: o === value ? colors.brand : colors.border, backgroundColor: o === value ? colors.brand : '#fff' }}
          >
            <Text style={{ color: o === value ? '#fff' : colors.text }}>{text(o)}</Text>
          </Pressable>
        ))}
      </View>
    </View>
  );
}
