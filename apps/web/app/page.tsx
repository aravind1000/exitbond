import Link from 'next/link';
import { Brand, Footer, Header } from '../components/brand';
import { ContinuityScene } from '../components/continuity-scene';
import { ReserveScene } from '../components/reserve-scene';

function PathIllustration({ kind }: { kind: 'scope' | 'verify' | 'control' }) {
  return (
    <div className={`feature-art feature-art--${kind}`} aria-hidden="true">
      <div className="feature-art__stack">
        <span className="feature-art__layer feature-art__layer--back" />
        <span className="feature-art__layer feature-art__layer--middle" />
        <span className="feature-art__layer feature-art__layer--front">
          <svg viewBox="0 0 40 40" fill="none" focusable="false" aria-hidden="true">
            {kind === 'scope' ? (
              <>
                <rect x="10" y="6" width="23" height="29" rx="3" />
                <path d="M6 11v22a5 5 0 0 0 5 5M16 15h11M16 21h11M16 27h6" />
              </>
            ) : kind === 'verify' ? (
              <>
                <path d="m20 5 13 5v10c0 7-7 13-13 16C14 33 7 27 7 20V10l13-5Z" />
                <path d="m14 20 4 4 9-9" />
              </>
            ) : (
              <>
                <path d="m20 7 13 7-13 7-13-7 13-7Zm-13 7v14l13 7 13-7V14M20 21v14" />
                <path d="M26 6h9v9M35 6 24 17" />
              </>
            )}
          </svg>
        </span>
      </div>
    </div>
  );
}

export default function Home() {
  return (
    <>
      <Header />
      <main id="main">
        <section className="hero page-width">
          <div className="hero-copy">
            <p className="eyebrow">
              <span className="tiny-square" /> BUSINESS CONTINUITY, WITH AN EXIT PLAN
            </p>
            <h1>
              <span className="hero-title-intro">Your software may change.</span>{' '}
              <span className="hero-title-accent">Your knowledge should stay yours.</span>
            </h1>
            <p className="hero-description">
              Define what matters. Keep a recoverable copy in your own storage. Test your way out before you
              ever need it.
            </p>
            <div className="button-row">
              <Link className="button" href="/console">
                Build your continuity plan <span aria-hidden="true">↗</span>
              </Link>
              <Link className="text-link" href="/how-it-works">
                See how it works <span aria-hidden="true">→</span>
              </Link>
            </div>
            <p className="quiet">Starting with BookStack knowledge bases.</p>
          </div>
        </section>
        <section className="continuity-section page-width" aria-labelledby="continuity-heading">
          <header className="continuity-heading">
            <div className="panel-top">
              <span className="eyebrow">THE EXITBOND MODEL</span>
              <span className="status-tag">Six separate checks</span>
            </div>
            <div className="panel-title">
              <span className="panel-icon" aria-hidden="true">
                ↗
              </span>
              <div>
                <h2 id="continuity-heading">Protection you can inspect</h2>
                <p>Each dimension tells its own story.</p>
              </div>
            </div>
          </header>
          <div className="continuity-board">
            <div className="continuity-panel">
              <div className="dimensions">
                {[
                  ['01', 'Agreement', 'Exact scope. Both parties’ consent.'],
                  ['02', 'Reserve', 'Allocated funds. Verified finality.'],
                  ['03', 'Coverage', 'Start, expiry and claim deadlines.'],
                  ['04', 'Snapshot', 'Customer-owned recovery artifacts.'],
                  ['05', 'Recovery test', 'Proven access. Recorded limitations.'],
                  ['06', 'Claims', 'Open decisions and obligations.'],
                ].map(([n, title, description]) => (
                  <div className="dimension" key={n}>
                    <span>{n}</span>
                    <div>
                      <strong>{title}</strong>
                      <p>{description}</p>
                    </div>
                    <span className="dimension-mark" aria-hidden="true">
                      ↗
                    </span>
                  </div>
                ))}
              </div>
              <div className="panel-bottom">
                <span className="tiny-square" />
                <span>One green badge cannot tell the whole story.</span>
              </div>
            </div>
            <aside className="continuity-aside" aria-labelledby="continuity-aside-heading">
              <h3 id="continuity-aside-heading">A connected foundation</h3>
              <ContinuityScene />
            </aside>
          </div>
        </section>
        <section className="proof-strip">
          <div className="page-width proof-items">
            <span>Customer-owned storage</span>
            <span>Independent recovery tools</span>
            <span>Explicit access restrictions</span>
            <span>Transparent reserve accounting</span>
          </div>
        </section>
        <section className="section page-width path-section">
          <div className="section-heading">
            <p className="eyebrow">A CLEAR PATH OUT</p>
            <h2>
              Prepare the exit.
              <br />
              Keep the relationship.
            </h2>
            <p>
              Continuity starts with a practical agreement about what can be recovered—and the evidence to
              back it up.
            </p>
          </div>
          <div className="feature-grid">
            <article className="feature-card">
              <span className="step-number">01 / AGREE</span>
              <PathIllustration kind="scope" />
              <h3>Know what is covered.</h3>
              <p>
                Choose the books, pages and supported files that matter. Record exclusions, access mappings
                and schedules before accepting terms.
              </p>
              <Link href="/product">Explore recovery scope →</Link>
            </article>
            <article className="feature-card">
              <span className="step-number">02 / VERIFY</span>
              <PathIllustration kind="verify" />
              <h3>Practice the recovery.</h3>
              <p>
                Export to customer-owned storage. Check integrity, readability and access denials. Reports
                disclose missing content and source visibility limits.
              </p>
              <Link href="/how-it-works">Understand the drill →</Link>
            </article>
            <article className="feature-card">
              <span className="step-number">03 / KEEP CONTROL</span>
              <PathIllustration kind="control" />
              <h3>Take your tools with you.</h3>
              <p>
                Customer-held artifacts, keys and a read-only reader form an independent recovery path, even
                when the platform is unavailable.
              </p>
              <Link href="/customers">See the customer path →</Link>
            </article>
          </div>
        </section>
        <section className="dark-section" aria-labelledby="reserve-heading">
          <div className="page-width split-section">
            <p className="eyebrow reserve-eyebrow">DATA CONTINUITY + FINANCIAL CLARITY</p>
            <div className="reserve-heading">
              <h2 id="reserve-heading">
                A reserve with rules.
                <br />A recovery with evidence.
              </h2>
              <ReserveScene />
            </div>
            <div className="reserve-copy">
              <p>
                Defined USDC allocations and an agreed claims process complement the recovery plan. Funding,
                human decisions and finalized payouts stay visibly distinct.
              </p>
              <p className="subtle">
                Settlement depends on Base, USDC and the accepted reviewer arrangement. Production financial
                activation remains subject to external review and approval.
              </p>
              <Link className="button button-light" href="/security">
                Read the trust model ↗
              </Link>
            </div>
          </div>
        </section>
        <section className="section page-width closing">
          <Brand />
          <h2>
            A stronger relationship
            <br />
            starts with a credible exit.
          </h2>
          <Link className="button" href="/contact">
            Talk about your continuity needs ↗
          </Link>
        </section>
      </main>
      <Footer />
    </>
  );
}
