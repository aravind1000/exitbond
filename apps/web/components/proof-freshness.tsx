'use client';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
export function ProofFreshness({ refreshAfter, generatedAt }: { refreshAfter: string; generatedAt: string }) {
  const [stale, setStale] = useState(false);
  const router = useRouter();
  useEffect(() => {
    setStale(Date.now() >= Date.parse(refreshAfter));
    const delay = Math.max(0, Date.parse(refreshAfter) - Date.now());
    const timer = setTimeout(() => setStale(true), delay);
    return () => clearTimeout(timer);
  }, [refreshAfter]);
  return (
    <div className="notice" role="status">
      <p>
        {stale
          ? 'STALE PAGE: refresh before relying on the observations below.'
          : 'Point-in-time evidence; refresh before a financial decision.'}{' '}
        Generated {new Date(generatedAt).toLocaleString()}.
      </p>
      <button type="button" className="button button-secondary" onClick={() => router.refresh()}>
        Refresh evidence
      </button>
    </div>
  );
}
