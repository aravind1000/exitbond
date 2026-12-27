import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { Footer, Header } from '../../components/brand';
import { ContactForm } from '../../components/contact-form';
import { ContactScene } from '../../components/contact-scene';
import { StatusView } from '../../components/status-view';
import { policies } from '../../content/policies';

const pages: Record<
  string,
  { title: string; intro: string; sections: { heading: string; body: string }[]; draft?: boolean }
> = {
  product: {
    title: 'A defined recovery plan. An inspectable reserve.',
    intro:
      'ExitBond connects the practical work of data continuity with the explicit rules of financial settlement.',
    sections: [
      {
        heading: 'A deliberately defined scope',
        body: 'The first source connector targets BookStack books, chapters, pages and supported files. Every agreement identifies approved content, source visibility, access mappings and exclusions. Editing engines and unsupported revisions are outside the recovery scope.',
      },
      {
        heading: 'Independent artifacts',
        body: 'The recovery format includes object relationships, hashes, permissions, observations and limitations. Customer-held encrypted copies and the independent reader are designed to preserve access when ExitBond and the source are unavailable. The complete real-source escape drill remains a release gate.',
      },
      {
        heading: 'Financial obligations stay separate',
        body: 'Agreement acceptance, allocated funding, chain finality, coverage dates, recovery health and open claims are independent states. A failed export degrades recovery health; it does not erase an established financial obligation.',
      },
    ],
  },
  'how-it-works': {
    title: 'An exit should be a practiced workflow.',
    intro: 'The path starts with explicit scope and ends with evidence the customer can inspect.',
    sections: [
      {
        heading: '1. Define and accept',
        body: 'Vendor and customer remain separate organizations. Authorized signatories review the same immutable terms, scoped inventory, schedules, deadlines, reserve cap, beneficiary and reviewer arrangement.',
      },
      {
        heading: '2. Export and test',
        body: 'The connector records what its credentials can observe. Customer-controlled storage holds encrypted artifacts. A separate recovery job checks integrity, relationships, readability and access grants and denials.',
      },
      {
        heading: '3. Fund under agreed rules',
        body: 'Wallet authorization is separate from enterprise login. A reserve becomes funded protection only after both terms acceptance and sufficient finalized allocation. A submitted transaction alone is not funding confirmation.',
      },
      {
        heading: '4. Exercise the exit',
        body: 'Customer tooling can inspect and recover local artifacts without ExitBond authentication. Claims follow notice, cure, review, challenge and appeal rules. Approved decisions and finalized payouts remain distinct.',
      },
    ],
  },
  vendors: {
    title: 'Make your continuity promise specific.',
    intro: 'Give customers a recovery scope they can examine and a process they can rehearse.',
    sections: [
      {
        heading: 'Enroll with clear boundaries',
        body: 'Map each protected account to a customer organization and exact source scope. A vendor-wide source token must never expand a customer’s export into another customer’s content.',
      },
      {
        heading: 'Operate with visible evidence',
        body: 'Track schedules, failed jobs, stale tests and accepted terms. Preserve the last verified snapshot when a new export fails. Escalate degradation rather than displaying a stale positive badge.',
      },
    ],
  },
  customers: {
    title: 'Keep the means to recover.',
    intro:
      'Your knowledge, storage administration and independent recovery keys should stay under your control.',
    sections: [
      {
        heading: 'Hold your own artifacts and keys',
        body: 'Customer-owned S3 and KMS infrastructure preserves customer administration. Independent age-encrypted copies can be opened using customer-held keys. Loss of all usable keys can make data unrecoverable; there is no undisclosed backdoor.',
      },
      {
        heading: 'Test access, including denials',
        body: 'An artifact hash is not proof of complete source data. Review the export’s visibility limits, exclusions and access evidence. Recovery tests must fail when mandatory content or access restrictions cannot be verified.',
      },
      {
        heading: 'Know the remaining dependencies',
        body: 'Independent document recovery does not remove settlement dependencies on the network, token or agreed reviewers. Direct contract notice and withdrawal tooling complements the website, subject to those rules.',
      },
    ],
  },
  pricing: {
    title: 'Commercial plans are awaiting approval.',
    intro:
      'Platform subscription fees and customer reserves are separate. No live purchase is offered in this development release.',
    sections: [
      {
        heading: 'Platform fees',
        body: 'Configurable subscriptions use Stripe for platform SaaS fees only. Merchant eligibility, pricing, tax treatment and commercial terms must be approved before a live checkout is enabled.',
      },
      {
        heading: 'Reserve allocations',
        body: 'USDC deposits and claim payouts are not subscription revenue. Reserve amounts, caps and payout rules belong to the accepted agreement. They are excluded from MRR and ARR.',
      },
      {
        heading: 'Continuity through billing changes',
        body: 'Delinquency can restrict new purchases under agreed policy. It must not confiscate reserves, silently erase claim rights or destroy customer-owned recovery artifacts.',
      },
    ],
  },
  security: {
    title: 'Clear boundaries. Explicit trust.',
    intro:
      'Security claims should point to controls and evidence. This release has not received independent penetration testing or a smart-contract audit.',
    sections: [
      {
        heading: 'Tenant and financial authority',
        body: 'Server authorization and PostgreSQL row-level security protect organization boundaries. Recovery-data access is separate from wallet ownership. Assigned adjudicators and financial approval authority must remain separate from ordinary support.',
      },
      {
        heading: 'Keys and plaintext access',
        body: 'AWS access uses temporary scoped roles. Customer keys remain customer-controlled. Authorized export and recovery jobs may process plaintext; ExitBond does not claim zero knowledge.',
      },
      {
        heading: 'Recovery content is untrusted',
        body: 'Imported content is sanitized, scripts and unsafe remote resources are blocked, and file and package limits are enforced. Unmapped or unproven permissions are quarantined rather than made public.',
      },
      {
        heading: 'Release evidence',
        body: 'Local tests, real-service staging tests and human production approval are separate gates. Generated infrastructure and passing CI do not prove a deployment or replace independent review.',
      },
    ],
  },
  docs: {
    title: 'Documentation that travels with the data.',
    intro:
      'The repository contains the authoritative specification, requirements, implementation evidence and operational instructions.',
    sections: [
      {
        heading: 'Local startup',
        body: 'Use the pinned Node.js LTS runtime and pnpm workspace. Run setup and doctor before starting services. PostgreSQL, Redis, Keycloak, BookStack and the local chain have separate health and verification gates. Missing credentials must fail the affected integration suite.',
      },
      {
        heading: 'Recovery tools',
        body: 'The customer reader consumes an encrypted package, customer-held age identity and a local authentication mapping. It provides scoped search, navigation and file access. Retain the executable bundle, format schema and verification material alongside artifacts.',
      },
      {
        heading: 'API and SDK',
        body: 'The versioned API uses scoped revocable keys, idempotency conflict checks and exact string monetary amounts. Creating an API draft never authorizes wallet spending. Current route schemas are available through the API’s generated OpenAPI endpoint.',
      },
    ],
  },
  about: {
    title: 'Continuity built around a credible exit.',
    intro:
      'ExitBond is a development-stage B2B continuity platform for defined, read-only knowledge-base recovery.',
    sections: [
      {
        heading: 'Our product boundary',
        body: 'The first release targets BookStack, customer-owned AWS storage and native USDC settlement on Base. Additional provider interfaces do not imply additional supported connectors.',
      },
      {
        heading: 'Evidence before claims',
        body: 'No customer adoption, uptime record, certification, insurance coverage or regulatory approval is asserted. Business identity and commercial policies require confirmation before live onboarding.',
      },
    ],
  },
  contact: {
    title: 'Let’s understand your continuity needs.',
    intro: 'Use this form for product questions, support requests or an existing case reference.',
    sections: [],
  },
  status: {
    title: 'Component observations.',
    intro:
      'Health is reported from actual checks, with unknown states when observations are absent or stale.',
    sections: [],
  },
  ...policies,
  'vulnerability-reporting': {
    title: 'Report a security concern.',
    intro:
      'Use the contact form with “Security report” in the subject. This development route stores a case; monitored production security routing is not yet established.',
    sections: [
      {
        heading: 'Share safely',
        body: 'Describe the affected component, reproduction steps and potential impact without sending secrets or other customers’ content. Do not test against live customer systems without authorization.',
      },
      {
        heading: 'No implied bounty',
        body: 'A bug-bounty program, response SLA or legal safe-harbor policy has not been approved. Do not assume participation in an external program based on this page.',
      },
    ],
  },
};
export function generateStaticParams() {
  return Object.keys(pages).map((slug) => ({ slug }));
}
export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const { slug } = await params;
  const p = pages[slug];
  return {
    title: p?.title || 'Page not found',
    alternates: { canonical: '/' + slug },
    description: p?.intro,
  };
}
export default async function PublicPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const page = pages[slug];
  if (!page) notFound();
  return (
    <>
      <Header />
      <main id="main" className={`document document--${slug}`}>
        <header className="document-header">
          <p className="eyebrow">EXITBOND / {slug.replaceAll('-', ' ').toUpperCase()}</p>
          <h1>{page.title}</h1>
          <p className="document-intro">{page.intro}</p>
        </header>
        {page.draft && (
          <div className="notice" role="note">
            Publication review pending. This product-specific draft is not an effective policy or
            authorization for live contracting. Business details and professional approval are still required.
          </div>
        )}
        {page.sections.length > 0 && (
          <div className="document-sections">
            {page.sections.map((s, index) => (
              <section className="document-section" key={s.heading}>
                <span className="document-section-index" aria-hidden="true">
                  {String(index + 1).padStart(2, '0')}
                </span>
                <div className="document-section-content">
                  <h2>{s.heading}</h2>
                  <p>{s.body}</p>
                </div>
              </section>
            ))}
          </div>
        )}
        {slug === 'contact' && (
          <div className="contact-layout">
            <aside className="contact-guidance" aria-labelledby="contact-guidance-heading">
              <p className="eyebrow">LET’S TALK CONTINUITY</p>
              <h2 id="contact-guidance-heading">A clear place to start.</h2>
              <ContactScene />
              <ul className="contact-topics">
                <li>
                  <strong>Explore the product</strong>
                  <span>Ask about BookStack recovery, storage or your scope.</span>
                </li>
                <li>
                  <strong>Follow up on a case</strong>
                  <span>Include your existing reference in the subject.</span>
                </li>
                <li>
                  <strong>Report a concern</strong>
                  <span>Describe the issue without sharing credentials or private content.</span>
                </li>
              </ul>
              <Link className="text-link" href="/docs">
                Explore the documentation <span aria-hidden="true">→</span>
              </Link>
            </aside>
            <section className="contact-panel" aria-labelledby="contact-form-heading">
              <div className="contact-panel-heading">
                <h2 id="contact-form-heading">Send a request</h2>
                <p>All three fields are required.</p>
              </div>
              <ContactForm />
            </section>
          </div>
        )}
        {slug === 'status' && (
          <div className="document-interactive">
            <StatusView />
          </div>
        )}
        {slug === 'docs' && (
          <div className="document-actions">
            <Link className="button" href="/api/v1/openapi.json">
              Open API schema <span aria-hidden="true">↗</span>
            </Link>
          </div>
        )}
        {slug === 'vulnerability-reporting' && (
          <div className="document-actions">
            <Link className="button" href="/contact">
              Open contact form <span aria-hidden="true">↗</span>
            </Link>
          </div>
        )}
        {page.draft && (
          <div className="document-actions">
            <Link className="button" href="/contact">
              Ask about this policy <span aria-hidden="true">↗</span>
            </Link>
          </div>
        )}
      </main>
      <Footer />
    </>
  );
}
