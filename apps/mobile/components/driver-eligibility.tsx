import { useRouter } from 'expo-router';
import { useEffect, useState } from 'react';
import { Text, View } from 'react-native';
import { Button, Card, colors } from './ui';
import { mobileApi } from '../lib/api';
import { driverApi, type DriverEligibilityView } from '../lib/driver-api';

const api = driverApi(mobileApi);

export const ELIGIBLE_COPY = 'You are eligible for work. If your list is empty, there is nothing to offer you right now.';
export const OFFLINE_COPY = 'You are offline, so no new jobs are offered to you. Go online to receive them.';

/** What to list and how. Pure so the shapes are testable without rendering. */
export function eligibilityRows(v: DriverEligibilityView): Array<{ offline: boolean; text: string; code?: string }> {
  // `reasonDetails` is empty for a person with no driver profile, while `reasons` still carries the
  // sentence — so the text comes from `reasons`, and the code (when there is one) only marks OFFLINE.
  return v.reasons.map((text, i) => ({ text, offline: v.reasonDetails[i]?.code === 'OFFLINE', code: v.reasonDetails[i]?.code }));
}

/** The reasons a driver can act on from the phone. Anything else is decided by BML staff. */
const FIXES: Record<string, { label: string; href: string }> = {
  LICENCE_EXPIRED: { label: 'Update licence', href: '/driver-setup/profile' },
  NO_APPROVED_VEHICLE: { label: 'Update vehicles', href: '/driver-setup/vehicles' },
  NO_SERVICE_AREAS: { label: 'Choose areas', href: '/driver-setup/areas' },
};

/**
 * Why a driver may be offered no work, from GET /driver/eligibility. The server decides; this only
 * shows its answer. OFFLINE is a normal state (a calm note, not a problem), every other reason is
 * listed in the server's own words, and an eligible driver is told so. `refreshKey` re-reads it
 * after the driver changes their availability. Silent if it cannot be read.
 */
export function DriverEligibility({ refreshKey = 0 }: { refreshKey?: number }) {
  const [view, setView] = useState<DriverEligibilityView | null>(null);
  const router = useRouter();

  useEffect(() => {
    let live = true;
    api
      .eligibility()
      .then((v) => live && setView(v))
      .catch(() => live && setView(null));
    return () => {
      live = false;
    };
  }, [refreshKey]);

  if (!view) return null;
  const rows = eligibilityRows(view);
  const problems = rows.filter((r) => !r.offline);
  const offline = rows.some((r) => r.offline);
  return (
    <Card>
      {view.eligible ? <Text style={{ color: colors.text }}>{ELIGIBLE_COPY}</Text> : null}
      {offline ? <Text style={{ color: colors.muted }}>{OFFLINE_COPY}</Text> : null}
      {problems.length ? (
        <View>
          <Text style={{ color: colors.text, fontWeight: '700', marginTop: offline ? 8 : 0 }}>
            Why you may not be offered work
          </Text>
          {problems.map((r) => {
            const fix = r.code ? FIXES[r.code] : undefined;
            return (
              <View key={r.text} style={{ marginTop: 4 }}>
                <Text style={{ color: colors.text }}>• {r.text}</Text>
                {fix ? <Button label={fix.label} variant="secondary" onPress={() => router.push(fix.href as never)} /> : null}
              </View>
            );
          })}
        </View>
      ) : null}
    </Card>
  );
}
