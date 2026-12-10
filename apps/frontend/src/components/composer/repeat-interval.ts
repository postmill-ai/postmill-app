// A post's repeat interval is a positive whole number of days. The backend
// rejects anything else (KAN-499/KAN-687), and the composer treats any other
// value as "no repeat". Templates serialise the interval they were saved with
// at the top level (`inter`), so normalise legacy/stored values before
// restoring one into the composer.
export const toPositiveRepeatInterval = (
  value: unknown
): number | undefined => {
  const interval = typeof value === 'number' ? value : Number(value);
  return Number.isInteger(interval) && interval > 0 ? interval : undefined;
};
