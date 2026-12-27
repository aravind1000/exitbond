import type { ReactNode } from 'react';

export function ScrollRegion({ label, children }: { label: string; children: ReactNode }) {
  return (
    // biome-ignore lint/a11y/noNoninteractiveTabindex: Keyboard users must focus this named region to scroll wide tables in every supported browser.
    <section aria-label={label} tabIndex={0} className="table-scroll">
      {children}
    </section>
  );
}
