import { Alert } from './ui';

/**
 * Some admin list routes return at most `cap` rows and no total, so a full
 * answer is the only sign that rows may be missing. The caps live in the API
 * services (`take:`); change them there and here together.
 */
export function CappedListNotice({ count, cap, order, advice }: { count: number; cap: number; order: string; advice: string }) {
  if (count < cap) return null;
  return (
    <Alert tone="warning" className="mb-4">
      Only the first {cap} ({order}) are shown, so this list may be incomplete. {advice}
    </Alert>
  );
}
