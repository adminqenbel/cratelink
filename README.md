# File Link by Qenbel

File Link shares files through expiring links and QR codes. A batch can produce individual links, a single downloadable ZIP, or a crate with separately downloadable files.

After uploading, choose **Share with a code** for a device that cannot scan a QR. A four-character code lasts up to 10 minutes. A six-character code lasts up to 24 hours. Both stop when the original transfer expires. The recipient enters the code under **Receive** on any app hostname. A code opens the transfer once, and the opened transfer shares the original download limit.

## Production architecture

Cloudflare Workers runs the Next.js App Router via OpenNext. Supabase Postgres holds upload metadata, and a private Supabase Storage bucket holds the file bytes. Transfers go directly between the browser and Supabase via signed URLs. Pending uploads reserve up to the bucket's 50 MB file ceiling. Confirmation verifies the stored size and requires a clean malware and format scan before activating the link. A download request consumes its slot atomically before issuing a short-lived attachment URL.

All three Worker domains serve the app. New links and QR codes use `https://filelink.qenbel.site`. The other two hosts also accept `/f/<token>` and use the same database. Browser history is local to each origin.

| Component | Configuration |
| --- | --- |
| GitHub | `adminqenbel/cratelink` |
| Cloudflare Worker | `cratelink` |
| Worker custom domains | `cratelink.qenbel.site`, `droplink.qenbel.site`, `filelink.qenbel.site` |
| Private Supabase Storage bucket | `droplink` |
| Supabase | [CrateLink project, Mumbai](https://supabase.com/dashboard/project/xcqjbasuwoqjzscvbhkw) |

Existing transfers remain in the original deployment and Supabase project. Moving them to the new app requires a coordinated migration of their rows and objects.

## Local development

Use Node.js 24. Run `npm ci`, copy `.env.example` to `.env.local`, and configure a development Supabase project. Apply `supabase/migrations` and create a private bucket named `droplink`. Set its maximum file size to 50,000,000 bytes and allow `application/octet-stream`. Start the scanner and then Next.js with `npm run dev`. `npm test` runs unit tests by default. Supply `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` in the test environment for live database and storage tests.

## Malware scanner

Build the scanner from the repository root with `docker build -f scanner/Dockerfile -t filelink-scanner .`. Allocate at least 3 GiB of RAM, with 4 GiB recommended for signature updates. Pass `MALWARE_SCANNER_TOKEN` and `SCAN_STORAGE_ORIGIN` through environment secrets. The storage origin must be the HTTPS origin of the Supabase project. Set `SCAN_STORAGE_BUCKET` only if it differs from `droplink`.

Run the container on a loopback port for local development. For production, place its port 8080 behind HTTPS and configure the Worker secrets `MALWARE_SCANNER_URL` with the `/scan` URL and `MALWARE_SCANNER_TOKEN` with the matching random token. `/health` returns 200 once ClamAV has loaded current signatures. Apply migration `0011_file_scanning.sql` and verify the scanner is healthy before deploying the Worker.

The browser checks file signatures for quick feedback. The scanner rechecks the full stored object, including ZIP contents. ZIPs containing nested ZIPs, encrypted files, or unknown formats are rejected. Standard DOCX, XLSX, and PPTX are allowed. Macro-enabled files and Office documents with embedded objects are rejected. `lib/file-formats.json` lists supported file extensions. If the scanner is unavailable, the upload stays private and its sharing timer waits for a clean result.

## Cloudflare release

1. Publish the reviewed branch to `adminqenbel/cratelink` and use `main` as the Cloudflare Workers Builds production branch. Give Cloudflare's GitHub app access to this repository when linking the Worker. Its build command is `npm run cf:build` and its deploy command is `npm run cf:deploy`. The same commands can run locally after `npx wrangler login`.
2. Apply the Supabase migrations and verify that the `droplink` bucket is private with the restrictions described above.
3. Set `SUPABASE_SERVICE_ROLE_KEY` to the new project's server-only key and generate separate 32-byte values for `CRON_SECRET` and `SHARE_CODE_SECRET`. Set `ADMIN_TOTP_SECRET` only if the operator needs admin actions. Store these as encrypted Worker secrets. [Workers secrets](https://developers.cloudflare.com/workers/configuration/secrets/)
4. Build with `npm run cf:build`, then deploy with `npm run cf:deploy`. These scripts strip embedded dotenv values from OpenNext's generated Worker. Wrangler attaches the three custom domains and a ten-minute cleanup trigger. Check the Cloudflare dashboard for active TLS on all three domains. The configuration disables public `workers.dev` and version preview URLs.
5. Upload a disposable file with a one-download limit on each hostname and open its share URL on another hostname. Verify the attachment bytes, the one-download limit, and the denial of unsigned access to the object.

To restore an existing admin authenticator on a replacement Worker, set its encrypted `ADMIN_TOTP_SECRET` to the same Base32 enrollment key. The existing authenticator entry uses six-digit codes on 30-second steps. Update both sides only when intentionally rotating the key.

The app has a 900 MB storage budget and a 50 MB per-file cap. A signed upload URL lasts two hours. Deletion waits three hours after reservation so an upload URL cannot recreate a cleaned-up object. A download URL expires after 60 seconds and can be reused within that window. The cleanup job protects recently issued downloads and claims rows before removing objects.

See [the security review](security_best_practices_report.md) and [the original architecture notes](ARCHITECTURE.md).
