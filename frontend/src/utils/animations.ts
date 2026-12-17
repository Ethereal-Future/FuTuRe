import type { Variants } from 'framer-motion';

interface AnimationVariants {
  fadeSlide: Variants;
  pop: Variants;
  stagger: Variants;
}

interface TapScaleResult {
  whileTap?: { scale: number };
  whileHover?: { scale: number };
}

const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

function getMatchMedia(): ((query: string) => MediaQueryList) | null {
  if (typeof window === 'undefined') return null;
  if (typeof window.matchMedia !== 'function') return null;
  return window.matchMedia.bind(window);
}

/**
 * Safely query the user's prefers-reduced-motion preference.
 * Falls back to `false` when matchMedia is unavailable (e.g. SSR, older browsers).
 */
export function prefersReducedMotion(): boolean {
  const matchMedia = getMatchMedia();
  if (!matchMedia) return false;
  try {
    return matchMedia(REDUCED_MOTION_QUERY).matches;
  } catch {
    return false;
  }
}

/**
 * Subscribe to changes in the prefers-reduced-motion preference.
 * Returns an unsubscribe function. No-op when matchMedia is unavailable.
 */
export function subscribeReducedMotion(callback: (reduced: boolean) => void): () => void {
  const matchMedia = getMatchMedia();
  if (!matchMedia) return () => {};

  let mql: MediaQueryList;
  try {
    mql = matchMedia(REDUCED_MOTION_QUERY);
  } catch {
    return () => {};
  }

  const handler = (event: MediaQueryListEvent) => callback(event.matches);

  if (typeof mql.addEventListener === 'function') {
    mql.addEventListener('change', handler);
    return () => mql.removeEventListener('change', handler);
  }

  // Legacy Safari / older browsers
  if (typeof mql.addListener === 'function') {
    mql.addListener(handler);
    return () => mql.removeListener(handler);
  }

  return () => {};
}

function resolveReducedMotion(reducedMotion?: boolean): boolean {
  return typeof reducedMotion === 'boolean' ? reducedMotion : prefersReducedMotion();
}

// Respects prefers-reduced-motion: pass `reducedMotion` (boolean) to override detection
export function makeVariants(reducedMotion?: boolean): AnimationVariants {
  const reduced = resolveReducedMotion(reducedMotion);

  return {
    fadeSlide: {
      hidden: { opacity: 0, y: reduced ? 0 : 16 },
      visible: { opacity: 1, y: 0, transition: { duration: reduced ? 0 : 0.3, ease: 'easeOut' } },
      exit:    { opacity: 0, y: reduced ? 0 : -8, transition: { duration: reduced ? 0 : 0.2 } },
    },
    pop: {
      hidden:  { opacity: 0, scale: reduced ? 1 : 0.92 },
      visible: { opacity: 1, scale: 1, transition: { duration: reduced ? 0 : 0.25, ease: 'easeOut' } },
      exit:    { opacity: 0, scale: reduced ? 1 : 0.95, transition: { duration: reduced ? 0 : 0.15 } },
    },
    stagger: {
      visible: { transition: { staggerChildren: reduced ? 0 : 0.07 } },
    },
  };
}

export function tapScale(reducedMotion?: boolean): TapScaleResult {
  const reduced = resolveReducedMotion(reducedMotion);
  return reduced ? {} : { whileTap: { scale: 0.96 }, whileHover: { scale: 1.02 } };
}