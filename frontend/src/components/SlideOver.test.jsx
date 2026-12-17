/**
 * #1709 — SlideOver keeps keyboard focus inside the open drawer.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { SlideOver } from './SlideOver.jsx';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key) => key }),
}));

const noop = () => {};

function drawer(children) {
  return (
    <>
      <button type="button">Behind overlay</button>
      <SlideOver open onClose={noop} title="Details">
        {children}
      </SlideOver>
    </>
  );
}

const closeButton = () => screen.getByRole('button', { name: 'common.close' });

// fireEvent returns false when the handler called preventDefault.
const pressTab = (shiftKey = false) =>
  fireEvent.keyDown(document.activeElement, { key: 'Tab', shiftKey });

describe('SlideOver focus trap', () => {
  it('wraps Shift+Tab from the first element to the last', () => {
    render(drawer(<button type="button">Last</button>));
    closeButton().focus();

    expect(pressTab(true)).toBe(false);
    expect(screen.getByText('Last')).toHaveFocus();
  });

  it('wraps Tab from the last element to the first', () => {
    render(drawer(<button type="button">Last</button>));
    screen.getByText('Last').focus();

    expect(pressTab()).toBe(false);
    expect(closeButton()).toHaveFocus();
  });

  it('wraps Shift+Tab from the panel, which holds focus right after opening', () => {
    render(drawer(<button type="button">Last</button>));
    expect(screen.getByRole('dialog')).toHaveFocus();

    expect(pressTab(true)).toBe(false);
    expect(screen.getByText('Last')).toHaveFocus();
  });

  it('pulls focus back when it is behind the overlay', () => {
    render(drawer(<button type="button">Last</button>));
    screen.getByText('Behind overlay').focus();

    pressTab();
    expect(closeButton()).toHaveFocus();
  });

  it('leaves Tab alone between elements in the middle', () => {
    render(
      drawer(
        <>
          <button type="button">Middle</button>
          <button type="button">Last</button>
        </>,
      ),
    );
    screen.getByText('Middle').focus();

    expect(pressTab(true)).toBe(true);
    expect(pressTab()).toBe(true);
    expect(screen.getByText('Middle')).toHaveFocus();
  });

  it('skips disabled controls and picks them up once enabled', () => {
    const content = (disabled) => (
      <>
        <button type="button">Middle</button>
        <input aria-label="Note" disabled={disabled} />
      </>
    );
    const { rerender } = render(drawer(content(true)));
    closeButton().focus();
    pressTab(true);
    expect(screen.getByText('Middle')).toHaveFocus();

    rerender(drawer(content(false)));
    closeButton().focus();
    pressTab(true);
    expect(screen.getByLabelText('Note')).toHaveFocus();
  });
});
