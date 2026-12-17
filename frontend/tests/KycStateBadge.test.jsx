import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';
import { I18nextProvider } from 'react-i18next';
import i18n from '../src/i18n';
import { KycStateBadge } from '../src/components/KycStateBadge';

const ui = (status) => (
  <I18nextProvider i18n={i18n}>
    <KycStateBadge status={status} />
  </I18nextProvider>
);

describe('KycStateBadge (#1707)', () => {
  it('exposes a single polite, atomic live region', () => {
    const { container } = render(ui('PENDING'));
    const region = screen.getByRole('status');
    expect(region).toHaveAttribute('aria-live', 'polite');
    expect(region).toHaveAttribute('aria-atomic', 'true');
    expect(container.querySelectorAll('[aria-live]')).toHaveLength(1);
  });

  it('updates the text inside the same region as the status changes', () => {
    const { rerender } = render(ui(null));
    const region = screen.getByRole('status');
    expect(region).toHaveTextContent('Not submitted');

    for (const [status, label] of [
      ['PENDING', 'Pending'],
      ['UNDER_REVIEW', 'Under review'],
      ['APPROVED', 'Approved'],
      ['rejected', 'Rejected'],
    ]) {
      rerender(ui(status));
      // Same DOM node: a remounted region would not be announced
      expect(screen.getByRole('status')).toBe(region);
      expect(region.textContent).toBe(label);
    }
  });

  it('shows an unknown status as-is', () => {
    render(ui('EXPIRED'));
    expect(screen.getByRole('status')).toHaveTextContent('EXPIRED');
  });
});
