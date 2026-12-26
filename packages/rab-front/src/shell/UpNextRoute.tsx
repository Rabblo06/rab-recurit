import { useOutletContext } from 'react-router-dom';
import UpNext from '../features/up-next/UpNext';
import UpNextComposer from '../features/ai/UpNextComposer';
import { useAiChat } from '../features/ai/AiChatProvider';
import ShiftTimelinePanel from '../features/scheduling/ShiftTimelinePanel';
import { isApprovable } from '../features/payroll/payrollModel';

/**
 * The Up next page, composed from the features it borrows from. Features never import each other
 * (tools/check-import-boundaries.cjs); the shell may, so the AI composer, the scheduling timeline and the payroll rule
 * are wired in here.
 */
export default function UpNextRoute() {
  const { scope } = useAiChat();
  const shell = useOutletContext<{ openSearch?: () => void } | undefined>();
  return (
    <UpNext
      scope={scope}
      composer={<UpNextComposer onSearch={shell?.openSearch} />}
      ShiftTimeline={ShiftTimelinePanel}
      isPayrollApprovable={isApprovable}
    />
  );
}
