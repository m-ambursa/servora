/** Prisma known-request error codes we translate explicitly. */
export function prismaErrorCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    return typeof err.code === 'string' ? err.code : undefined;
  }
  return undefined;
}

export const isUniqueViolation = (err: unknown): boolean => prismaErrorCode(err) === 'P2002';
