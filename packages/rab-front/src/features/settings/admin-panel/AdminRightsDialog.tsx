import { useQuery } from '@tanstack/react-query';

import { api } from '../../../shared/api';
import AdminActionDialog, { type AdminActionDialogProps } from './AdminActionDialog';

/**
 * The acting admin's own `GET /auth/mfa`. The key equals `features/auth/mfa` `MFA_STATUS_KEY` (the spec asserts it), so
 * this is the existing status query and cache entry, with no import from the auth feature.
 */
export const OWN_MFA_STATUS_QUERY_KEY = ['auth', 'mfa'] as const;

/**
 * Granting or removing platform admin (owner rule R.4, tw-be #529, H100 (a)): the shared admin dialog in its `ownCode`
 * mode. The acting admin's own two-factor status decides what it shows up front: while it loads nothing can be sent;
 * off shows "Set up two-factor on your own account first."; on, or unreadable, shows the code field and the server
 * decides. Presentation only: the server refuses an admin without two-factor (403 STEP_UP_MFA_ENROLMENT_REQUIRED).
 */
export default function AdminRightsDialog(props: Omit<AdminActionDialogProps, 'ownCode' | 'stepUp' | 'passwordRequired'>) {
  const ownMfa = useQuery({
    queryKey: OWN_MFA_STATUS_QUERY_KEY,
    queryFn: async () => (await api.get<{ enabled?: boolean }>('/auth/mfa')).data,
    retry: false,
  });
  const ownCode = ownMfa.isPending ? 'loading' : ownMfa.data?.enabled === false ? 'not-enrolled' : 'enrolled';
  return <AdminActionDialog {...props} ownCode={ownCode} />;
}
