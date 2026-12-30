import Link from 'next/link';
import type { CreateSupportConversationInput } from '@bmpl/validation';

/** "Get help with this": opens the support form with this order or delivery attached. */
export function SupportLink({
  type,
  id,
  reference,
  label,
}: {
  type: NonNullable<CreateSupportConversationInput['relatedType']>;
  id: string;
  reference: string;
  label: string;
}) {
  return (
    <Link
      href={`/dashboard/messages?${new URLSearchParams({ support: type, id, ref: reference })}`}
      className="inline-flex min-h-[44px] items-center text-sm text-[color:var(--bmpl-link)] hover:underline"
    >
      {label}
    </Link>
  );
}
