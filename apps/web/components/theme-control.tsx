'use client';

import { useEffect, useRef, useState } from 'react';

type Appearance = 'light' | 'dark' | 'system';
const preferenceKey = 'exitbond:appearance';
const valid = (value: string | null): Appearance =>
  value === 'light' || value === 'dark' ? value : 'system';

export function ThemeControl() {
  const toggleRef = useRef<HTMLButtonElement>(null);
  const transitionTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [dark, setDark] = useState(false);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const sync = () => {
      const next = valid(document.documentElement.dataset.appearance ?? null);
      const resolvedDark = next === 'system' ? media.matches : next === 'dark';
      setDark(resolvedDark);
      document.documentElement.dataset.appearance = next;
      document.documentElement.dataset.theme = resolvedDark ? 'dark' : 'light';
    };
    const fromStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== preferenceKey) return;
      document.documentElement.dataset.appearance = valid(event.newValue);
      sync();
    };
    const stopTransition = () => {
      if (transitionTimer.current === null) return;
      clearTimeout(transitionTimer.current);
      transitionTimer.current = null;
      delete document.documentElement.dataset.themeChanging;
      if (toggleRef.current) delete toggleRef.current.dataset.animating;
    };
    const onVisibilityChange = () => {
      // Do not resume a partially faded icon when a background tab is restored.
      if (document.hidden) stopTransition();
    };
    sync();
    setReady(true);
    media.addEventListener('change', sync);
    window.addEventListener('storage', fromStorage);
    window.addEventListener('exitbond-appearance', sync);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      media.removeEventListener('change', sync);
      window.removeEventListener('storage', fromStorage);
      window.removeEventListener('exitbond-appearance', sync);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      stopTransition();
    };
  }, []);
  const choose = (next: Appearance) => {
    const root = document.documentElement;
    const resolvedDark =
      next === 'system' ? matchMedia('(prefers-color-scheme: dark)').matches : next === 'dark';
    if (transitionTimer.current !== null) clearTimeout(transitionTimer.current);
    if (
      !matchMedia('(prefers-reduced-motion: reduce)').matches &&
      root.dataset.theme !== (resolvedDark ? 'dark' : 'light')
    ) {
      root.dataset.themeChanging = 'true';
      if (toggleRef.current) toggleRef.current.dataset.animating = 'true';
      /* Establish transition styles before the theme variables change. */
      void document.body.offsetWidth;
      transitionTimer.current = setTimeout(() => {
        delete root.dataset.themeChanging;
        if (toggleRef.current) delete toggleRef.current.dataset.animating;
        transitionTimer.current = null;
      }, 300);
    } else {
      delete root.dataset.themeChanging;
      if (toggleRef.current) delete toggleRef.current.dataset.animating;
      transitionTimer.current = null;
    }
    root.dataset.appearance = next;
    try {
      localStorage.setItem(preferenceKey, next);
    } catch {
      /* Appearance still works when browser storage is unavailable. */
    }
    window.dispatchEvent(new Event('exitbond-appearance'));
  };
  return (
    <fieldset className="theme-control" aria-label="Appearance">
      <button
        ref={toggleRef}
        type="button"
        className="theme-toggle"
        role="switch"
        aria-label="Dark theme"
        aria-checked={dark}
        title={dark ? 'Switch to light theme' : 'Switch to dark theme'}
        disabled={!ready}
        onClick={() => choose(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark')}
      >
        <span className="theme-toggle__icon" aria-hidden="true">
          <svg
            className="theme-toggle__sun"
            viewBox="0 0 24 24"
            fill="none"
            focusable="false"
            aria-hidden="true"
          >
            <circle cx="12" cy="12" r="4" stroke="currentColor" strokeWidth="1.7" />
            <path
              d="M12 2v2m0 16v2M2 12h2m16 0h2M4.93 4.93l1.42 1.42m11.3 11.3 1.42 1.42m0-14.14-1.42 1.42M6.35 17.65l-1.42 1.42"
              stroke="currentColor"
              strokeWidth="1.7"
              strokeLinecap="round"
            />
          </svg>
          <svg
            className="theme-toggle__moon"
            viewBox="0 0 24 24"
            fill="none"
            focusable="false"
            aria-hidden="true"
          >
            <path
              d="M20.1 15.6A8.6 8.6 0 0 1 8.4 3.9 8.6 8.6 0 1 0 20.1 15.6Z"
              stroke="currentColor"
              strokeWidth="1.7"
              strokeLinejoin="round"
            />
          </svg>
        </span>
      </button>
    </fieldset>
  );
}
