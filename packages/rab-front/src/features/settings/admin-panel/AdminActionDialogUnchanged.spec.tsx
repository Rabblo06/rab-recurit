import { fireEvent, render, screen } from '@testing-library/react';
import { readFileSync, writeFileSync } from 'fs';
import { join } from 'path';

import AdminActionDialog, { type AdminActionDialogProps } from './AdminActionDialog';

/**
 * The opt-in `ownCode` mode (R.4) must leave every other caller of the shared admin dialog exactly as it was. The
 * fixture is the HTML of origin/main's AdminActionDialog (0c3f9a9c9, before `ownCode` existed) for every prop shape the
 * existing callers use: on open, after an empty submit, and after a server refusal (403 STEP_UP_MFA_REQUIRED, which
 * these callers show as the dialog's one alert), and what each submit sent. Regenerate only from main's component:
 * `ADMIN_DIALOG_FIXTURE_OUT=<path> jest AdminActionDialogUnchanged`.
 */
type Case = [string, Omit<AdminActionDialogProps, 'onConfirm' | 'onClose'>];
const CASES: Case[] = [
  ['defaults (reason + password + optional code)', { title: 'Sign Sam out everywhere', body: 'Ends every session.', confirmLabel: 'Sign out everywhere' }],
  ['danger, outline, stacked, labels, hint, notice', { title: 'Reset 2FA', body: 'b', notice: 'n', confirmLabel: 'Reset', tone: 'danger', dangerOutline: true, stacked: true, labels: { password: 'P', code: 'C', codeHint: 'H', reason: 'R', reasonPlaceholder: 'RP' } }],
  ['no step-up, extra field', { title: 'Suspend', confirmLabel: 'Suspend', tone: 'danger', stepUp: false, extraField: { label: 'Type the slug', placeholder: 'slug', mustEqual: 'acme' } }],
  ['password required, no reason', { title: 'Legacy', confirmLabel: 'Go', passwordRequired: true, reason: false }],
];

// useId values and the open animation's frame-dependent inline opacity/transform are not part of what a caller renders.
// Neither is attribute order: React 19 (#570) writes some attributes in another order than React 18, the fixture's.
// useId is `:r0:` in React 18, `«r0»` in 19.0-19.1 and `_r_0_` in 19.2. Both sides are normalised the same way.
const USE_ID = /:r[0-9a-z]+:|«r[0-9a-z]+»|_r_[0-9a-z]+_/g;
function norm(html: string) {
  const t = document.createElement('template');
  t.innerHTML = html.replace(USE_ID, ':id:').replace(/ style="opacity:[^"]*"/g, '');
  for (const el of Array.from(t.content.querySelectorAll('*'))) {
    const attrs = Array.from(el.attributes, (a) => [a.name, a.value] as const).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    for (const [name] of attrs) el.removeAttribute(name);
    for (const [name, value] of attrs) el.setAttribute(name, value);
  }
  return t.innerHTML;
}
type Captured = { open: string; afterEmptySubmit: string; afterRejection: string; sent: unknown };
const normFixture = (fixture: Record<string, Captured>) =>
  Object.fromEntries(Object.entries(fixture).map(([name, c]) => [name, { ...c, open: norm(c.open), afterEmptySubmit: norm(c.afterEmptySubmit), afterRejection: norm(c.afterRejection) }]));

async function capture(props: Case[1]) {
  const onConfirm = jest.fn().mockRejectedValue({ isAxiosError: true, response: { status: 403, data: { code: 'STEP_UP_MFA_REQUIRED', message: 'x' } } });
  const { container, unmount } = render(<AdminActionDialog {...props} onConfirm={onConfirm} onClose={jest.fn()} />);
  const open = norm(container.innerHTML);
  fireEvent.submit(container.querySelector('form')!);
  const afterEmptySubmit = norm(container.innerHTML);
  for (const el of Array.from(container.querySelectorAll('textarea, input'))) {
    const value = (el as HTMLInputElement).inputMode === 'numeric' ? '123456' : el.tagName === 'TEXTAREA' ? 'A good reason' : (props.extraField?.mustEqual ?? 'pw');
    fireEvent.change(el, { target: { value } });
  }
  fireEvent.submit(container.querySelector('form')!);
  await screen.findByRole('alert');
  const afterRejection = norm(container.innerHTML);
  unmount();
  return { open, afterEmptySubmit, afterRejection, sent: onConfirm.mock.calls };
}

it('every existing prop shape renders and behaves exactly as on main', async () => {
  const out: Record<string, unknown> = {};
  for (const [name, props] of CASES) out[name] = await capture(props);
  if (process.env.ADMIN_DIALOG_FIXTURE_OUT) writeFileSync(process.env.ADMIN_DIALOG_FIXTURE_OUT, JSON.stringify(out, null, 2) + '\n');
  else expect(out).toEqual(normFixture(JSON.parse(readFileSync(join(__dirname, 'AdminActionDialogUnchanged.fixture.json'), 'utf8'))));
});
