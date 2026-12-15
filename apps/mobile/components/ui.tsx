import type { ReactNode } from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';
import { errorMessage, isNetworkError } from '../lib/http';
import type { ResolvedView } from '../lib/resource-state';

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
  disabled,
  variant = 'primary',
  accessibilityLabel,
}: {
  label: string;
  /** Set when the visible label repeats on the screen and needs telling apart. */
  accessibilityLabel?: string;
  onPress: () => void;
  busy?: boolean;
  /** Not pressable, but the label stays readable (unlike `busy`, which shows a spinner). */
  disabled?: boolean;
  variant?: 'primary' | 'secondary';
}) {
  const primary = variant === 'primary';
  return (
    <Pressable
      onPress={onPress}
      disabled={busy || disabled}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      style={{
        backgroundColor: primary ? colors.brand : '#fff',
        borderWidth: primary ? 0 : 1,
        borderColor: colors.border,
        borderRadius: 10,
        minHeight: 48,
        paddingHorizontal: 16,
        alignItems: 'center',
        justifyContent: 'center',
        opacity: busy ? 0.7 : disabled ? 0.5 : 1,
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

/** Centered spinner for a first load. */
export function LoadingState({ label = 'Loading…' }: { label?: string }) {
  return (
    <View style={{ alignItems: 'center', padding: 32 }} accessibilityLiveRegion="polite">
      <ActivityIndicator color={colors.brand} />
      <Text style={{ color: colors.muted, marginTop: 8 }}>{label}</Text>
    </View>
  );
}

/** Nothing to show. Say what, and — when there is one — offer the next step. */
export function EmptyState({
  title,
  body,
  actionLabel,
  onAction,
}: {
  title: string;
  body?: string;
  actionLabel?: string;
  onAction?: () => void;
}) {
  return (
    <View style={{ alignItems: 'center', padding: 32 }}>
      <Text style={{ color: colors.text, fontWeight: '700', fontSize: 16, textAlign: 'center' }}>{title}</Text>
      {body ? <Text style={{ color: colors.muted, textAlign: 'center', marginTop: 6 }}>{body}</Text> : null}
      {actionLabel && onAction ? (
        <View style={{ marginTop: 16, alignSelf: 'stretch' }}>
          <Button label={actionLabel} onPress={onAction} variant="secondary" />
        </View>
      ) : null}
    </View>
  );
}

/** A failed load. A lost signal and a server refusal read differently, and both offer a retry. */
export function ErrorState({
  error,
  onRetry,
  describe,
}: {
  error: unknown;
  onRetry?: () => void;
  /** Words for a cause this screen knows about; falls back to the generic text. */
  describe?: (e: unknown) => string | null;
}) {
  const offline = isNetworkError(error);
  return (
    <View style={{ padding: 16 }}>
      <Banner tone={offline ? 'warn' : 'error'} actionLabel={onRetry ? 'Try again' : undefined} onAction={onRetry}>
        {describe?.(error) ??
          (offline ? 'No connection. Check your signal and try again.' : errorMessage(error, 'Could not load this. Please try again.'))}
      </Banner>
    </View>
  );
}

/** One tappable row in a list: title, optional second line, optional right-hand text, chevron when tappable. */
export function ListRow({
  title,
  subtitle,
  right,
  onPress,
}: {
  title: string;
  subtitle?: string;
  right?: string;
  onPress?: () => void;
}) {
  const body = (
    <View
      style={{
        backgroundColor: '#fff',
        minHeight: 56,
        paddingHorizontal: 14,
        paddingVertical: 10,
        flexDirection: 'row',
        alignItems: 'center',
        borderBottomWidth: 1,
        borderBottomColor: colors.bg,
      }}
    >
      <View style={{ flex: 1 }}>
        <Text style={{ color: colors.text, fontWeight: '600', fontSize: 16 }}>{title}</Text>
        {subtitle ? <Text style={{ color: colors.muted, marginTop: 2 }}>{subtitle}</Text> : null}
      </View>
      {right ? <Text style={{ color: colors.muted, marginLeft: 8 }}>{right}</Text> : null}
      {onPress ? <Text style={{ color: colors.muted, marginLeft: 8, fontSize: 18 }}>›</Text> : null}
    </View>
  );
  return onPress ? (
    <Pressable onPress={onPress} accessibilityRole="button" accessibilityLabel={title}>
      {body}
    </Pressable>
  ) : (
    body
  );
}

/**
 * Chooses between loading / error / empty / content from a resolved view (see
 * lib/use-resource). Content renders with a stale-failure banner above it when
 * a refresh failed but earlier data is still on screen.
 */
export function AsyncView({
  resolved,
  onRetry,
  empty,
  describeError,
  children,
}: {
  resolved: ResolvedView & { error: unknown };
  onRetry?: () => void;
  describeError?: (e: unknown) => string | null;
  /** Omit when the caller renders its own empty state (e.g. one with a route elsewhere). */
  empty?: { title: string; body?: string };
  children: ReactNode;
}) {
  switch (resolved.view) {
    case 'loading':
      return <LoadingState />;
    case 'error':
      return <ErrorState error={resolved.error} onRetry={onRetry} describe={describeError} />;
    case 'empty':
      if (!empty) return null;
      return <EmptyState title={empty.title} body={empty.body} actionLabel={onRetry ? 'Refresh' : undefined} onAction={onRetry} />;
    case 'ready':
      return (
        <>
          {resolved.staleError ? (
            <Banner tone="warn" actionLabel={onRetry ? 'Try again' : undefined} onAction={onRetry}>
              {isNetworkError(resolved.staleError) ? 'No connection.' : errorMessage(resolved.staleError, 'Could not refresh.')}{' '}
              Showing what was loaded earlier; it may be out of date.
            </Banner>
          ) : null}
          {children}
        </>
      );
  }
}
