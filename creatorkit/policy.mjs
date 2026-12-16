// Reference only. Facts must be resolved by the server. RESERVE is never permission to call a model.
export function decide(f) {
  if (f.authorized !== true) return 'DENY'
  if (f.action === 'ordinary') return 'CHECK_PLAN_LIMITS'
  if (f.action !== 'ai') return 'DENY'
  if (!['STARTER','PRO','TEAM','AGENCY'].includes(f.tier) || f.paid !== true) return 'UPGRADE'
  if (f.feature !== true) return 'DENY'
  if (f.key === 'ready') return 'BYOK'
  if (f.key === 'uncertain') return 'RECONCILE'
  if (f.key === 'failed-unbilled' && f.consent !== true) return 'ASK_OWNER'
  if (!['missing','failed-unbilled'].includes(f.key) || f.managed !== true) return 'DENY'
  if (!Number.isSafeInteger(f.quote) || f.quote <= 0 || !Number.isSafeInteger(f.balance)) return 'DENY'
  return f.balance >= f.quote ? 'RESERVE' : 'TOP_UP'
}
