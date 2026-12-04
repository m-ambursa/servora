'use client';

import { Alert, Button } from '@servora/ui';
import { Dialog } from './dialog';

/** Shows a one-time password for a newly created account. It is never retrievable again. */
export function TemporaryPassword({
  title,
  value,
  onClose,
}: {
  title: string;
  value: { email: string; password: string } | null;
  onClose: () => void;
}) {
  return (
    <Dialog open={value !== null} title={title} onClose={onClose}>
      {value ? (
        <div className="grid gap-4">
          <Alert tone="warning">
            Give this temporary password to {value.email} in person or by phone. It is shown only
            once. They must change it and set up an authenticator app at first sign-in.
          </Alert>
          <p className="rounded-card bg-surface-muted p-3 text-center font-mono text-lg font-semibold break-all">
            {value.password}
          </p>
          <Button
            onClick={() => void navigator.clipboard?.writeText(value.password)}
            variant="secondary"
          >
            Copy password
          </Button>
          <Button onClick={onClose}>Done</Button>
        </div>
      ) : null}
    </Dialog>
  );
}
