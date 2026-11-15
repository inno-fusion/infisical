# Modified standalone release maintenance

This fork ships a source-built Linux ARM64 standalone image to
`ghcr.io/inno-fusion/infisical`. Release publication does not authorize a production
deployment, data migration, credential change or restart.

## Replay the complete modification range

The v0.167.10 upstream baseline is
`b2b2771501a70d964c1ce28a69f7099d138648dd`. On the next update, enumerate the entire
custom range from that baseline through the current `cherry` tip; do not replay
only its newest authorization fix. Resolve conflicts against the new target's
schemas and architecture instead of restoring obsolete upstream code.

```sh
git log --reverse --format='%H %s' \
  b2b2771501a70d964c1ce28a69f7099d138648dd..origin/cherry
```

Preserve these independent intents:

- Explicit `ENTERPRISE_BYPASS` configuration, complete current feature schema,
  unlimited numeric quotas and offline licensing. Disable remote entitlement
  refresh, license-client usage reporting and live billing hooks under bypass.
- No default vendor product analytics: backend/frontend PostHog, Loops, Intercom,
  activation experiments, Datadog and OpenTelemetry remain inactive under bypass.
  Retain authentication, authorization, audit logs and operator feature switches.
- Exact dependency-security corrections and request-validation budgets. Compare
  upstream/fork/target locks, retain compatible fixes and the seven-day package
  release-age policy. Never run a blind audit fix, force a Zod major override or
  claim the dependency graph is advisory-free.
- Source-built standalone frontend/backend, numeric runtime UID 1001, correct
  architecture-specific FreeTDS driver, Oracle libraries and PQC OpenSSL. The
  v0.167.10 standalone image intentionally has no Go sidecar.
- Primary-storage additional-privilege resolution for every authorization request.
  Keep actor/project/type/organization checks and folder-grant boundaries intact.
- Fresh authorization before conditional secret-read 304 responses. Bind ETag
  lookup to the current effective permission rules, not only a TTL-cached database
  fingerprint. A surviving unrelated grant must not preserve a revoked scope's
  ETag or data cache.
- The PostgreSQL cancel-request test binds 127.0.0.1, matching the actual gateway;
  do not change production DNS selection or add sleeps to mask fixture failures.
- Existing 0xMetaLabs branding and bundled upstream/fork/enterprise license notices.

## Build frozen inputs

The current target uses Node 26.12.1, Infisical CLI 0.45.4, Oracle Instant Client
23.26 and PQC OpenSSL 3.5.9. These are target-specific: re-read the next upstream
Dockerfile and `build-versions.env`, rather than carrying the numbers forward.

Commit and review all intended inputs first. Archive that exact clean revision to
a new directory under the configured scratch root so ignored files, credentials,
old bundles and host dependencies cannot enter the context.

```sh
set -eu
test -z "$(git status --porcelain)"
revision=$(git rev-parse HEAD)
source_dir=$(mktemp -d "${TMPDIR:?}/infisical-release.XXXXXX")
git archive "$revision" | tar -xf - -C "$source_dir"
docker build --platform linux/arm64 --progress=plain \
  --build-arg INFISICAL_PLATFORM_VERSION=0.167.10 \
  --build-arg DD_GIT_REPOSITORY_URL=https://github.com/inno-fusion/infisical \
  --build-arg DD_GIT_COMMIT_SHA="$revision" \
  --build-arg POSTHOG_API_KEY= \
  --build-arg POSTHOG_HOST= \
  --build-arg INTERCOM_ID= \
  -t ghcr.io/inno-fusion/infisical:v0.167.10-candidate \
  -f "$source_dir/Dockerfile.standalone-infisical" "$source_dir"
```

Never publish a candidate whose source changed after its build. Record immutable
image ID, revision/version labels, architecture, default UID, dependency-lock
hashes and installed native/security dependencies. Test-image dependencies must
hash-match the frozen source; mounting current source into an old builder does
not update installed packages.

## Required qualification

Keep routine updates bounded to replayed modification intent, target-version
compatibility and these established checks. The extra approval/migration probes
below record the already-developed v0.167.10 qualification procedure; do not turn
every later update into fresh harness development or a whole-product audit.
Report serious pre-existing findings separately and agree material extra scope.

Run backend typecheck, type-aware lint/format, the complete Linux unit suite, and
frontend typecheck/lint/tests. Keep original failures and skipped cases visible.
Use the durable isolated release harness documented at
`~/.hermes/release-evidence/infisical/v0.167.10/scripts/README.md`; its raw fixtures,
backups and logs contain disposable secrets and are not public release assets.

The exact candidate must pass:

- Non-root native module, CLI, FreeTDS-load, Oracle-library and PQC checks.
- Real fresh signup/login/org selection, current/versioned secret decryption,
  machine identity authentication, low-privilege denials and unchanged readback.
- Nonempty immutable v0.166.5 upgrade rehearsal: stopped-writer backup, separate
  restore/fresh Redis, exact eligible policy/request/reviewer/grant/staged-ciphertext
  mappings, old credentials, migration/index checks and restart preservation.
- Warm denied-cache approval and warm allowed-cache revocation, with the very next
  independent HTTP request enforcing the change. No sleeps or cache clearing.
- Real conditional 200/ETag then authorized 304; revoke one of two active scopes
  and require an empty result or authorization denial, never stale 304 or data;
  revoke all access and require 403. Permission lookup failures cannot become 304.
- Exact self-review and ineligible-reviewer HTTP400 reasons with unchanged request
  history; unrelated errors do not count as successful authorization denials.
- Anonymous/malformed/authenticated validation-budget HTTP regressions without
  user/auth-method mutation or oversized error responses.
- Desktop/mobile authenticated UI, first-time onboarding, offline enterprise
  billing and personal settings, with interception installed before navigation.
  Fail on attempted external requests, page exceptions and unexpected API errors;
  preserve first-run failures even when a later post-onboarding repeat passes.

Upstream migration `20261105120000_agent-vault-first-project` intentionally marks
the newest live Agent Vault per organization and renames only its default name to
`My first project`. Assert exact selected IDs and complete before/after rows;
never drop project names from fingerprints to bypass this change.

The immutable v0.166.5 baseline has a documented stale-grant cache defect. An
old-image-only diagnostic allowance must remain pinned to that exact image and
record immediate enforcement as failed. It must never apply to a candidate.

## Publication and handoff

Preserve the existing public package visibility and repository association.
Do not apply Fleet's separate private-publication policy here. Repository Actions
are disabled; do not silently enable inherited vendor publishing workflows.

Only after all final-image gates pass, push the explicit version branch and
version/latest image tags. Read the remote manifests/configs back and verify their
hashes, exact source labels, ARM64 architecture, UID1001 and privacy defaults.
Move `cherry` using a lease against its previously verified SHA, then read back
both source refs. Never overwrite the default branch or the upstream release tag.

Update the release manifest and durable evidence with actual commit, manifest
and config digests. Distinguish release publication from production deployment.
Clean only exact-label-owned disposable containers/networks after browser checks;
never run global Docker prune. Record limitations for external SMTP/OAuth/HSM,
remote databases, third-party integrations and residual package advisories.
