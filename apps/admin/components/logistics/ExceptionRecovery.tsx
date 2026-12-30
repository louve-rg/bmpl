'use client';

import { useState } from 'react';
import { recoverStrandedLegSchema, resolveLegExceptionSchema, type ResolveLegExceptionInput } from '@bmpl/validation';
import { api, type ApiError } from '../../lib/api';
import { Alert, Button, Textarea } from '../ui';

/**
 * Requirement 10's actual gap: resuming an exceptional leg where it stands, or
 * releasing an assigned driver back to the pool, without a return or reroute.
 * Deliberately a different panel from `ExceptionResolution` (which only covers
 * RETURN/REROUTE) — its name is a coincidence an earlier audit flagged
 * precisely because the two sound alike but call none of the same endpoints.
 *
 * Both resolutions share one endpoint, `POST legs/:id/resolve-exception`,
 * gated `logistics.operate` — the same permission that mounts this panel's
 * only trigger (the EXCEPTION branch in the parent page), so there is no
 * second permission check in here, same convention as `LegAssignModal`.
 *
 * Every refusal (already resolved by someone else, a settled return/reroute,
 * a collected parcel, a line-haul leg with no driver to release, …) is the
 * server's own sentence, surfaced verbatim — this panel does not pre-empt any
 * of them with a guess, it just lets the operator try and reads back why not.
 *
 * WORKER-HUB-LEG-ADMIN-GAPS: a THIRD action, `POST legs/:id/recover-stranded`
 * (MDF-1074), had zero UI callers at all — a leg left in EXCEPTION after its
 * OWN shipment was already resolved another way (returned/rerouted) had no
 * button anywhere that could move it off "stranded," because `resolve-exception`
 * above correctly refuses both of ITS resolutions for exactly this leg (the
 * original attempt is over). `stranded` tells this panel it is mounted on one
 * of those dead-end legs: it then offers ONLY `Recover`, never RESUME/RELEASE
 * DRIVER, because the server's own guard (`isStrandedDeadEnd`) would refuse
 * both of those here every time — same "do not offer a button guaranteed to
 * be refused" discipline the parent page already applies to depart/arrive/handoff.
 */

type Resolution = ResolveLegExceptionInput['resolution'];
export type Action = Resolution | 'RECOVER_STRANDED';

/**
 * Which codes a RESUME replaced, as the server reports it (MDF-1886). Booleans
 * only: no admin surface shows a code. Absent on an older API.
 */
export interface CodeRotated {
  pickup?: boolean;
  handoff?: boolean;
  lineHaulPropagated?: boolean;
}

type LegKind = 'FIRST_MILE' | 'LINE_HAUL' | 'LAST_MILE' | 'DIRECT';

const DESK = 'Someone with the logistics.verify permission can reveal it at the handoff desk.';

function replacedCodes(legKind: LegKind | undefined, rotated: CodeRotated | undefined): string[] {
  if (!rotated) return [];
  const replaced = 'was replaced and the old one no longer works. Nothing was sent.';
  const lines: string[] = [];
  if (rotated.pickup) {
    const sender = legKind === 'FIRST_MILE' || legKind === 'DIRECT' ? ' The sender can see the new one on their shipment page.' : '';
    lines.push(`The pickup code ${replaced}${sender}`);
  }
  if (rotated.handoff) {
    const who =
      legKind === 'LINE_HAUL'
        ? ` ${DESK}`
        : legKind === 'FIRST_MILE'
          ? ' The courier can see the new one in their app.'
          : legKind === 'LAST_MILE' || legKind === 'DIRECT'
            ? ' The recipient must open their parcel or tracking page and ask for it again.'
            : '';
    lines.push(`The ${legKind === 'LAST_MILE' || legKind === 'DIRECT' ? 'delivery' : 'handoff'} code ${replaced}${who}`);
  }
  // Right after a resume that leg is still PENDING and the desk does not list it yet.
  if (rotated.lineHaulPropagated) {
    lines.push(`The next line-haul code ${replaced} Once the courier has handed in, someone with the logistics.verify permission can reveal it at the handoff desk.`);
  }
  return lines;
}

/**
 * The confirmation for a recovery. Exported because the leg usually leaves
 * EXCEPTION on the reload that follows, which unmounts the panel below — the
 * page has to keep saying what happened (MDF-1844).
 */
export function RecoveryNotice({ done, legKind, rotated }: { done: Action; legKind?: LegKind; rotated?: CodeRotated }) {
  return (
    <Alert
      tone="success"
      title={done === 'RESUME' ? 'Leg resumed' : done === 'RELEASE_DRIVER' ? 'Driver released' : 'Leg recovered'}
    >
      {done === 'RESUME'
        ? 'The leg continues where it stood.'
        : done === 'RELEASE_DRIVER'
          ? 'The driver was released and the leg is back in the dispatch pool.'
          : 'This leg is no longer stranded. Any driver assignment on it was released, and it is now closed out administratively — nothing was charged.'}
      {replacedCodes(legKind, rotated).map((line) => (
        <p key={line} className="mt-1">
          {line}
        </p>
      ))}
    </Alert>
  );
}

export function ExceptionRecovery({
  legId,
  legKind,
  stranded,
  onResolved,
}: {
  legId: string;
  /** A transport leg is worked by a carrier, not a driver — the server refuses RELEASE_DRIVER for one by name; hiding the trigger here is the cleaner UI, not a second copy of that rule. */
  legKind: 'FIRST_MILE' | 'LINE_HAUL' | 'LAST_MILE' | 'DIRECT';
  /**
   * True when this leg's shipment has already been resolved another way
   * (returned/rerouted) while the leg itself still reads EXCEPTION —
   * `AdminLogisticsController.recoverStranded`'s own precondition, computed
   * by the parent from the shipment status it already has. Never guessed
   * here: the parent is the one place that already reads both the leg and
   * the shipment this panel cannot see on its own.
   */
  stranded: boolean;
  onResolved: (done: Action, rotated?: CodeRotated) => Promise<void>;
}) {
  const [action, setAction] = useState<Action | null>(null);
  const [note, setNote] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [done, setDone] = useState<Action | null>(null);
  const [rotated, setRotated] = useState<CodeRotated>();
  const [err, setErr] = useState<string | null>(null);

  function reset() {
    setAction(null);
    setNote('');
    setErr(null);
  }

  const check =
    action === 'RECOVER_STRANDED'
      ? recoverStrandedLegSchema.safeParse({ note: note.trim() })
      : action
        ? resolveLegExceptionSchema.safeParse({ resolution: action, note: note.trim() })
        : null;

  async function submit() {
    if (!action || !check?.success) {
      setErr(check && !check.success ? check.error.issues[0]?.message ?? 'Say how it was resolved.' : null);
      return;
    }
    setSubmitting(true);
    setErr(null);
    try {
      const path = action === 'RECOVER_STRANDED' ? 'recover-stranded' : 'resolve-exception';
      const res = await api.post<{ codeRotated?: CodeRotated } | undefined>(`/admin/logistics/legs/${legId}/${path}`, check.data);
      setRotated(res?.codeRotated);
      setDone(action);
      await onResolved(action, res?.codeRotated);
    } catch (e) {
      setErr((e as ApiError).message ?? 'That action was refused.');
    } finally {
      setSubmitting(false);
    }
  }

  if (done) return <RecoveryNotice done={done} legKind={legKind} rotated={rotated} />;

  if (action === null) {
    if (stranded) {
      return (
        <div className="mt-2">
          <p className="text-xs text-[color:var(--bmpl-text-muted)]">
            This shipment was already resolved another way (returned or rerouted) while this leg was still in exception — it has
            no way forward of its own anymore. Recovering it releases any driver still assigned and closes it out; nothing is
            charged.
          </p>
          <Button variant="outline" size="sm" className="mt-2" onClick={() => setAction('RECOVER_STRANDED')}>
            Recover this leg
          </Button>
        </div>
      );
    }
    return (
      <div className="mt-2 flex flex-wrap gap-2">
        <Button variant="outline" size="sm" onClick={() => setAction('RESUME')}>
          Resume
        </Button>
        {legKind !== 'LINE_HAUL' && (
          <Button variant="outline" size="sm" onClick={() => setAction('RELEASE_DRIVER')}>
            Release driver
          </Button>
        )}
      </div>
    );
  }

  const title = action === 'RESUME' ? 'Resume this leg' : action === 'RELEASE_DRIVER' ? 'Release the assigned driver' : 'Recover this leg';
  const explanation =
    action === 'RESUME'
      ? 'One more step: add a note below, then confirm. The leg continues from where it stood; if the exception was a PIN lockout, the attempt counter is cleared.'
      : action === 'RELEASE_DRIVER'
        ? 'One more step: add a note below, then confirm. Only possible while the parcel has not yet been collected — the leg goes back to the dispatch pool.'
        : 'One more step: say why below, then confirm. This releases any driver still assigned to this leg and marks it closed — nothing is charged and nothing else about this shipment changes.';
  const submitLabel = action === 'RESUME' ? 'Resume leg' : action === 'RELEASE_DRIVER' ? 'Release driver' : 'Recover leg';

  return (
    <div className="bmpl-panel mt-3 p-3">
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-semibold text-[color:var(--bmpl-text)]">{title}</h3>
        <button type="button" onClick={reset} className="text-xs font-medium text-[color:var(--bmpl-text-muted)] hover:underline">
          Cancel
        </button>
      </div>

      <p className="mt-1 text-xs text-[color:var(--bmpl-text-muted)]">{explanation}</p>

      <label className="mt-3 block text-xs font-semibold uppercase tracking-wide text-[color:var(--bmpl-text-muted)]" htmlFor={`recovery-note-${legId}`}>
        Note
      </label>
      <Textarea
        id={`recovery-note-${legId}`}
        rows={2}
        value={note}
        onChange={(e) => setNote(e.target.value)}
        placeholder="What was done to resolve this?"
        className="mt-1"
        // TERM-HANDOFF-LOCK-STRANDS-THE-PARCEL-WITH-NO-UNLOCK: "Resume" is
        // step one -- it only opens this panel, which looked enough like
        // the rest of the page's neutral cards that a careful tester
        // scripted against the page's text missed that anything had
        // changed. Moving focus here the instant the panel opens is a
        // second, independent signal (visible caret, screen-reader
        // announcement of the Note label) that something opened and needs
        // a further action -- not relying on the copy above alone.
        autoFocus
      />

      {/* TERM-HANDOFF-LOCK-STRANDS-THE-PARCEL-WITH-NO-UNLOCK: the same
          defect class as #745 -- a disabled submit with no explanation is a
          literal zero-effect click, not a working control the operator
          simply hasn't finished filling in. `submit()`'s own err-setting
          branch below never runs while the button stays disabled, so that
          message alone could never reach an operator who left the note too
          short. Shown unconditionally while the note is invalid, not only
          after a submit attempt. */}
      {check && !check.success && (
        <p className="mt-1 text-xs text-[color:var(--bmpl-text-muted-strong)]">{check.error.issues[0]?.message ?? 'Say how it was resolved.'}</p>
      )}

      {err && <p className="mt-2 text-sm font-medium text-red-600">{err}</p>}

      <Button size="sm" className="mt-3" onClick={() => void submit()} disabled={submitting || !check?.success}>
        {submitting ? 'Submitting…' : submitLabel}
      </Button>
    </div>
  );
}
