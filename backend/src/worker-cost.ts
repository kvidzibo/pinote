export function workerCostLabel(usd: number | null) {
  if (usd === null) return 'Estimated worker cost: usage unavailable.';
  const amount = usd > 0 && usd < 0.000001 ? '<$0.000001' : '$' + usd.toFixed(6).replace(/(\.\d{2,}?)0+$/, '$1');
  return `Estimated worker cost: ${amount} USD`;
}
