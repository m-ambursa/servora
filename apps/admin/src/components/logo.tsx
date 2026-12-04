import Link from 'next/link';

export function Logo({ href = '/' }: { href?: string }) {
  return (
    <Link href={href} className="flex items-center gap-2 rounded-control font-bold tracking-tight">
      <span
        aria-hidden="true"
        className="grid size-8 place-items-center rounded-[0.6rem] bg-accent text-[0.95rem] font-extrabold text-[#0b141a]"
      >
        S
      </span>
      <span className="text-lg">
        Servora <span className="text-sm font-medium text-muted-foreground">Admin</span>
      </span>
    </Link>
  );
}
