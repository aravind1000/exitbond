import Link from 'next/link';
import { SiteNavigation } from './site-navigation';
import { ThemeControl } from './theme-control';
export function Brand({ light = false }: { light?: boolean }) {
  return (
    <Link href="/" className={'brand ' + (light ? 'brand-light' : '')} aria-label="ExitBond home">
      <span className="brand-mark" aria-hidden="true">
        <i />
        <i />
        <i />
      </span>
      exitbond<span className="brand-dot">.</span>
    </Link>
  );
}
export function Header() {
  return (
    <header className="site-header-shell">
      <div className="site-header">
        <Brand />
        <SiteNavigation>
          <nav aria-label="Main navigation">
            <Link href="/product">Product</Link>
            <Link href="/how-it-works">How it works</Link>
            <Link href="/vendors">For vendors</Link>
            <Link href="/customers">For customers</Link>
            <Link href="/security">Security</Link>
            <Link href="/docs">Docs</Link>
          </nav>
        </SiteNavigation>
        <div className="site-header-actions">
          <ThemeControl />
          <Link className="button button-small" href="/console">
            Open workspace <span aria-hidden="true">↗</span>
          </Link>
        </div>
      </div>
    </header>
  );
}
export function Footer() {
  return (
    <footer className="site-footer">
      <div>
        <Brand />
        <p>
          Continuity you can inspect.
          <br />
          An exit you can test.
        </p>
      </div>
      <div>
        <h2>Explore</h2>
        <Link href="/product">Product</Link>
        <Link href="/vendors">For vendors</Link>
        <Link href="/customers">For customers</Link>
        <Link href="/pricing">Pricing</Link>
        <Link href="/about">About</Link>
      </div>
      <div>
        <h2>Resources</h2>
        <Link href="/docs">Documentation</Link>
        <Link href="/security">Security</Link>
        <Link href="/status">System status</Link>
        <Link href="/contact">Contact</Link>
        <Link href="/vulnerability-reporting">Report a vulnerability</Link>
      </div>
      <div>
        <h2>Policies</h2>
        <Link href="/privacy">Privacy</Link>
        <Link href="/terms">Terms</Link>
        <Link href="/acceptable-use">Acceptable use</Link>
        <Link href="/cookies">Cookies</Link>
      </div>
    </footer>
  );
}
