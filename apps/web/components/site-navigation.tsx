'use client';
import { useEffect, useRef, useState } from 'react';

export function SiteNavigation({ children }: { children: React.ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [mobile, setMobile] = useState(false);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    const media = matchMedia('(max-width: 800px)');
    const update = () => {
      const node = dialog.current;
      setMobile(media.matches);
      setExpanded(false);
      if (!node) return;
      if (media.matches) {
        if (node.open) node.close();
      } else {
        if (node.matches(':modal')) node.close();
        // A desktop disclosure is not a modal opening: do not run native autofocus
        // (even focus-then-blur would move the browser's next-Tab starting point).
        node.open = true;
      }
    };
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  useEffect(() => {
    if (!expanded || !mobile) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = previous;
    };
  }, [expanded, mobile]);
  const close = () => {
    dialog.current?.close();
    setExpanded(false);
    trigger.current?.focus();
  };
  return (
    <>
      <button
        ref={trigger}
        className="site-menu-trigger button button-secondary"
        type="button"
        aria-label="Open navigation"
        aria-expanded={expanded}
        aria-controls="site-navigation"
        onClick={() => {
          dialog.current?.showModal();
          setExpanded(true);
        }}
      >
        Menu <span aria-hidden="true">☰</span>
      </button>
      <dialog
        onKeyDown={(event) => {
          if (mobile && event.key === 'Escape') {
            event.preventDefault();
            close();
          }
        }}
        open
        ref={dialog}
        id="site-navigation"
        className="site-navigation"
        aria-label="Site navigation"
        data-mobile={mobile}
        onCancel={() => {
          setExpanded(false);
          trigger.current?.focus();
        }}
        onClose={() => setExpanded(false)}
        onClick={(event) => {
          if (mobile && event.target === event.currentTarget) {
            const r = event.currentTarget.getBoundingClientRect();
            if (
              event.clientX < r.left ||
              event.clientX > r.right ||
              event.clientY < r.top ||
              event.clientY > r.bottom
            )
              close();
          }
        }}
      >
        <div className="site-navigation-heading">
          <strong>Explore ExitBond</strong>
          <button type="button" className="button button-secondary" onClick={close}>
            Close navigation
          </button>
        </div>
        {children}
      </dialog>
    </>
  );
}
