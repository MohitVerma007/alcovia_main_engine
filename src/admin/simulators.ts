export function simulatorsEnabled(): boolean {
  return process.env.NODE_ENV !== 'production' || process.env.ENABLE_ADMIN_SIMULATORS === 'true';
}
