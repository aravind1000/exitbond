'use client';

import Link from 'next/link';
import { useEffect, useRef } from 'react';
import { Brand } from './brand';
import './workspace-navigation.css';

export type WorkspaceNavigationItem<T extends string> = readonly [T, string, string];

export function WorkspaceNavigation<T extends string>({
  navigation,
  currentTab,
  onNavigate,
  open,
  onDismiss,
  triggerRef,
}: {
  navigation: readonly WorkspaceNavigationItem<T>[];
  currentTab: T;
  onNavigate: (tab: T) => void;
  open: boolean;
  onDismiss: () => void;
  triggerRef: React.RefObject<HTMLButtonElement | null>;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const media = window.matchMedia('(max-width: 800px)');
    const previousOverflow = document.body.style.overflow;
    const sync = () => {
      if (media.matches) {
        if (dialog.open && !dialog.matches(':modal')) dialog.close();
        if (open && !dialog.open) dialog.showModal();
        if (!open && dialog.open) dialog.close();
      } else {
        if (dialog.open && dialog.matches(':modal')) dialog.close();
        if (!dialog.open) {
          const focused = document.activeElement;
          dialog.show();
          if (focused instanceof HTMLElement && focused !== document.body) focused.focus();
          else if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
        }
      }
      document.body.style.overflow = media.matches && dialog.matches(':modal') ? 'hidden' : previousOverflow;
    };
    sync();
    media.addEventListener('change', sync);
    return () => {
      media.removeEventListener('change', sync);
      document.body.style.overflow = previousOverflow;
    };
  }, [open]);

  function dismiss() {
    onDismiss();
    triggerRef.current?.focus();
  }

  return (
    <dialog
      ref={dialogRef}
      className="workspace-navigation sidebar"
      aria-label="Workspace navigation"
      onClose={() => {
        // Closing the nonmodal desktop sidebar for reflow is not a user dismissal.
        // Keep an unrelated form's focus; only return it for an opened mobile drawer.
        if (open && window.matchMedia('(max-width: 800px)').matches) dismiss();
      }}
      onClick={(event) => {
        const dialog = dialogRef.current;
        if (event.target !== dialog || !dialog.matches(':modal')) return;
        const bounds = dialog.getBoundingClientRect();
        if (
          event.clientX < bounds.left ||
          event.clientX > bounds.right ||
          event.clientY < bounds.top ||
          event.clientY > bounds.bottom
        )
          dismiss();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && dialogRef.current?.matches(':modal')) dismiss();
      }}
    >
      <div className="workspace-navigation-header">
        <Brand />
        <button
          className="workspace-navigation-close"
          type="button"
          aria-label="Close workspace navigation"
          onClick={dismiss}
        >
          <span aria-hidden="true">×</span>
        </button>
      </div>
      <div>
        <p className="eyebrow workspace-navigation-label">WORKSPACE</p>
        <nav aria-label="Workspace">
          {navigation.map(([id, label, icon]) => (
            <button
              key={id}
              type="button"
              aria-current={currentTab === id ? 'page' : undefined}
              onClick={() => {
                onNavigate(id);
                if (dialogRef.current?.matches(':modal')) dismiss();
              }}
            >
              <span aria-hidden="true">{icon}</span>
              {label}
            </button>
          ))}
        </nav>
      </div>
      <div className="sidebar-bottom">
        <Link href="/docs">Documentation ↗</Link>
        <Link href="/contact">Support &amp; case references ↗</Link>
        <Link href="/status">Component status ↗</Link>
        <span className="chip chip-warning">Development · no live protection</span>
      </div>
    </dialog>
  );
}
