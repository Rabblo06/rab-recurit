import axios from 'axios';

import { api } from '../../../shared/api';

/**
 * The first-run route (owner H66/H90 (a)): `GET /auth/first-run` → `{ open }`; `POST /auth/first-run` → 201
 * `{ managerLoginUrl }` on an empty install, otherwise 404 (closed for good). Neither call issues a session.
 */
export interface FirstRunSignUp {
  email: string;
  firstName: string;
  lastName: string;
  organisationName: string;
  password: string;
}

/** Only an explicit `open: true` opens the form (fail closed: an error or anything else shows the closed page). */
export async function fetchFirstRunOpen(): Promise<boolean> {
  try {
    const { data } = await api.get<{ open?: unknown }>('/auth/first-run');
    return data?.open === true;
  } catch {
    return false;
  }
}

export type FirstRunResult = { kind: 'created'; managerLoginUrl: string | null } | { kind: 'closed' };

/** 404 = the install already has its admin (someone else signed up first): never an error to retry. */
export async function submitFirstRun(body: FirstRunSignUp): Promise<FirstRunResult> {
  try {
    const { data } = await api.post<{ managerLoginUrl?: unknown }>('/auth/first-run', body);
    return { kind: 'created', managerLoginUrl: typeof data?.managerLoginUrl === 'string' ? data.managerLoginUrl : null };
  } catch (error) {
    if (axios.isAxiosError(error) && error.response?.status === 404) return { kind: 'closed' };
    throw error;
  }
}
