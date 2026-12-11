import type { ReactNode } from 'react';
import { PageSlot, usePageSlots } from '../../../shared/page-slots';

/** Keep page-owned callbacks and draft state; render once in the live shell action slot. */
export default function SettingsHeaderActions({ children }: { children: ReactNode }) {
  const slots = usePageSlots();
  const actions = <div className="settings-header-actions">{children}</div>;
  return slots ? <PageSlot name="actions">{actions}</PageSlot> : actions;
}
