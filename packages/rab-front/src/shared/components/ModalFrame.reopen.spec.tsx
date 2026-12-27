import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import ModalFrame from './ModalFrame';

/**
 * Regression: the modal's interactivity follows `open` at the moment React commits, never one animation frame later.
 *
 * - Closing: the leaving overlay ignores pointer events at once, so a confirm button can never be pressed twice mid-exit.
 * - Reopening while the 180 ms exit is still running: AnimatePresence brings the SAME overlay node back. It must take
 *   clicks at once. Before, the exit's `pointer-events: none` stayed until framer-motion's next frame, and a click in that
 *   frame was refused. That was the ci-front flake in Venues.archive.spec.tsx:64: Cancel, reopen at once, then "Archive"
 *   refused by user-event ("pointer-events: none").
 */
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const overlay = () => screen.getByTestId('overlay');

function Harness({ onPress }: { onPress: () => void }) {
  const [open, setOpen] = useState(true);
  return (
    <>
      <button type="button" onClick={() => setOpen(false)}>close</button>
      <button type="button" onClick={() => setOpen(true)}>reopen</button>
      <ModalFrame open={open} overlayProps={{ 'data-testid': 'overlay' }} dialogProps={{ role: 'alertdialog' }}>
        <button type="button" onClick={onPress}>Inside</button>
      </ModalFrame>
    </>
  );
}

async function mountSettled(onPress: () => void) {
  render(<Harness onPress={onPress} />);
  await act(async () => { await sleep(400); }); // the 260 ms enter animation has finished
  expect(overlay()).not.toHaveStyle({ pointerEvents: 'none' });
}

it('closing makes the leaving modal non-interactive at once (no double press mid-exit)', async () => {
  const onPress = jest.fn();
  await mountSettled(onPress);
  fireEvent.click(screen.getByRole('button', { name: 'close' }));
  expect(overlay()).toHaveStyle({ pointerEvents: 'none' });
  await expect(userEvent.click(screen.getByRole('button', { name: 'Inside' }))).rejects.toThrow(/pointer-events: none/);
  expect(onPress).not.toHaveBeenCalled();
});

it.each([0, 40, 120])('a modal reopened %i ms into its exit takes clicks at once', async (gap) => {
  const onPress = jest.fn();
  await mountSettled(onPress);
  fireEvent.click(screen.getByRole('button', { name: 'close' }));
  await act(async () => { await sleep(gap); });
  fireEvent.click(screen.getByRole('button', { name: 'reopen' }));
  // No wait: the same instant a test (or a user) sees the dialog again, it is interactive.
  expect(overlay()).not.toHaveStyle({ pointerEvents: 'none' });
  await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Inside' }));
  expect(onPress).toHaveBeenCalledTimes(1);
});

it('a modal that fully closed and opened again is interactive (the normal path is unchanged)', async () => {
  const onPress = jest.fn();
  await mountSettled(onPress);
  fireEvent.click(screen.getByRole('button', { name: 'close' }));
  await act(async () => { await sleep(400); });
  expect(screen.queryByTestId('overlay')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'reopen' }));
  await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Inside' }));
  expect(onPress).toHaveBeenCalledTimes(1);
});
