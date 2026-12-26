import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import ConfirmDialog from '../../shared/components/ConfirmDialog';
import { signOut } from '../../shared/lib/sign-out';

export default function LogoutDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const [loading, setLoading] = useState(false);

  async function confirmLogout() {
    if (loading) return;
    setLoading(true);
    // WB2: revokes the session server-side (rab-workforce-architecture.md §8.1; the server reads the refresh token from
    // its cookie and clears both cookies), tells every other tab (§16B), then a FULL page load to /login with this tab's
    // sessionStorage cleared, so nothing of this account survives in the tab (shared/lib/sign-out.ts). A revoke the
    // server could not confirm is still a local sign-out, and the warning is shown on the next page.
    await signOut({ queryClient: qc, warnIfUnconfirmed: true });
  }

  return (
    <ConfirmDialog
      open={open}
      title="Log out?"
      description="Are you sure you want to log out of your account?"
      confirmLabel="Log out"
      destructive
      loading={loading}
      onConfirm={confirmLogout}
      onCancel={onClose}
    />
  );
}
