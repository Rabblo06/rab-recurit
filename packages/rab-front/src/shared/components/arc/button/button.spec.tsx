import { fireEvent, render, screen } from '@testing-library/react';
import { Button } from './button';

describe('Button unavailable actions', () => {
  it.each([true, 'true'] as const)('blocks aria-disabled=%s without activating the surrounding action', (ariaDisabled) => {
    const action = jest.fn();
    const parent = jest.fn();
    render(<div onClick={parent}><Button aria-disabled={ariaDisabled} onClick={action}>Save</Button></div>);
    const button = screen.getByRole('button', { name: 'Save' });
    expect(button).not.toBeDisabled(); // Remains focusable for accessibility.
    fireEvent.click(button);
    expect(action).not.toHaveBeenCalled();
    expect(parent).not.toHaveBeenCalled();
  });

  it('blocks a loading action and still activates an available action', () => {
    const action = jest.fn();
    const { rerender } = render(<Button loading onClick={action}>Save</Button>);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(action).not.toHaveBeenCalled();
    rerender(<Button aria-disabled={false} onClick={action}>Save</Button>);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(action).toHaveBeenCalledTimes(1);
  });
});
