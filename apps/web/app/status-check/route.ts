import { NextResponse } from 'next/server';
export const dynamic = 'force-dynamic';
export async function GET() {
  const statusOrigin = process.env.STATUS_ORIGIN;
  if (statusOrigin) {
    try {
      const response = await fetch(statusOrigin + '/status.json', {
        signal: AbortSignal.timeout(5000),
        cache: 'no-store',
        redirect: 'error',
      });
      if (!response.ok) throw new Error('STATUS_UNAVAILABLE');
      return NextResponse.json(await response.json(), { headers: { 'Cache-Control': 'no-store' } });
    } catch {
      return NextResponse.json(
        { error: 'Independent status service unavailable; health unknown.' },
        { status: 503 },
      );
    }
  }
  const observedAt = new Date().toISOString();
  let apiStatus = 'UNKNOWN',
    detail = 'API dependency check did not complete.';
  try {
    const response = await fetch(
      (process.env.EXITBOND_API_ORIGIN || 'http://127.0.0.1:4310') + '/health/ready',
      { signal: AbortSignal.timeout(3000), cache: 'no-store', redirect: 'error' },
    );
    apiStatus = response.ok ? 'OPERATIONAL' : 'DEGRADED';
    detail = response.ok
      ? 'API readiness endpoint responded.'
      : 'API readiness reported a dependency failure.';
  } catch {
    apiStatus = 'UNREACHABLE';
  }
  return NextResponse.json(
    {
      components: [
        { component: 'Application API', status: apiStatus, observedAt, detail },
        {
          component: 'Identity provider',
          status: 'UNKNOWN',
          observedAt: null,
          detail: 'Independent probe not configured.',
        },
        {
          component: 'Customer storage',
          status: 'UNKNOWN',
          observedAt: null,
          detail: 'Customer account checks require authorized access.',
        },
        {
          component: 'Settlement indexing',
          status: 'UNKNOWN',
          observedAt: null,
          detail: 'No verified network observation available.',
        },
      ],
    },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}
