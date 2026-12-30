import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AxiosError } from 'axios';
import { MemoryRouter } from 'react-router-dom';

import { api } from '../../../shared/api';
import FirstRun from './FirstRun';

jest.mock('../../../shared/api', () => ({ api: { get: jest.fn(), post: jest.fn() } }));
const get = api.get as jest.Mock;
const post = api.post as jest.Mock;
const STRONG = 'Correct-Horse-42-battery';

beforeEach(() => {
  get.mockReset();
  post.mockReset();
});

const renderPage = () => render(<MemoryRouter initialEntries={['/first-run']}><FirstRun /></MemoryRouter>);

function fill() {
  fireEvent.change(screen.getByLabelText('First name'), { target: { value: 'Ada' } });
  fireEvent.change(screen.getByLabelText('Last name'), { target: { value: 'Lovelace' } });
  fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'ada@example.test' } });
  fireEvent.change(screen.getByLabelText('Organisation name'), { target: { value: 'Analytical Engines' } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: STRONG } });
  fireEvent.change(screen.getByLabelText('Confirm password'), { target: { value: STRONG } });
}

it('an empty install shows the form; submitting sends exactly the five fields and then points to sign-in', async () => {
  get.mockResolvedValue({ data: { open: true } });
  post.mockResolvedValue({ data: { managerLoginUrl: 'https://crew.example.test/login' } });
  renderPage();
  expect(await screen.findByRole('heading', { name: 'Create the first account' })).toBeInTheDocument();
  expect(get).toHaveBeenCalledWith('/auth/first-run');
  fill();
  fireEvent.click(screen.getByRole('button', { name: 'Create account' }));
  expect(await screen.findByRole('heading', { name: 'Your account is ready' })).toBeInTheDocument();
  expect(post).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledWith('/auth/first-run', { email: 'ada@example.test', firstName: 'Ada', lastName: 'Lovelace', organisationName: 'Analytical Engines', password: STRONG });
  expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', 'https://crew.example.test/login');
});

it('DENIAL: an install that already has its admin shows "closed" and no form', async () => {
  get.mockResolvedValue({ data: { open: false } });
  renderPage();
  expect(await screen.findByRole('heading', { name: 'Sign-up is closed' })).toBeInTheDocument();
  expect(screen.queryByLabelText('Password')).toBeNull();
  expect(post).not.toHaveBeenCalled();
});

it('fail closed: a status error or a malformed answer shows "closed", never the form', async () => {
  get.mockRejectedValueOnce(new Error('network'));
  const first = renderPage();
  expect(await screen.findByRole('heading', { name: 'Sign-up is closed' })).toBeInTheDocument();
  first.unmount();
  get.mockResolvedValueOnce({ data: { open: 'yes' } });
  renderPage();
  expect(await screen.findByRole('heading', { name: 'Sign-up is closed' })).toBeInTheDocument();
});

it('someone else signed up first (404): the page switches to "closed"', async () => {
  get.mockResolvedValue({ data: { open: true } });
  post.mockRejectedValue(Object.assign(new AxiosError('Not Found'), { response: { status: 404, data: { message: 'Cannot POST /rest/v1/auth/first-run' } } }));
  renderPage();
  await screen.findByRole('heading', { name: 'Create the first account' });
  fill();
  fireEvent.click(screen.getByRole('button', { name: 'Create account' }));
  expect(await screen.findByRole('heading', { name: 'Sign-up is closed' })).toBeInTheDocument();
});

it('a weak or mismatched password keeps the button disabled and sends nothing', async () => {
  get.mockResolvedValue({ data: { open: true } });
  renderPage();
  await screen.findByRole('heading', { name: 'Create the first account' });
  fill();
  fireEvent.change(screen.getByLabelText('Confirm password'), { target: { value: `${STRONG}x` } });
  expect(screen.getByRole('button', { name: 'Create account' })).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'short' } });
  fireEvent.change(screen.getByLabelText('Confirm password'), { target: { value: 'short' } });
  expect(screen.getByRole('button', { name: 'Create account' })).toBeDisabled();
  fireEvent.submit(screen.getByRole('button', { name: 'Create account' }).closest('form')!);
  await waitFor(() => expect(post).not.toHaveBeenCalled());
});
