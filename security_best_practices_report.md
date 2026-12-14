# Crate Link security review

The migration patches the Next.js and transitive dependency advisories found in the original checkout, restricts access to temporary uploads, and makes storage reservations and crate changes atomic. The production deployment uses a private Supabase Storage bucket.

## Critical

1. **Production dependencies.** The original `next@16.3.5` was affected by critical advisories. This checkout pins `16.5.1` and refreshes `source-map-js`. The production npm audit reported zero known vulnerabilities after the upgrade. [Manifest](package.json#L16) · [Next.js advisory](https://github.com/advisories/GHSA-673q-mjm6-r5xr)

## High

2. **Crate write permissions.** A recipient share token previously authorized changes to a crate. Uploads and finalization now require a second random capability. The database stores the hash, caps the group at 50 reservations, and accepts an authenticated finalization once. [Group minting](app/api/upload/group-token/route.ts) · [Database rules](supabase/migrations/0007_cloudflare_security.sql)
3. **Storage admission and integrity.** Concurrent upload initializations could exceed quota, and the previous confirm handler only checked for object existence. Postgres reserves the maximum a signed upload can consume, and the bucket enforces that limit. The upload URL permits one write while the object exists. Confirmation compares the stored size with the declared size before making the file available. [Reservation](supabase/migrations/0009_supabase_storage_reservations.sql) · [Storage signing](lib/storage.ts) · [Confirmation](app/api/upload/confirm/route.ts)
4. **Concurrent cleanup and delivery.** Cleanup could remove bytes after another request changed the row. The sweep now claims rows before deleting objects, leases failed work for retry, and allows recently issued download URLs a grace period. `HEAD` and browser prefetch do not spend a slot. [Cleanup leasing](supabase/migrations/0008_cleanup_lease.sql) · [Download handler](app/api/download/%5Btoken%5D/route.ts)
5. **Local credentials in Worker artifacts.** OpenNext embeds local dotenv values in its generated environment module. The release scripts empty that module after building and refuse to publish unsanitized output. The app reads production credentials from encrypted Worker bindings at runtime. [Cloudflare build and deploy script](scripts/cloudflare.mjs)

## Medium

6. **Abuse controls and browser headers.** Persistent request limits apply across the three hosts. The Worker reads Cloudflare's verified client IP and upload handlers bound JSON body size. Responses restrict framing, referrer sharing, indexing of share pages, and cache use. The CSP permits inline scripts for Next.js rendering and blob workers for ZIP compression. [Request limits](lib/request.ts) · [Headers](next.config.ts)
7. **Anonymous uploads and bearer links.** The service accepts arbitrary bytes without malware scanning. The bucket allows only generic binary content, and the app issues attachment URLs. Authorization to mint a download is counted atomically. A minted URL can be reused by its holder for up to 60 seconds. File metadata and uploader IP addresses remain in Supabase after file deletion under the app's existing retention practice. [Storage signing](lib/storage.ts) · [Privacy policy](app/privacy/page.tsx)

## Launch verification

Verify the bucket privacy, signed upload and download behavior, and TLS on the three custom domains before using the deployment. [Release steps](README.md#cloudflare-release)
