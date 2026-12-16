'use client';

import { AddressField, emptyAddress, type AddressMethod, type AddressValue } from '../address/AddressField';
import { FormCard } from '../ui';
import { hubHoursSummary, type ShippingHub } from '../../lib/shipping';
import { useLiveHubHoursById } from '../../lib/use-live-hub-hours';

export interface EndpointValue {
  mode: 'DOOR' | 'HUB';
  hubId: string;
  /** How the customer chose to give us the address. */
  method: AddressMethod;
  savedAddressId: string | null;
  name: string;
  phone: string;
  email: string;
  company: string;
  address: string;
  addressLine2: string;
  city: string;
  district: string;
  instructions: string;
  latitude: number | null;
  longitude: number | null;
}

export const emptyEndpoint = (): EndpointValue => ({
  mode: 'DOOR',
  hubId: '',
  method: 'TYPED',
  savedAddressId: null,
  name: '',
  phone: '',
  email: '',
  company: '',
  address: '',
  addressLine2: '',
  city: '',
  district: '',
  instructions: '',
  latitude: null,
  longitude: null,
});

/* The two shapes carry the same facts under different names; these keep the
   translation in one place rather than scattered through the component. */
const toAddress = (v: EndpointValue): AddressValue => ({
  ...emptyAddress(v.method),
  method: v.method,
  savedAddressId: v.savedAddressId,
  fullName: v.name,
  phone: v.phone,
  email: v.email,
  company: v.company,
  addressLine1: v.address,
  addressLine2: v.addressLine2,
  city: v.city,
  district: v.district,
  instructions: v.instructions,
  latitude: v.latitude,
  longitude: v.longitude,
});

const fromAddress = (base: EndpointValue, a: AddressValue): EndpointValue => ({
  ...base,
  method: a.method,
  savedAddressId: a.savedAddressId,
  name: a.fullName,
  phone: a.phone,
  email: a.email,
  company: a.company,
  address: a.addressLine1,
  addressLine2: a.addressLine2,
  city: a.city,
  district: a.district,
  instructions: a.instructions,
  latitude: a.latitude,
  longitude: a.longitude,
});

/**
 * One end of a shipment: an address we collect from / deliver to, or a terminal
 * the customer handles themselves.
 *
 * The DOOR / TERMINAL choice comes first because it changes what the rest of the
 * form even asks for. Showing every field at once and disabling half of them
 * would make the customer read a form that mostly does not apply to them.
 *
 * The door case is the shared AddressField — the same component the rest of BML
 * collects addresses with, so pin/typed/saved behave identically wherever a
 * customer meets them, and there is one map implementation to keep correct
 * rather than several that drift.
 */
export function EndpointPicker({
  label,
  value,
  onChange,
  hubs,
  allowDoor,
  allowHub,
  contactLabel,
  onRefreshHubs,
}: {
  label: string;
  value: EndpointValue;
  onChange: (next: EndpointValue) => void;
  hubs: ShippingHub[];
  allowDoor: boolean;
  allowHub: boolean;
  /** "Sender" or "Recipient" — whose details these are. */
  contactLabel: string;
  /** Re-read the terminal list (MDF-1783): out-of-date hours then correct themselves while the form stays open. */
  onRefreshHubs?: () => unknown;
}) {
  const set = <K extends keyof EndpointValue>(key: K, v: EndpointValue[K]) => onChange({ ...value, [key]: v });
  const showDoor = value.mode === 'DOOR';
  // MDF-1776: "Open now" must not outlive the closing time while the booking form stays open.
  const liveHours = useLiveHubHoursById(hubs, onRefreshHubs);

  return (
    <div className="space-y-3">
      {allowDoor && allowHub && (
        <FormCard legend={label}>
          <div className="mt-2 grid grid-cols-2 gap-2">
            {(
              [
                { key: 'DOOR', title: 'An address', hint: 'We come to the door' },
                { key: 'HUB', title: 'A terminal', hint: 'Handled at the counter' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.key}
                type="button"
                onClick={() => set('mode', opt.key)}
                aria-pressed={value.mode === opt.key}
                className={`min-h-[56px] rounded-bmpl-md border px-3 py-2 text-left transition ${
                  value.mode === opt.key
                    ? 'border-belize-blue bg-blue-50 ring-1 ring-belize-blue'
                    : 'border-slate-300 hover:border-slate-400'
                }`}
              >
                <span className="block text-sm font-semibold text-belize-navy">{opt.title}</span>
                <span className="block text-xs text-slate-500">{opt.hint}</span>
              </button>
            ))}
          </div>
        </FormCard>
      )}

      {showDoor ? (
        <AddressField
          heading={allowDoor && allowHub ? `${contactLabel} details and address` : label}
          description={`Where we ${contactLabel === 'Sender' ? 'collect' : 'deliver'}, and who to contact.`}
          value={toAddress(value)}
          onChange={(a) => onChange(fromAddress(value, a))}
        />
      ) : (
        <FormCard legend={label}>
          <label className="mt-3 block">
            <span className="mb-1 block text-xs font-semibold uppercase tracking-wide text-slate-500">
              Terminal<span className="ml-0.5 text-rose-500">*</span>
            </span>
            <select
              value={value.hubId}
              onChange={(e) => set('hubId', e.target.value)}
              className="w-full min-h-[44px] rounded-bmpl-md border border-slate-300 px-3 text-base text-slate-900"
            >
              <option value="">Choose a terminal</option>
              {hubs.map((h) => {
                const l = liveHours(h.id);
                const summary = hubHoursSummary(l.hours, l.stale, l.selfUpdating);
                return (
                  <option key={h.id} value={h.id}>
                    {h.name} · {h.city}
                    {summary ? ` — ${summary.text}` : ''}
                  </option>
                );
              })}
            </select>
          </label>

          {/* Whatever the operator configured, shown at the point it matters. */}
          {hubs.find((h) => h.id === value.hubId)?.instructions && (
            <p className="mt-2 break-words rounded-bmpl-md bg-slate-50 px-3 py-2 text-sm text-slate-600">
              {hubs.find((h) => h.id === value.hubId)!.instructions}
            </p>
          )}

          {/*
           * HUB-HOURS-NO-CONSUMER: display/report only, exactly as the API
           * ships it — never a reason to disable this option or remove it
           * from the list above. A closed hub stays fully selectable; this
           * only tells the customer what to expect when they get there.
           */}
          {(() => {
            const l = liveHours(value.hubId);
            const summary = hubHoursSummary(l.hours, l.stale, l.selfUpdating);
            if (!summary) return null;
            return (
              <p className={`mt-2 text-sm font-medium ${summary.tone === 'open' ? 'text-emerald-700' : 'text-amber-700'}`}>
                {summary.text}
                {summary.reason && <span className="ml-1 font-normal text-slate-500">({summary.reason})</span>}
              </p>
            );
          })()}

          <div className="mt-4 grid gap-3 sm:grid-cols-2">
            <label className="block">
              <span className="mb-1 block text-xs font-semibold uppercase tracking-wide text-slate-500">
                {contactLabel} name<span className="ml-0.5 text-rose-500">*</span>
              </span>
              <input
                value={value.name}
                onChange={(e) => set('name', e.target.value)}
                className="w-full min-h-[44px] rounded-bmpl-md border border-slate-300 px-3 text-base"
              />
            </label>
            <label className="block">
              <span className="mb-1 block text-xs font-semibold uppercase tracking-wide text-slate-500">
                {contactLabel} phone<span className="ml-0.5 text-rose-500">*</span>
              </span>
              <input
                value={value.phone}
                onChange={(e) => set('phone', e.target.value)}
                inputMode="tel"
                placeholder="501-222-3333"
                className="w-full min-h-[44px] rounded-bmpl-md border border-slate-300 px-3 text-base"
              />
            </label>
          </div>

          {/* Destination only (contactLabel is "Recipient" there, never
              "Sender") -- this is MDF-746: a hub destination's recipient had
              no way to be emailed when the parcel is ready to collect, so
              the #695 "collection ready" mail was a silent no-op for every
              parcel ending at a terminal. Optional, deliberately: a sender
              often does not know the recipient's email, and requiring it
              would block bookings that work today. The origin side keeps no
              equivalent field -- a sender dropping off at a hub themselves
              has no "ready to collect" notification to receive. */}
          {contactLabel === 'Recipient' && (
            <label className="mt-3 block">
              <span className="mb-1 block text-xs font-semibold uppercase tracking-wide text-slate-500">
                {contactLabel} email <span className="font-normal normal-case text-slate-400">(optional)</span>
              </span>
              <input
                value={value.email}
                onChange={(e) => set('email', e.target.value)}
                type="email"
                inputMode="email"
                autoComplete="email"
                placeholder="name@example.com"
                className="w-full min-h-[44px] rounded-bmpl-md border border-slate-300 px-3 text-base"
              />
              <span className="mt-1 block text-xs text-slate-500">
                We email the recipient when the parcel is ready to collect. Without this, they can only find out
                by using the tracking link.
              </span>
            </label>
          )}

          <label className="mt-3 block">
            <span className="mb-1 block text-xs font-semibold uppercase tracking-wide text-slate-500">
              Anything the driver should know
            </span>
            <input
              value={value.instructions}
              onChange={(e) => set('instructions', e.target.value)}
              placeholder="Blue gate, ask for Marisol"
              className="w-full min-h-[44px] rounded-bmpl-md border border-slate-300 px-3 text-base"
            />
          </label>
        </FormCard>
      )}
    </div>
  );
}
