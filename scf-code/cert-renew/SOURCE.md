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
| EdgeOne zone reads and `ModifyHostsCertificate` on `zone-3kplfkbflnd6` | AssumeRole into 磷. The `CertId` is the one returned by the 磷 `UploadCertificate` below, or a `CertId` already read from that EdgeOne zone. |
| SSL `UploadCertificate` for EdgeOne | AssumeRole into 磷. Bind uses `Response.CertificateId` from that call only. |
| SSL `Describe*` and the 易点 `UploadCertificate` used for `api.demox.site` | 易点 execution role |
| SCF `GetCustomDomain` / `UpdateCustomDomain` | 易点 execution role, 易点 `CertificateId` only |

- Role ARN: `qcs::cam::uin/100021031865:roleName/demox-cert-dns-eo-role`
- `DurationSeconds`: `7200`
- `RoleSessionName`: `demox-cert-renew`
- No session `Policy` is sent. The 磷 role policy is the boundary.
- AssumeRole is called only when `SCF_FUNCTIONNAME` is `demox-cert-renew`. `demox-function-api` (磷 `monthly-renew`) and the user pool keep signing every call with their execution role. Do not add this AssumeRole to the runtime role.
- Temporary keys stay in memory for that invocation. They are not written to `process.env`, logs, or this repo.

## 2026-12-04 磷 SSL upload before EdgeOne bind

云帆 · 架构 added `ssl:UploadCertificate` on 磷 role `demox-cert-dns-eo-role` at 2026-12-04 09:36:52 Asia/Shanghai. That change did not stop 磷 `monthly-renew`, did not enable or edit the 易点 cert-renew timer, and did not upload or bind a certificate. Upload and EdgeOne bind through this path are still unverified; do not describe them as proven in production.

The 易点 function still uploads to 易点 SSL when `api.demox.site` needs an 易点 `CertificateId`. Before `ModifyHostsCertificate`, it uploads the same material with the 磷 AssumeRole credentials and binds EdgeOne with the `CertificateId` returned by that 磷 call. A failed or empty 磷 upload does not fall back to the 易点 id. CertIds already on EdgeOne stay on EdgeOne; CertIds from the 易点 SSL list stay on the SCF custom domain.

The 磷 credential may read and write DNSPod records, query and swap certificates on zone `zone-3kplfkbflnd6`, and call `ssl:UploadCertificate`. It must not call `ssl:Describe*`, `DeleteCertificate`, or `DeployCertificate`. This code does not list 磷 certificates or read their domain, expiry, or tags. Reuse of a 磷 id is limited to ids already present on an EdgeOne host. A hostname of `*.demox.site` is not treated as covering `demox.site`, because that would require the certificate SANs. A 磷 upload that succeeded but was not bound is not looked up later; the next issue uploads again with `Repeatable: true`. The permission added on 2026-12-04 is `ssl:UploadCertificate` only, so that Describe lookup is not implemented.

Merging or publishing this function still needs 云帆's IAM and runtime review. This file does not publish the function, move its alias, or change any timer. The in-process 磷 `monthly-renew` path does not AssumeRole and still uses one certificate id.
