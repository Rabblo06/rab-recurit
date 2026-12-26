import { useState } from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import AddressInput, { loadAddressCountries } from './AddressInput';

type Address = { address: string; address2: string; city: string; state: string; postcode: string; country: string };

function Fixture({ country = '' }: { country?: string }) {
  const [value, setValue] = useState<Address>({ address: '', address2: '', city: '', state: '', postcode: '', country });
  return <AddressInput {...value} onChange={setValue} />;
}

describe('AddressInput country list (W2, web speed: loaded on demand, not in the first download)', () => {
  it('keeps the current country shown and selectable before the list arrives, then offers every country with its flag', async () => {
    render(<Fixture country="France" />);
    // The current value is on the trigger straight away.
    expect(screen.getByRole('button', { name: 'Country' })).toHaveTextContent('France');
    let list: Awaited<ReturnType<typeof loadAddressCountries>> = [];
    await act(async () => { list = await loadAddressCountries(); });
    expect(list.length).toBeGreaterThan(200);
    expect(list.find((c) => c.value === 'United Kingdom')?.icon).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Country' }));
    await userEvent.type(await screen.findByRole('combobox'), 'united king');
    await userEvent.click(await screen.findByRole('option', { name: 'United Kingdom' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Country' })).toHaveTextContent('United Kingdom'));
  });

  it('loads the list once and shares it between fields', async () => {
    const first = await loadAddressCountries();
    expect(await loadAddressCountries()).toBe(first);
  });
});
