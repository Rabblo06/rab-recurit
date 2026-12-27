import { queryOptions } from '@tanstack/react-query';
import { api } from '../../shared/api';
import type { PayrollPeriod } from './payrollModel';

/**
 * The month's payroll period (`GET /payroll/period`): one definition, one cache key. Payroll is never cache-first
 * (shared/lib/query/cache-policy.ts): every screen that shows it asks the server, so the shell no longer prefetches it.
 */
export function payrollPeriodQuery(month: string) {
  return queryOptions({
    queryKey: ['payroll', 'period', month],
    queryFn: async () => (await api.get<PayrollPeriod>('/payroll/period', { params: { month } })).data,
  });
}
