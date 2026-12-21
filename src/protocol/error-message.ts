/** Extract a readable message from any thrown value. */
export const messageOf = (error: unknown): string => (
  error instanceof Error ? error.message : String(error)
);
