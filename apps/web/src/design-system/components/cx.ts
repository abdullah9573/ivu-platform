/** Joins class names and drops the empty ones. */
export const cx = (...a: Array<string | false | null | undefined>) => a.filter(Boolean).join(' ');
