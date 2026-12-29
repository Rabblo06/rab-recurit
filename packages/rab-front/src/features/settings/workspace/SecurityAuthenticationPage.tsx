import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api } from '../../../shared/api';
import ConfirmDialog from '../../../shared/components/ConfirmDialog';
import { FormSkeleton } from '../../../shared/components/LoadingState';
import { useFeedbackMutation } from '../../../shared/hooks/useFeedbackMutation';
import { openOrganisationDetailDrawer } from '../admin-panel/OrganisationDetailHost';
import ManagedByPlatformAdminNotice from './ManagedByPlatformAdminNotice';

interface ProviderState {
  organisationEnabled: boolean;
  systemEnabled: boolean;
}

interface AuthProvidersResponse {
  password: ProviderState;
  google: ProviderState;
  microsoft: ProviderState;
  /** The organisation's "Require two-factor" switch. Absent on a server without it: the row is not shown. */
  twoFactorRequired?: boolean;
  /**
   * Presentation only: true for this organisation's CEO alone, false for everyone else, a platform admin included (who
   * changes it in Admin Panel → Organisations). The server re-checks every write.
   */
  canChangeTwoFactorRequirement?: boolean;
}

const QUERY_KEY = ['workspace-security'] as const;

/**
 * The account-security status query (`GET /auth/mfa`, auth's `MFA_STATUS_KEY` in features/auth/mfa/mfaApi.ts), spelled
 * here rather than imported so settings/workspace does not reach into the auth feature (tools/check-import-boundaries).
 * SecurityAuthenticationPage.spec.tsx asserts the two stay equal.
 */
export const MFA_STATUS_QUERY_KEY = ['auth', 'mfa'] as const;

const PROVIDERS: Array<{
  key: 'password' | 'google' | 'microsoft';
  label: string;
  description: string;
}> = [
  {
    key: 'password',
    label: 'Password',
    description: 'Sign in with email and password.',
  },
  { key: 'google', label: 'Google', description: 'Sign in with Google.' },
  {
    key: 'microsoft',
    label: 'Microsoft',
    description: 'Sign in with Microsoft.',
  },
];

const REQUIRE_DESCRIPTION =
  'Everyone in this organisation must set up two-factor authentication at their next sign-in. No one is signed out now.';
/** One answer for 403 and 404: a refusal never says whether anything else exists. */
const NOT_ALLOWED = 'You can’t change this setting.';

/** A save answer that does not carry the switch as a boolean is not a confirmation. */
class UnconfirmedSaveError extends Error {}

/**
 * P1C.1B — Settings -> Security -> Authentication. The sign-in methods are READ-ONLY here (W6-E2E-04, owner decision
 * 2026-10-23): a platform administrator changes them in Admin Panel → Organisations.
 *
 * "Require two-factor authentication" (owner decision 2026-12-26, the same as Twenty's workspace switch,
 * twenty-front `modules/settings/security/components/TwoFactorAuthenticationSwitch.tsx`) is the one exception: the
 * organisation's CEO may change it here; a platform admin sees it read-only, with a link to Admin Panel → Organisations,
 * where they change it. Whether the control is offered comes from the server (`canChangeTwoFactorRequirement`). The
 * server re-checks the role, takes the organisation from the session and audits every change. Unlike Twenty, the switch never flips before the server answers, so it never shows a value the server
 * did not save.
 */
export default function SecurityAuthenticationPage() {
  const qc = useQueryClient();
  const [confirmOn, setConfirmOn] = useState(false);
  const { data, isLoading } = useQuery({
    queryKey: QUERY_KEY,
    queryFn: async () =>
      (await api.get<AuthProvidersResponse>('/workspace/security')).data,
  });

  const canChange = data?.canChangeTwoFactorRequirement === true;
  // Only for the read-only row: a platform admin is pointed to the admin panel, where they change it.
  const { data: me } = useQuery({
    queryKey: ['me'],
    queryFn: async () =>
      (
        await api.get<{ isPlatformAdmin?: boolean; organisationId?: string }>(
          '/auth/me',
        )
      ).data,
    staleTime: 5 * 60 * 1000,
    enabled: typeof data?.twoFactorRequired === 'boolean' && !canChange,
  });

  const saveRequirement = useFeedbackMutation<
    { twoFactorRequired: boolean },
    boolean
  >({
    mutationFn: async (next) => {
      const saved = (
        await api.patch<{ twoFactorRequired: boolean }>(
          '/workspace/security/two-factor',
          { twoFactorRequired: next },
        )
      ).data;
      // Only a boolean in the answer confirms the save; anything else is shown as a failure (and re-read below).
      if (typeof saved?.twoFactorRequired !== 'boolean') {
        throw new UnconfirmedSaveError('unconfirmed');
      }
      return saved;
    },
    successMessage: (saved) =>
      saved.twoFactorRequired
        ? 'Two-factor authentication is now required.'
        : 'Two-factor authentication is no longer required.',
    errorFeedback: {
      fallback:
        'Could not change the two-factor requirement. Please try again.',
      messages: { forbidden: NOT_ALLOWED, not_found: NOT_ALLOWED },
    },
    onSuccess: (saved) => {
      qc.setQueryData<AuthProvidersResponse>(QUERY_KEY, (cur) =>
        cur ? { ...cur, twoFactorRequired: saved.twoFactorRequired } : cur,
      );
      // The caller's own Security card reads "Your organisation requires it" from `GET /auth/mfa`.
      void qc.invalidateQueries({ queryKey: MFA_STATUS_QUERY_KEY });
    },
    // Success or not, show what the server holds now (someone else may have changed it meanwhile).
    onSettled: () => {
      setConfirmOn(false);
      void qc.invalidateQueries({ queryKey: QUERY_KEY });
    },
  });

  if (isLoading || !data) {
    return <FormSkeleton />;
  }

  const hasRequirement = typeof data.twoFactorRequired === 'boolean';
  const required = data.twoFactorRequired === true;
  const isPlatformAdmin = me?.isPlatformAdmin === true;
  // The organisation this session is signed in to (from the server); used only to open its admin page.
  const adminOrganisationId =
    typeof me?.organisationId === 'string' && me.organisationId
      ? me.organisationId
      : null;
  const busy = saveRequirement.busy;

  return (
    <div className="settings-page">
      <div className="settings-section">
        <h3>Authentication</h3>
        <p>Sign-in methods available to people in this organisation.</p>
        <ManagedByPlatformAdminNotice />

        {PROVIDERS.map(({ key, label, description }) => {
          const state = data[key];
          const on = state.systemEnabled && state.organisationEnabled;
          return (
            <div
              key={key}
              className="settings-row"
              style={{ alignItems: 'flex-start', padding: '12px 0' }}
            >
              <div>
                <div style={{ fontWeight: 500 }}>{label}</div>
                <p
                  style={{
                    fontSize: 12,
                    color: 'var(--font-tertiary, #888)',
                    margin: '2px 0 0',
                  }}
                >
                  {state.systemEnabled
                    ? description
                    : 'Unavailable on this deployment.'}
                </p>
              </div>
              <span
                className={`badge badge-${on ? 'active' : 'inactive'}`}
                aria-label={`${label} sign-in ${on ? 'on' : 'off'}`}
              >
                {on ? 'On' : 'Off'}
              </span>
            </div>
          );
        })}
      </div>

      {hasRequirement && (
        <div className="settings-section">
          <h3>Two-factor authentication</h3>
          <div
            className="settings-row"
            style={{ alignItems: 'flex-start', padding: '12px 0' }}
          >
            <div>
              <div id="require-two-factor-label" style={{ fontWeight: 500 }}>
                Require two-factor authentication
              </div>
              <p
                id="require-two-factor-description"
                style={{
                  fontSize: 12,
                  color: 'var(--font-tertiary, #888)',
                  margin: '2px 0 0',
                }}
              >
                {REQUIRE_DESCRIPTION}
              </p>
              {!canChange && (
                <p
                  style={{
                    fontSize: 12,
                    color: 'var(--font-tertiary, #888)',
                    margin: '2px 0 0',
                  }}
                >
                  Only your organisation’s CEO can change this here.
                  {isPlatformAdmin && (
                    <>
                      {' '}
                      {/* Admin Panel, then this organisation's page (the drawer the shell hosts). The admin panel's own
                          guard and the server still decide; this only saves the search. */}
                      <Link
                        to="/settings/admin"
                        onClick={() => {
                          if (adminOrganisationId)
                            openOrganisationDetailDrawer(adminOrganisationId);
                        }}
                      >
                        Change this in the admin panel
                      </Link>
                    </>
                  )}
                </p>
              )}
            </div>
            {canChange ? (
              <input
                type="checkbox"
                role="switch"
                aria-labelledby="require-two-factor-label"
                aria-describedby="require-two-factor-description"
                checked={required}
                disabled={busy}
                aria-busy={busy || undefined}
                onChange={(e) => {
                  // Turning it on is confirmed first. Turning it off is not: it only relaxes the next sign-in.
                  if (e.target.checked) setConfirmOn(true);
                  else saveRequirement.submit(false);
                }}
              />
            ) : (
              <span
                className={`badge badge-${required ? 'active' : 'inactive'}`}
                aria-label={`Require two-factor authentication ${required ? 'on' : 'off'}`}
              >
                {required ? 'On' : 'Off'}
              </span>
            )}
          </div>
        </div>
      )}

      <ConfirmDialog
        open={confirmOn}
        title="Require two-factor authentication?"
        description="Everyone in this organisation who hasn’t set up two-factor authentication must do it at their next sign-in. No one is signed out now."
        confirmLabel="Require two-factor"
        loading={busy}
        onConfirm={() => saveRequirement.submit(true)}
        onCancel={() => setConfirmOn(false)}
      />
    </div>
  );
}
