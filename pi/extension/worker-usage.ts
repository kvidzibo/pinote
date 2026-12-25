// Only aggregates cross from the worker's local inbox to the desktop.
const reviews = ['none', 'running', 'clean', 'changes_required', 'incomplete', 'failed', 'cancelled'] as const;
export type WorkerUsage = {
  light: number; standard: number; cost: number | null; partial: boolean;
  review: typeof reviews[number]; rounds: number;
};

export function validWorkerUsage(value: unknown): value is WorkerUsage {
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 6) return false;
  const { light, standard, cost, partial, review, rounds } = value as WorkerUsage;
  return [light, standard, rounds].every(n => Number.isSafeInteger(n) && n >= 0) &&
    (cost === null || Number.isFinite(cost) && cost >= 0) && typeof partial === 'boolean' &&
    reviews.includes(review) && (review === 'none' ? rounds === 0 : rounds > 0);
}
