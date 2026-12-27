# Finite customer-side drill automation (034 in validation)

This tool serves a separately approved finite standing authority. It is not the independent recovery reader. It requires the platform API, and does not alter financial obligations, claim deadlines or report freshness. Production migration 034 and real Fargate acceptance are not yet released.

## Consent and keys

The customer owner must use fresh MFA to approve exact accepted terms, the existing durable first-due anchor and cadence, first/last due slots, expiry (at most 30 days), at most 100 slots, resource profile and transport budgets. The scheduled slot count is distinct from the maximum-run ceiling. There is no automatic renewal or catch-up burst. Missed/failed slots consume their finite slot and remain visible obligations.

The distinct drill recipient must already have been explicitly accepted before a new export is encrypted. A previously encrypted customer-only snapshot cannot acquire a recipient afterward. The original customer-held independent recovery key never enters this tool or the platform. The customer supplies only the distinct drill identity to their own daemon. The daemon wraps it separately for each exact snapshot/grant using the pinned RSA-4096 public key (OAEP-SHA256, empty label); the raw identity stays local. Wrapping ciphertext alone is not authorization.

Download the configuration **before** registering the newly generated automation credential. The browser sends only its hash and public prefix. Preserve the same credential, body and idempotency key across an uncertain registration response; do not silently generate a second credential. Configuration reload returns only the exact approved public wrapping key, never a credential/private identity. A missing historical key fails closed rather than substituting a rotated key. If the retained credential is lost, explicitly revoke/rotate it with fresh owner MFA.

## Run on the customer's machine

Verify `distribution.json` against the artifact digest obtained through an authenticated release channel. Copy the distribution outside the repository; no package installation is required. Use patched Node.js 24.21.0 or a separately verified compatible patched runtime.

```
node standing-automation.mjs once /protected/customer-config.json /protected/standing-state
node standing-automation.mjs watch /protected/customer-config.json /protected/standing-state
```

The configuration has format `exitbond-standing-automation-v1`, authority ID, exact HTTPS API origin, dedicated credential, immutable consent/digest, pinned wrapping key and local distinct `identityPath`. The relative identity path is resolved beside the config. Never put private identity text or credentials in command arguments, logs, URLs or environment variables. Protect the directory and config/identity files: Unix modes 0700 and 0600 are enforced; **Windows ACL isolation is the customer's responsibility and is not proved by mode bits**. The tool rejects symbolic links/nonregular or oversized configuration files. The process logs only outcome codes and public IDs, not payloads or keys.

Run one daemon per state directory. A file lock prevents concurrent local processing; after a crash, review the recorded PID and pending envelope before manually retiring a stale lock. Never discard pending state solely because a response was lost. The tool records the exact randomized wrapped envelope before submission and reuses it on retry, including after a safely renewed expired lease. It backs off failed dependencies and does not auto-renew authority.

## Resource and accounting boundaries

The current admission profile limits encrypted and logical content separately to 128 MiB, a single object to 16 MiB, manifest plaintext to 1 MiB, 2,001 encrypted files / 2,000 objects, 10,000 report tests and a 768 KiB report. Decryption is sequential. Baseline snapshot size is historical exporter evidence, **not a guarantee that future content will fit**. Every future selected snapshot and execution is reassessed; oversize content fails/degrades the drill without discarding required objects or replacing the last verified result. Broader initial agreement-enrollment capacity admission remains separate incomplete work.

Each run reserves 256 MiB–2 GiB of **conservative authenticated application-JSON transport**, including request JSON and the greater of a successful response or the fixed denial envelope, with at most 20,000 authorization checks. This is not ciphertext size or wire bytes: base64, protocol JSON and retries count; HTTP/TLS overhead is not measured. The full due-slot reservation must fit consent before enrollment. Unknown task launch/completion retains its reservation; cancellation or a StopTask acknowledgement alone cannot refund it. Observed actual terminal outcome reconciles served bytes, but never restores a consumed slot.

Pausing/revoking stops new authority and fences pending grants/jobs. Resume needs new MFA, preserves immutable expiry/bindings/counters, and permits only future original slots. Approving-owner membership loss revokes access. Already processed plaintext cannot be recalled. Operational per-slot deadlines do not redefine contract claim deadlines or report expiry.

## Verification status

Native Windows age runs and controlled broker measurements are local resource evidence, not OS/container isolation. Real ECS identity binding, private broker ingress, task mounts, memory, read-only root and egress remain staging gates. AWS's January 6, 2026 launch announcement says Fargate Linux supports tmpfs, while the developer guide retrieved September 21 still contains contradictory text: only an actual approved RegisterTaskDefinition/RunTask and mount-behavior test resolves the deployment gate. No cloud task was launched for the local tests.
