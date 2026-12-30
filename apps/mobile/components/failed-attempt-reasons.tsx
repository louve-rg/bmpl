import { Pressable, Text, View } from 'react-native';
import { colors } from './ui';

/** Plain-words starting points for a report. They only fill the box: the driver can edit or replace the text, and no status changes by picking one. */
export const FAILED_ATTEMPT_REASONS = [
  'Recipient not available',
  'Nobody at the pickup',
  'Wrong or unreachable address',
  'Recipient refused the parcel',
] as const;

export function FailedAttemptReasons({ onPick }: { onPick: (reason: string) => void }) {
  return (
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 4 }}>
      {FAILED_ATTEMPT_REASONS.map((r) => (
        <Pressable
          key={r}
          onPress={() => onPick(r)}
          accessibilityRole="button"
          style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 16, paddingVertical: 6, paddingHorizontal: 12, backgroundColor: '#fff' }}
        >
          <Text style={{ color: colors.text }}>{r}</Text>
        </Pressable>
      ))}
    </View>
  );
}
