import Link from 'next/link';
export default function NotFound() {
  return (
    <main id="main" className="document">
      <p className="eyebrow">PAGE NOT FOUND</p>
      <h1>This route is unavailable.</h1>
      <p>Check the address or return to the ExitBond home page.</p>
      <Link className="button" href="/">
        Return home
      </Link>
    </main>
  );
}
