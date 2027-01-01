import { AnimatePresence, motion } from 'framer-motion';
import { createContext, useContext } from 'react';
import type { HTMLAttributes, MouseEvent, ReactNode } from 'react';
import { backdrop, modal } from '../motion';

/** The frame's live `open`: the leaving overlay is a stale element, so its own props still say open. */
const OpenContext = createContext(true);

/**
 * The shared `.modal-overlay` / `.modal` pair with Crewflow's modal motion (`shared/motion.ts`): backdrop fades; the
 * dialog fades in with scale 0.97→1 and an 8px rise (260ms), and leaves faster (180ms). While it is leaving it stops
 * receiving pointer events, so a confirm button can never be pressed a second time mid-exit; reopened during that exit
 * (AnimatePresence brings the same node back), it takes clicks again at once. Both follow the CURRENT `open` (read through
 * OpenContext by the overlay AnimatePresence keeps rendering while it leaves) in the same React commit, never an animation
 * frame later (ModalFrame.reopen.spec.tsx). The look is unchanged
 * (same classes); with reduced motion the app-wide MotionConfig drops the scale/rise and keeps the fade.
 */
export default function ModalFrame({
  open,
  onBackdropMouseDown,
  overlayClassName = '',
  dialogClassName = '',
  dialogProps,
  overlayProps,
  children,
}: {
  open: boolean;
  onBackdropMouseDown?: (e: MouseEvent<HTMLDivElement>) => void;
  overlayClassName?: string;
  dialogClassName?: string;
  dialogProps?: HTMLAttributes<HTMLDivElement> & Record<`aria-${string}` | `data-${string}`, string | boolean | undefined>;
  overlayProps?: Record<`data-${string}`, string>;
  children: ReactNode;
}) {
  return (
    <OpenContext.Provider value={open}>
      <AnimatePresence>
        {open && (
          <Overlay
            overlayClassName={overlayClassName}
            overlayProps={overlayProps}
            onBackdropMouseDown={onBackdropMouseDown}
            dialogClassName={dialogClassName}
            dialogProps={dialogProps}
          >
            {children}
          </Overlay>
        )}
      </AnimatePresence>
    </OpenContext.Provider>
  );
}

function Overlay({ overlayClassName, overlayProps, onBackdropMouseDown, dialogClassName, dialogProps, children }: {
  overlayClassName: string;
  overlayProps?: Record<`data-${string}`, string>;
  onBackdropMouseDown?: (e: MouseEvent<HTMLDivElement>) => void;
  dialogClassName: string;
  dialogProps?: HTMLAttributes<HTMLDivElement> & Record<`aria-${string}` | `data-${string}`, string | boolean | undefined>;
  children: ReactNode;
}) {
  const open = useContext(OpenContext);
  return (
    <motion.div
      className={`modal-overlay ${overlayClassName}`.trim()}
      {...overlayProps}
      style={{ pointerEvents: open ? 'auto' : 'none' }}
      variants={backdrop}
      initial="hidden"
      animate="visible"
      exit="exit"
      onMouseDown={onBackdropMouseDown}
    >
      <motion.div className={`modal ${dialogClassName}`.trim()} {...(dialogProps as object)} variants={modal}>
        {children}
      </motion.div>
    </motion.div>
  );
}
