'use client';

import { useEffect } from 'react';
import { Alert, Button } from '../../../components/ui';

/**
 * Error boundary for the employer workspace segment. Without it, one bad field
 * in an API response blanked the whole page with no message (an applicant page
 * crashed on a null column). A boundary does not fix a contract mismatch; it
 * turns a blank screen into something a user can report and a developer can find.
 */
export default function EmployerSegmentError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error('Employer workspace error:', error);
  }, [error]);

  return (
    <div className="mx-auto max-w-2xl space-y-4 py-8">
      <Alert tone="error" title="This page could not be shown">
        Something went wrong while showing this part of your employer workspace. Try again; if it keeps
        happening, report it and include this reference{error.digest ? `: ${error.digest}` : ''}.
      </Alert>
      <Button type="button" onClick={reset}>
        Try again
      </Button>
    </div>
  );
}
