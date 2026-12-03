import { cva, type VariantProps } from 'class-variance-authority';
import type { HTMLAttributes, ReactNode } from 'react';
import { cn } from './cn';

const alert = cva('rounded-control border px-4 py-3 text-sm', {
  variants: {
    tone: {
      info: 'border-transparent bg-info-soft text-info-soft-foreground',
      success: 'border-transparent bg-primary-soft text-primary-soft-foreground',
      warning: 'border-transparent bg-warning-soft text-warning-soft-foreground',
      danger: 'border-transparent bg-danger-soft text-danger-soft-foreground',
    },
  },
  defaultVariants: { tone: 'info' },
});

interface AlertProps
  extends Omit<HTMLAttributes<HTMLDivElement>, 'title'>, VariantProps<typeof alert> {
  title?: ReactNode;
}

/** Errors are announced immediately (role=alert); other tones politely (role=status). */
export function Alert({ className, tone, title, children, ...props }: AlertProps) {
  return (
    <div
      role={tone === 'danger' ? 'alert' : 'status'}
      className={cn(alert({ tone }), className)}
      {...props}
    >
      {title ? <p className="font-semibold">{title}</p> : null}
      {children ? <div className={title ? 'mt-1' : undefined}>{children}</div> : null}
    </div>
  );
}
