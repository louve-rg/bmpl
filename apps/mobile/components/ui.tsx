import type { ReactNode } from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';

export const colors = {
  brand: '#1e40af',
  text: '#0f172a',
  muted: '#64748b',
  border: '#cbd5e1',
  bg: '#f1f5f9',
  warnBg: '#fffbeb',
  warnText: '#92400e',
  errBg: '#fef2f2',
  errText: '#b91c1c',
  okText: '#15803d',
};

/** A message the driver must see. `action` is the retry/check control, when there is one. */
export function Banner({
  tone,
  children,
  actionLabel,
  onAction,
}: {
  tone: 'error' | 'warn' | 'info';
  children: ReactNode;
  actionLabel?: string;
  onAction?: () => void;
}) {
  const bg = tone === 'error' ? colors.errBg : tone === 'warn' ? colors.warnBg : '#eff6ff';
  const fg = tone === 'error' ? colors.errText : tone === 'warn' ? colors.warnText : colors.brand;
  return (
    <View style={{ backgroundColor: bg, borderRadius: 10, padding: 12, marginBottom: 12 }} accessibilityRole="alert">
      <Text style={{ color: fg }}>{children}</Text>
      {actionLabel && onAction ? (
        <Pressable onPress={onAction} style={{ marginTop: 8, minHeight: 44, justifyContent: 'center' }}>
          <Text style={{ color: fg, fontWeight: '700', textDecorationLine: 'underline' }}>{actionLabel}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export function Button({
  label,
  onPress,
  busy,
  variant = 'primary',
}: {
  label: string;
  onPress: () => void;
  busy?: boolean;
  variant?: 'primary' | 'secondary';
}) {
  const primary = variant === 'primary';
  return (
    <Pressable
      onPress={onPress}
      disabled={busy}
      accessibilityRole="button"
      style={{
        backgroundColor: primary ? colors.brand : '#fff',
        borderWidth: primary ? 0 : 1,
        borderColor: colors.border,
        borderRadius: 10,
        minHeight: 48,
        paddingHorizontal: 16,
        alignItems: 'center',
        justifyContent: 'center',
        opacity: busy ? 0.7 : 1,
      }}
    >
      {busy ? (
        <ActivityIndicator color={primary ? '#fff' : colors.brand} />
      ) : (
        <Text style={{ color: primary ? '#fff' : '#334155', fontWeight: '700', fontSize: 16 }}>{label}</Text>
      )}
    </Pressable>
  );
}

export function SectionLabel({ children }: { children: ReactNode }) {
  return (
    <Text style={{ fontSize: 12, fontWeight: '700', color: colors.muted, textTransform: 'uppercase', marginBottom: 6 }}>
      {children}
    </Text>
  );
}

export function Card({ children }: { children: ReactNode }) {
  return <View style={{ backgroundColor: '#fff', borderRadius: 12, padding: 14, marginBottom: 12 }}>{children}</View>;
}
