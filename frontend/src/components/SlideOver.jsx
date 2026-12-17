import { useEffect, useRef } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { useTranslation } from 'react-i18next';

const FOCUSABLE_SELECTOR =
  'a[href], button, textarea, input:not([type="hidden"]), select, [tabindex]';

/** Tabbable elements inside `panel`, queried fresh so dynamic content is included. */
function getFocusableElements(panel) {
  return [...panel.querySelectorAll(FOCUSABLE_SELECTOR)].filter(
    (el) => el.tabIndex >= 0 && !el.matches(':disabled') && !el.closest('[hidden], [inert]'),
  );
}

/**
 * SlideOver — panel that slides in from the right for master-detail views,
 * without navigating away from (and losing scroll position in) the list
 * behind it.
 */
export function SlideOver({ open, onClose, title, children }) {
  const { t } = useTranslation();
  const panelRef = useRef(null);
  const triggerRef = useRef(null);

  // Remember what had focus before opening so we can restore it on close.
  useEffect(() => {
    if (open) {
      triggerRef.current = document.activeElement;
    } else {
      triggerRef.current?.focus?.();
    }
  }, [open]);

  // Lock body scroll when slide-over is open
  useEffect(() => {
    if (open) {
      const originalOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
      return () => {
        document.body.style.overflow = originalOverflow;
      };
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;

    panelRef.current?.focus();

    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose?.();
        return;
      }
      if (e.key !== 'Tab') return;

      const panel = panelRef.current;
      if (!panel) return;

      const focusable = getFocusableElements(panel);
      if (!focusable.length) {
        e.preventDefault();
        panel.focus();
        return;
      }

      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      const isOutside = !panel.contains(active);

      // The panel itself holds focus right after opening, so Shift+Tab from it
      // has to wrap too or focus lands on the page behind the overlay.
      if (e.shiftKey && (active === first || active === panel || isOutside)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (active === last || isOutside)) {
        e.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  return (
    <AnimatePresence>
      {open && (
        <>
          <motion.div
            className="slideover-backdrop"
            onClick={onClose}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
          />
          <motion.div
            className="slideover-panel"
            ref={panelRef}
            role="dialog"
            aria-modal="true"
            aria-label={title}
            tabIndex={-1}
            initial={{ insetInlineEnd: '-100%' }}
            animate={{ insetInlineEnd: '0%' }}
            exit={{ insetInlineEnd: '-100%' }}
            transition={{ type: 'tween', duration: 0.25 }}
            style={{ position: 'fixed' }}
          >
            <div className="slideover-header">
              {title && <h3>{title}</h3>}
              <button type="button" className="qr-close" onClick={onClose} aria-label={t('common.close')}>✕</button>
            </div>
            <div className="slideover-content">{children}</div>
          </motion.div>
        </>
      )}
    </AnimatePresence>
  );
}
