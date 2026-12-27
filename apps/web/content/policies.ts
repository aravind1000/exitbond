/** Product-specific publication drafts, not accepted agreement terms or legal approval. */
export const policies = {
  privacy: {
    title: 'Privacy notice',
    draft: true,
    intro:
      'How ExitBond handles account information, knowledge-base recovery data, support requests and settlement records.',
    sections: [
      {
        heading: 'Who this notice concerns',
        body: 'This notice addresses vendor and customer organization members, assigned reviewers, nominated migration providers and people contacting ExitBond. ExitBond is the product name, not a confirmed legal entity. The operator’s legal identity, privacy contact and applicable jurisdictions must be confirmed before this notice is published as an effective policy. The allocation of controller and processor responsibilities for customer content also requires an approved data-processing agreement.',
      },
      {
        heading: 'Account and organization information',
        body: 'Account handling uses identity-provider identifiers, verified email, organization membership, permissions and authentication records. Sessions record authentication time, MFA status and a limited browser user-agent value. Invitations, membership changes and security-sensitive actions create operational or audit records. Authentication secrets are not requested through the public contact form.',
      },
      {
        heading: 'Knowledge-base recovery content',
        body: 'A configured recovery workflow processes the BookStack objects selected for a protected account: supported books, chapters, pages, images, attachments, relationships, source metadata and available access information. Export manifests and recovery reports record hashes, scope, observations, errors and exclusions. A source credential’s visibility is not proof that every source object was captured. These records support recovery and access checks, not advertising or document-content analytics.',
      },
      {
        heading: 'Storage, keys and access',
        body: 'The customer-storage integration is designed for customer-owned S3 buckets and KMS keys with temporary, scoped roles. Authorized export or recovery jobs may process plaintext; this is not a zero-knowledge service. Customer-held encrypted copies require the customer’s usable keys. Customer administration, independent recovery material and least-privilege access must be established before a live connection is approved. Real-provider verification remains a release requirement.',
      },
      {
        heading: 'Claims, support and billing records',
        body: 'Claims and migration cases can include submitted evidence, provenance, review decisions and access grants. Evidence is a submission to assess, not an automatically accepted fact. The public contact form stores your email, subject and message as a support case. A saved reference does not confirm email delivery or a monitored response. Please omit document contents, passwords, private keys and recovery credentials. Subscription billing references are separate from reserve deposits and claim payouts.',
      },
      {
        heading: 'Recipients and service providers',
        body: 'Information is available only within the applicable organization, agreement or case permissions. Assigned reviewers and customer-authorized migration providers need separate, limited access; wallet ownership alone does not grant access to recovery content. Configured identity, hosting, storage, billing and notification services may process relevant information. The live processor list, hosting regions, transfer safeguards and contractual arrangements must be confirmed before production use; integration code is not evidence that a provider has been activated.',
      },
      {
        heading: 'Public records and optional disclosure',
        body: 'Public blockchain transactions may expose wallet addresses, amounts, timestamps and contract events. Network records cannot be deleted by ExitBond. Do not put private document contents, confidential URLs or personal information into public transaction data. Any public protection page requires the applicable visibility and consent controls; a public report commitment does not prove source completeness or a business failure.',
      },
      {
        heading: 'Retention, deletion and offboarding',
        body: 'Retention must account for service purpose, active agreements, unresolved claims, security investigations, accepted storage retention and applicable legal duties. Exact record schedules still require operator approval. The application can record export, deletion-review and offboarding requests; recording a request is not proof it has been fulfilled. Customer-controlled artifacts, legal holds, immutable-storage periods and public ledger history may limit what ExitBond can delete. Closing an account must not silently erase established financial obligations.',
      },
      {
        heading: 'Requests, choices and changes',
        body: 'Use the contact form with “Privacy request” in the subject, or the available authenticated organization privacy controls. Requesters must be verified before private data is disclosed or access changes are made. Applicable access, correction, deletion, objection and complaint rights, lawful bases and response procedures depend on the confirmed operating jurisdictions and require review. Appearance settings can be changed locally at any time. Material changes to this notice need publication and notice procedures before live operation.',
      },
    ],
  },
  terms: {
    title: 'Service terms',
    draft: true,
    intro:
      'The service boundaries and responsibilities for scoped knowledge-base continuity, customer-owned recovery and funded settlement.',
    sections: [
      {
        heading: 'Status and contracting parties',
        body: 'These product-specific terms are prepared for business review and are not an offer of live protection. The contracting entity, eligible jurisdictions, commercial order form and professional approvals have not been confirmed. Browsing this page does not activate coverage, sign an agreement or authorize any wallet action.',
      },
      {
        heading: 'Accounts and authority',
        body: 'Vendors and customers remain separate organizations. Users must have authority for the organization and action they represent, keep access credentials confidential and report suspected compromise. A person’s organization role, identity login and wallet ownership are separate permissions. Invitations or possession of a wallet do not provide unrestricted access to another organization’s information.',
      },
      {
        heading: 'Defined recovery service',
        body: 'The first-release scope is read-only recovery of supported BookStack content. Each agreement identifies the protected account, included objects, exclusions, access mapping, export and test schedules, validity, deadlines and recovery profile. Recreating the source editing engine, arbitrary automations, unsupported revisions or unsupported SaaS products is outside that scope. Source permissions and changes during export may limit completeness; manifests and reports must disclose these limitations.',
      },
      {
        heading: 'Acceptance and changes',
        body: 'Authorized signatories must accept the same version of the agreement before funded protection can activate. Terms include the reserve cap, asset, network, beneficiary, payout rules, reviewers, migration scope and termination conditions. Amendments require a new accepted version and must not retroactively weaken an existing claim, reduce committed reserves or silently redirect a beneficiary. A digest or signature records an authorization; it does not by itself establish legal enforceability.',
      },
      {
        heading: 'Customer storage and recovery responsibilities',
        body: 'Customers retain administration of their storage and keys and must keep independent recovery instructions and usable key material. Loss of all usable decryption keys can make encrypted data unrecoverable; no undisclosed recovery backdoor is offered. Customers should rehearse recovery with their own artifacts and review both permitted and denied access. Revoking ExitBond’s storage access can prevent future exports or platform-run tests but must not be represented as deleting existing customer-held copies.',
      },
      {
        heading: 'Funding and settlement',
        body: 'The financial design uses an agreement-specific native USDC allocation on Base. An API-created draft, wallet connection, token approval or submitted transaction is not finalized funding. Protection requires accepted terms and the sufficient finalized allocation specified by the agreement. Transactions require separate wallet authorization. Settlement remains dependent on the network, token contract and agreed adjudication arrangement; network outages, token restrictions and recipient transfer failures can delay it.',
      },
      {
        heading: 'Claims, decisions and migration',
        body: 'Claims follow the agreement’s eligibility, notice, cure, challenge, appeal and claim-tail periods. One failed health observation is not a payout decision. Customers must preserve evidence and observe applicable notice deadlines, including direct contract notice where available. An approved decision is not a paid claim until settlement finality is established. Migration access requires customer authorization, a defined scope and expiry; a provider cannot approve its own invoice or exceed the approved budget.',
      },
      {
        heading: 'Subscription charges',
        body: 'Platform subscription fees, taxes and any permitted fee refunds belong to the approved commercial order and billing policy. Stripe integration is for platform fees, not reserve deposits or claim payouts. No price, tax treatment, proration rule or refund entitlement is created by this page. Delinquency or cancellation may restrict new purchases under approved terms, but must not silently confiscate reserves, destroy customer-owned artifacts or remove existing claim rights.',
      },
      {
        heading: 'Limits, suspension and termination',
        body: 'Recovery depends on supported content, proven permissions, available artifacts and usable keys. No insurance, unconditional recovery or automatic payout guarantee is offered. A failed export must be shown as degraded recovery health, not as cancellation of established financial obligations. Suspension, expiration and offboarding must follow the accepted agreement, preserve unresolved claims and permitted claim tails, and revoke access without destroying customer-controlled recovery assets.',
      },
      {
        heading: 'Matters requiring approval before live use',
        body: 'Governing law, dispute venue, liability allocation, any warranty exclusions, service levels, tax treatment and jurisdiction-specific custody, payment, stablecoin or insurance treatment must be settled by the actual business and qualified advisers. This page supplies no invented liability cap, mandatory arbitration clause or regulatory approval. Live onboarding and real-money activation remain blocked until the required agreements, provider eligibility, security review and human release approvals are recorded.',
      },
    ],
  },
  'acceptable-use': {
    title: 'Acceptable use',
    draft: true,
    intro:
      'Use ExitBond only for authorized continuity work, truthful evidence and properly approved financial actions.',
    sections: [
      {
        heading: 'Connect only authorized content and infrastructure',
        body: 'Only connect BookStack instances, protected accounts, storage buckets, keys and wallets you are authorized to use. Respect source visibility, intellectual-property rights and customer access restrictions. Do not use a broadly privileged source credential to include another customer’s information in an export. Unsupported objects or unmapped permissions must not be made public to force a recovery test to pass.',
      },
      {
        heading: 'Protect accounts and customer data',
        body: 'Do not impersonate another organization, bypass MFA or revocation, obtain another tenant’s exports, or misuse reviewer, support or migration-provider grants. Do not share credentials through support messages, public transaction data or webhooks. Customer-approved access must stay within its purpose and end when the grant expires or is revoked.',
      },
      {
        heading: 'Submit accurate evidence and authorized payments',
        body: 'Do not forge notices, alter provenance, conceal material exclusions, file deliberately duplicate claims or misrepresent migration delivery. Do not redirect beneficiaries, attempt unauthorized withdrawals, evade claim encumbrance or approve your own provider invoice. Submitted evidence remains subject to review, challenge and appeal; a document hash alone does not establish its truth.',
      },
      {
        heading: 'Do not compromise the service',
        body: 'Do not upload malware, executable source scripts, archive bombs or intentionally harmful content; probe unrelated private networks through connector or webhook URLs; exhaust resources; or bypass quotas and rate limits. Security testing requires authorization and an agreed scope. A public vulnerability-reporting page is not permission to access other customers’ data or test against live financial assets.',
      },
      {
        heading: 'Report concerns safely',
        body: 'Use the contact form with an existing case reference when available. For a security concern, use “Security report” and describe the affected component and reproducible impact without including secrets or other customers’ content. Saving a case does not establish a monitored response time, approved bounty or legal safe-harbor program.',
      },
      {
        heading: 'Review and proportionate restrictions',
        body: 'Abuse indicators require investigation rather than automatic assumptions of wrongdoing. Any restriction should be limited to the affected risk, recorded and subject to an appropriate review or appeal path. Restrictions on new access or enrollment must not silently erase funded obligations, unresolved claims or customer ownership of independent artifacts. Live enforcement procedures and contact ownership require approval before this policy takes effect.',
      },
    ],
  },
  cookies: {
    title: 'Cookies and local storage',
    draft: true,
    intro:
      'The current application uses authentication cookies and a local appearance preference. Advertising and session-replay trackers are not configured in this interface.',
    sections: [
      {
        heading: 'Application session: eb_session',
        body: 'The API uses an HttpOnly, SameSite=Lax session cookie named eb_session, with a maximum age of eight hours. It is Secure outside explicit local development. Server-side expiry and revocation also apply, so keeping the cookie does not preserve a revoked session. Logout revokes the session and clears the cookie. This cookie supports authenticated access; it is not an advertising identifier.',
      },
      {
        heading: 'Temporary sign-in state',
        body: 'The OIDC form-post flow uses __Host-eb_oidc_post outside local mode, or eb_oidc_post_local in local development, with a ten-minute maximum age. The nonlocal cookie is HttpOnly, Secure and SameSite=None to support the cross-site sign-in response. Sign-in also validates state, nonce and PKCE. The identity provider manages its own session cookies; its deployed configuration and notice must be reviewed separately rather than treating this list as a complete inventory of hosted-provider cookies.',
      },
      {
        heading: 'Appearance: exitbond:appearance',
        body: 'Your browser stores light, dark or system under the local-storage key exitbond:appearance. This is a local visual preference, not an account credential or a backend setting. It has no application-set expiry and remains until you change it, clear site storage or your browser removes it. System follows your device’s color preference. Appearance controls continue to work for the current page when storage is unavailable.',
      },
      {
        heading: 'Hosted providers and optional tracking',
        body: 'Identity, billing and wallet interfaces may have storage controlled by the provider or wallet you choose to open. Their actual deployed notices must be supplied before live use. No advertising or session replay is enabled by this policy. Optional analytics or marketing storage would require a reviewed inventory and any applicable consent controls before activation; sensitive documents, keys and recovery credentials must not be captured.',
      },
      {
        heading: 'Managing storage',
        body: 'Use the appearance icon to switch between light and dark. Before an explicit choice, the site follows your device’s preference; previously saved system preferences are also respected. Browser settings can clear cookies and local storage; clearing essential authentication state may sign you out or interrupt an in-progress sign-in. Clearing local storage resets the saved appearance preference. Browser storage deletion does not delete organization records, support cases, recovery artifacts or public blockchain transactions. Use the contact form for a privacy request, without sending credentials.',
      },
    ],
  },
};
