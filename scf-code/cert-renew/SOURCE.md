# cert-renew source provenance

This package is the missing live `demox-cert-renew` source, recovered on 2026-08-31 from namespace `demox`, qualifier `$LATEST`.

| Artifact | SHA-256 |
| --- | --- |
| Live zip from `GetFunctionAddress` | `25ec75b12f4295604c9c376e7b4d313829a59d3ea315d4ff080455d54812d37d` |
| Live `index.js` from that zip / `GetFunction(ShowCode=TRUE)` | `b98245fb3cbc4e7397f6bdb62a5cc3e717712c7f767646619f01b04c0114fe8b` |
| Live `acme-client` declared range | `^5.4.0` (locked here to `5.4.0`) |

The checked-in `index.js` is **not** a byte-for-byte copy of live `$LATEST`. It is a testable refactor of that source:

- same Let's Encrypt DNS-01 → Tencent SSL → EdgeOne bind flow;
- same default domain, SAN, threshold, zone, and credential environment names;
- APIs and ACME client are injectable so unit tests can prove “not due” exits without writes;
- HTTP error text no longer includes the Tencent Cloud response body.

Do not treat this file as proof that production `demox-cert-renew` already runs the refactored copy. Production still serves the live hash above until a later, explicit function update.

## 2026-11-01 Domain.UnExist / account-moved API domain

- `readApiTarget` / `bindToScf` treat `Domain.UnExist` (and similar) as missing: WARN, no ALERT.
- Prefer `DEMOX_API_CUSTOM_DOMAIN` (SCF_ env prefix is rejected by Tencent SCF). Values `off`/`none`/empty disable SCF custom-domain bind.
- Live 磷 `demox-cert-job` production was published to version **2** with `DEMOX_API_CUSTOM_DOMAIN=off` the same day (EdgeOne renew stays on 磷; api.demox.site SCF domain is on 易点).

## 2026-12-01 易点 cross-account credential split

The 易点 SCF function `demox-cert-renew` (execution role `demox-cert-renew-role`) renews `demox.site` with two credential lanes. This file does not publish that function, move its alias, or change any timer.

| Call | Credentials |
| --- | --- |
| DNSPod DNS-01 (`CreateRecord` / `DeleteRecord`) on `demox.site` | AssumeRole into 磷 |
| EdgeOne zone reads and `ModifyHostsCertificate` on `zone-3kplfkbflnd6` | AssumeRole into 磷 |
| SSL `UploadCertificate` and SSL reads | 易点 execution role |
| SCF `GetCustomDomain` / `UpdateCustomDomain` | 易点 execution role |

- Role ARN: `qcs::cam::uin/100021031865:roleName/demox-cert-dns-eo-role`
- `DurationSeconds`: `7200`
- `RoleSessionName`: `demox-cert-renew`
- No session `Policy` is sent. The 磷 role policy is the boundary.
- AssumeRole is called only when `SCF_FUNCTIONNAME` is `demox-cert-renew`. `demox-function-api` (磷 `monthly-renew`) and the user pool keep signing every call with their execution role. Do not add this AssumeRole to the runtime role.
- Temporary keys stay in memory for that invocation. They are not written to `process.env`, logs, or this repo.
