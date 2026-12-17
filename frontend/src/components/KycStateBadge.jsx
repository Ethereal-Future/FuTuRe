import { useTranslation } from 'react-i18next';

const STATES = {
  PENDING: { key: 'pending', background: '#b45309' },
  UNDER_REVIEW: { key: 'underReview', background: '#b45309' },
  APPROVED: { key: 'approved', background: '#15803d' },
  REJECTED: { key: 'rejected', background: '#b91c1c' },
};

/**
 * KycStateBadge — shows the current KYC verification state.
 *
 * The live region stays mounted for every state, including "not submitted",
 * because screen readers only announce changes inside an existing region.
 */
export function KycStateBadge({ status }) {
  const { t } = useTranslation();
  const state = STATES[status?.toUpperCase()];

  return (
    <span role="status" aria-live="polite" aria-atomic="true">
      {status ? (
        <span style={{ ...badgeStyle, background: state?.background ?? '#475569' }}>
          {state ? t(`kycBadge.${state.key}`) : status}
        </span>
      ) : (
        <span style={{ color: 'var(--text-muted, #64748b)', fontSize: '0.9rem' }}>
          {t('kycBadge.none')}
        </span>
      )}
    </span>
  );
}

const badgeStyle = {
  color: '#fff',
  borderRadius: 4,
  padding: '2px 8px',
  fontSize: '0.8rem',
  fontWeight: 600,
};
