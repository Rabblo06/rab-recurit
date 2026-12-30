import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';

import { toast } from '../../../shared/lib/toast';
import AdminRightsDialog from './AdminRightsDialog';
import { ADMIN_ERROR_TEXT, adminApi, formatDate, type AdminPlatformAdmin } from './adminPanelApi';

/**
 * Platform admins (mockup v2). Rows from `GET /admin/platform-admins` (admin_list_platform_admins). "Remove" is hidden for
 * yourself and disabled for the last admin — UX only: the server refuses both (409 PLATFORM_ADMIN_SELF_REMOVAL /
 * LAST_PLATFORM_ADMIN, race-safe), and requires a reason and the acting admin's own current authenticator code (R.4).
 */
export default function PlatformAdminsTable({ admins, total, loading, error, onAdd }: { admins: AdminPlatformAdmin[] | undefined; total?: number; loading: boolean; error: boolean; onAdd: () => void }) {
  const qc = useQueryClient();
  const [removing, setRemoving] = useState<AdminPlatformAdmin | null>(null);
  const [changingAccess, setChangingAccess] = useState<AdminPlatformAdmin | null>(null);
  const activeCount = Array.isArray(admins) ? admins.length : 0;
  // AS-12: the Admin Inspect column exists only once the list says, per row, whether the right is on (a boolean). Until
  // the server returns it there is no column and no switch: the state is never guessed.
  const showAccess = Array.isArray(admins) && admins.some((a) => typeof a.canImpersonate === 'boolean');
  const columns = showAccess ? 7 : 6;
  return (
    <section className="ap-block" aria-label="Platform admins">
      <div className="ap-block-head">
        <h2 className="ap-h2">Platform admins</h2>
        <button type="button" className="ap-btn" onClick={onAdd}>Add platform admin</button>
      </div>
      <div className="ap-tablewrap">
        <table className="ap-table">
          <thead>
            <tr><th>Name</th><th>Email</th><th>Two-factor</th>{showAccess && <th>Admin Inspect</th>}<th>Added</th><th>Added by</th><th aria-label="Actions" /></tr>
          </thead>
          <tbody>
            {loading ? (
              <tr><td colSpan={columns} className="ap-empty">Loading…</td></tr>
            ) : error ? (
              <tr><td colSpan={columns} className="ap-empty">Platform admins could not be loaded.</td></tr>
            ) : activeCount === 0 ? (
              <tr><td colSpan={columns} className="ap-empty">No active platform admins.</td></tr>
            ) : (
              admins!.map((a) => (
                <tr key={a.userId}>
                  <td>{`${a.firstName} ${a.lastName}`.trim() || a.email}{a.isYou ? ' (you)' : ''}</td>
                  <td>{a.email}</td>
                  <td>{a.twoFactorEnabled ? <span className="ap-pill ap-ok">On</span> : <span className="ap-pill">Off</span>}</td>
                  {showAccess && (
                    <td>
                      {typeof a.canImpersonate === 'boolean' && (
                        <>
                          {a.canImpersonate ? <span className="ap-pill ap-ok">On</span> : <span className="ap-pill">Off</span>}
                          {/* Never for yourself: the server refuses it (409 PLATFORM_ADMIN_SELF_ACCESS_CHANGE). */}
                          {!a.isYou && (
                            <>
                              {' '}
                              <button type="button" className="ap-btn ap-sm" onClick={() => setChangingAccess(a)}>
                                {a.canImpersonate ? 'Turn off' : 'Turn on'}
                              </button>
                            </>
                          )}
                        </>
                      )}
                    </td>
                  )}
                  <td>{formatDate(a.grantedAt)}</td>
                  <td className={a.grantedBy ? undefined : 'ap-muted'}>{a.grantedBy ? a.grantedBy.name || 'Unknown' : 'bootstrap-admin'}</td>
                  <td>
                    {!a.isYou && (
                      <button
                        type="button"
                        className="ap-btn ap-sm ap-danger"
                        disabled={activeCount <= 1}
                        title={activeCount <= 1 ? 'The last platform admin cannot be removed.' : undefined}
                        onClick={() => setRemoving(a)}
                      >
                        Remove
                      </button>
                    )}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
        {typeof total === 'number' && total > activeCount && (
          <div className="ap-table-foot"><span>Showing {activeCount} of {total} platform admins (you first, then the most recently added).</span></div>
        )}
      </div>
      {changingAccess && typeof changingAccess.canImpersonate === 'boolean' && (
        <AccessDialog admin={changingAccess} turnOn={!changingAccess.canImpersonate} onClose={() => setChangingAccess(null)} />
      )}
      {removing && (
        <AdminRightsDialog
          title={`Remove ${`${removing.firstName} ${removing.lastName}`.trim() || removing.email} as platform admin`}
          body="They lose platform-admin access on their next request. Their normal account is kept. Confirm with the current code from your authenticator app."
          confirmLabel="Remove"
          tone="danger"
          errorText={ADMIN_ERROR_TEXT}
          failureText="Could not remove this platform admin. Please try again."
          onConfirm={async ({ reason, code }) => {
            const result = await adminApi.revokePlatformAdmin(removing.userId, reason, code);
            if (result.revoked) toast.success('Platform admin removed');
            else toast.info('They were no longer a platform admin. The list is refreshed.');
            setRemoving(null);
            void qc.invalidateQueries({ queryKey: ['admin', 'platform-admins'] });
            void qc.invalidateQueries({ queryKey: ['admin', 'users'] });
            void qc.invalidateQueries({ queryKey: ['admin', 'overview'] });
          }}
          onClose={() => setRemoving(null)}
        />
      )}
    </section>
  );
}

/**
 * AS-12 (tw-be #573, owner H86 + H100, like Twenty's `canImpersonate` switch): turn another platform admin's Admin Inspect
 * right on or off with a reason and the acting admin's own current authenticator code (the R.4 dialog, as for adding or
 * removing an admin). The server decides everything: it refuses yourself, an admin without two-factor and a wrong code,
 * and turning it off ends that admin's open inspect sessions.
 */
function AccessDialog({ admin, turnOn, onClose }: { admin: AdminPlatformAdmin; turnOn: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const name = `${admin.firstName} ${admin.lastName}`.trim() || admin.email;
  return (
    <AdminRightsDialog
      title={turnOn ? `Turn on Admin Inspect for ${name}` : `Turn off Admin Inspect for ${name}`}
      body={
        turnOn
          ? `${name} will be able to start read-only Admin Inspect sessions. They also need two-factor on their own account to use it. Confirm with the current code from your authenticator app.`
          : `${name} won’t be able to start Admin Inspect, and any inspect session they have open ends now. Confirm with the current code from your authenticator app.`
      }
      confirmLabel={turnOn ? 'Turn on' : 'Turn off'}
      tone={turnOn ? 'primary' : 'danger'}
      errorText={ADMIN_ERROR_TEXT}
      failureText="Could not change Admin Inspect access. Please try again."
      onConfirm={async ({ reason, code }) => {
        const result = await adminApi.setPlatformAdminAccess(admin.userId, turnOn, reason, code);
        if (!result.changed) toast.info(`Admin Inspect was already ${result.canImpersonate ? 'on' : 'off'} for ${name}. The list is refreshed.`);
        else if (result.canImpersonate) toast.success(`Admin Inspect is on for ${name}.`);
        else {
          const ended = result.endedInspectSessions;
          toast.success(`Admin Inspect is off for ${name}.${ended > 0 ? ` ${ended} inspect session${ended === 1 ? ' was' : 's were'} ended.` : ''}`);
        }
        onClose();
        void qc.invalidateQueries({ queryKey: ['admin', 'platform-admins'] });
      }}
      onClose={onClose}
    />
  );
}
