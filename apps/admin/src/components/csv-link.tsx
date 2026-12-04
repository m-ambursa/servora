import { buttonVariants } from '@servora/ui';
import { apiUrl } from '@/lib/api';

/** CSV downloads go straight to the API through the same-origin proxy (cookie auth, no-store). */
export function CsvLink({
  path,
  query,
  label = 'Download CSV',
}: {
  path: string;
  query?: Record<string, string | number | undefined>;
  label?: string;
}) {
  return (
    <a
      href={apiUrl(path, query)}
      className={buttonVariants({ variant: 'secondary', size: 'sm' })}
      download
    >
      {label}
    </a>
  );
}
