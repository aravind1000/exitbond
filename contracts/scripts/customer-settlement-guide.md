# Customer-held settlement escape package

Implementation and local simulation only until linked acceptance evidence says otherwise. Not external Base deployment, legal clearance or unconditional independence.

Before an outage, the customer owner uses recent MFA and downloads Private settlement kit from the agreement financial panel. This private/no-store attachment contains the canonical accepted agreement, original nonce/digest, on-chain terms/beneficiary/deadlines, party signatures, reviewed deployment identity, and private claim commitment openings. It contains no wallet private keys, document content or RPC API keys. If nextClaimOpeningCursor is non-null, download the next page using ?claimAfter=CURSOR and retain every page. Encrypt customer-held JSON and restrict access.

Separately retain customer-settlement.mjs, distribution.json, this README and a patched Node24 runtime. JavaScript dependencies are bundled: execution needs no repository, node_modules, package install, ExitBond API/login/database or source server. Compare the distribution SHA256 against an independently retained trusted copy; a self-supplied hash is not a code audit. This CLI emits unsigned transactions and never holds wallet keys or broadcasts.

Commands:

    node customer-settlement.mjs verify-kit private-kit.json https://YOUR_INDEPENDENT_RPC
    node customer-settlement.mjs inspect private-kit.json https://YOUR_INDEPENDENT_RPC
    node customer-settlement.mjs payout private-kit.json
    node customer-settlement.mjs refund private-kit.json
    node customer-settlement.mjs notice-new private-kit.json PRIVATE_OPENING.json EVIDENCE_SHA256 INCIDENT_UNIX_SECONDS

verify-kit recomputes SHA256 of sorted-key canonical accepted agreement, verifies its ABI tuple hash, checks the allowlisted chain/token/configuration, and compares every registered term at the customer RPC finalized block. The kit deliberately includes no working company endpoint. Existing rights require no new-registration approval flags. Legacy configuration files remain accepted for notice/payout/refund/inspect; lack of a new nonce-bound kit never erases contract rights.

notice-new creates a random claim ID and private32-byte salt and writes the opening to the explicitly named new file (exclusive creation, POSIX0600). It refuses overwrite. On Windows additionally use a customer-owned encrypted directory with reviewed ACLs: POSIX mode alone is not an ACL guarantee. Only public commitment/unsigned transaction and opening path are printed. Protect the opening so reviewers can later verify the evidence commitment.

New claim commitment = SHA256(private salt bytes || UTF8 JSON payload), fixed insertion-order fields. Notice v2 payload: {domain:"exitbond.claim.notice",version:2,termsDigest,claimId,evidenceDigests:[sorted hashes]}. Decision/challenge/appeal v2 payload: {domain:"exitbond.claim.ACTION",version:2,termsDigest,claimId,digest,amount}. Notice termsDigest is lowercase hex without0x; decision family uses the registered0x-prefixed digest. Representations are fixed, not interchangeable. Private evidence hashes are never directly published. LEGACY_V1 constructors remain byte-for-byte unchanged; existing commitments/signatures are never rewritten.

Coverage is [startsAt,endsAt). Incident/deadline timestamps use exact integer Unix seconds, never silently floored. Notice is timely at noticeDeadline inclusive but must actually be included. Refund eligibility is strictly later and unresolved claims/appeals remain encumbered. The named backup reviewer follows accepted timing; unavailability never automatically releases disputed funds. Both reviewers being unavailable may keep funds locked.

Inspect unsigned network, token, escrow, calldata, action, amount, fixed beneficiary and fees in your independently chosen wallet. Network outage, token freeze/blocklist and adjudication remain dependencies. An API response, receipt or old index record does not establish current finalized payment. Retain hashes and reconcile unknown/replacement outcomes without blind rebroadcast. Mainnet new enrollment/funding remains disabled pending genuine approval; this document authorizes no deployment or real transfer.
