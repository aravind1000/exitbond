import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { appearanceScript } from '../components/appearance-script';
import './globals.css';
import '../components/theme-control.css';
export const metadata: Metadata = {
  metadataBase: new URL(process.env.PUBLIC_ORIGIN || 'http://localhost:4311'),
  title: { default: 'ExitBond — Keep your exit within reach', template: '%s | ExitBond' },
  description:
    'Defined recovery scope, customer-owned knowledge, independent exit drills and transparent funded reserves.',
  openGraph: {
    title: 'ExitBond',
    description: 'Continuity you can inspect. An exit you can test.',
    type: 'website',
  },
  robots: { index: false, follow: false },
};
export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const nonce = (await headers()).get('x-nonce') ?? undefined; // Per-response nonce requires dynamic HTML; never cache another user's nonce.
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        {/* biome-ignore lint/security/noDangerouslySetInnerHtml: Static bundled allowlisted theme bootstrap contains no user input and uses the existing response CSP nonce. */}
        <script nonce={nonce} dangerouslySetInnerHTML={{ __html: appearanceScript }} />
        <link
          rel="preload"
          href="/fonts/manrope-latin-variable.woff2"
          as="font"
          type="font/woff2"
          crossOrigin="anonymous"
        />
      </head>
      <body>
        <a className="skip-link" href="#main">
          Skip to content
        </a>
        {children}
      </body>
    </html>
  );
}
