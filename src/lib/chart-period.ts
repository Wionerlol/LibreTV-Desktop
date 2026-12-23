// Only calendar dates carry a known chronological order. Other explicit
// edition IDs can identify a change, but cannot be sorted lexicographically.
export function olderEdition(period?: string, reference?: string): boolean {
  function isDate(value?: string): value is string {
    if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const date = new Date(value);
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
  }
  return isDate(period) && isDate(reference) && period < reference;
}
