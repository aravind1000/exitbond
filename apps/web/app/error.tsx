'use client';
export default function ErrorPage({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <main id="main" className="document">
      <p className="eyebrow">WORKSPACE UNAVAILABLE</p>
      <h1>This view could not load.</h1>
      <p>
        Your existing obligations are unchanged. Retry this view or use the customer-held recovery tooling.
      </p>
      <button className="button" type="button" onClick={reset}>
        Try again
      </button>
    </main>
  );
}
