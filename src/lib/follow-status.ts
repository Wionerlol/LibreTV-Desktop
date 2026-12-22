// Transient check results must survive route changes but stay out of backups.
type Report = { failed: string[]; checking: boolean };
const initial: Report = { failed: [], checking: false };
let report = initial;
const listeners = new Set<() => void>();

export const followStatus = {
  get: () => report,
  initial: () => initial,
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  publish(next: Report = initial) {
    report = next;
    listeners.forEach(listener => listener());
  },
};
export const retryFollow = 'libretv-retry-follow';
