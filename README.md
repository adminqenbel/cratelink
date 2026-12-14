# Crate Link

Crate Link shares files through expiring links and QR codes. A batch can produce individual links, a single downloadable ZIP, or a crate with separately downloadable files.

## Production architecture

Cloudflare Workers runs the existing Next.js App Router via OpenNext. Supabase Postgres stores upload metadata, quota reservations, access and expiry rules, and abuse counters. A private R2 Standard bucket stores uploaded bytes. The browser transfers bytes directly to R2 with signed requests. Uploads reserve capacity before signing, bind the expected size and attachment headers to the signed request, and confirm the actual size before activation. Download requests validate the link and consume a download slot atomically before issuing a short-lived attachment URL.

All three Worker domains serve the app. New links and QR codes use `https://cratelink.qenbel.site`. The other two hosts also accept `/f/<token>` and use the same database. Browser history is local to each origin.

| Component | Configuration |
| --- | --- |
| GitHub | `adminqenbel/cratelink` |
| Cloudflare Worker | `cratelink` |
| Worker custom domains | `cratelink.qenbel.site`, `droplink.qenbel.site`, `filelink.qenbel.site` |
| Private R2 bucket | `cratelink-files` |
| Supabase | [CrateLink project, Mumbai](https://supabase.com/dashboard/project/xcqjbasuwoqjzscvbhkw) |

The new Supabase project starts with an empty schema. Existing transfers remain in the original deployment and storage. Keeping old links on an old hostname or moving them to the new app requires a separate cutover and coordinated migration of rows and objects. For a development deployment that still uses Supabase Storage, the app recognizes existing `temp/` and `perm/` paths and sends new uploads to the private `droplink` bucket when R2 is unconfigured.

## Local development

Use Node.js 24. Run `npm ci`, copy `.env.example` to `.env.local`, and configure a development Supabase project. Apply every migration under `supabase/migrations` to that project. For a local workflow with Supabase Storage, keep the R2 settings empty and create a private bucket named `droplink`. Start Next.js with `npm run dev`. `npm test` runs unit tests by default. The database integration suites run when their environment variables are provided. The original storage lifecycle suite also needs the private Supabase bucket and `NEXT_PUBLIC_SUPABASE_URL` in its test environment.

## Cloudflare release

1. Publish the reviewed branch to `adminqenbel/cratelink` and use `main` as the Cloudflare Workers Builds production branch. Give Cloudflare's GitHub app access to this repository when linking the Worker. Its build command is `npm run cf:build` and its deploy command is `npm run cf:deploy`. The same commands can run locally after `npx wrangler login`.
2. On the Cloudflare account that owns `qenbel.site`, create the Standard bucket and apply its three-origin CORS policy. Keep public access and bucket custom domains disabled.

   ```sh
   npx wrangler r2 bucket create cratelink-files
   npx wrangler r2 bucket cors set cratelink-files --file cloudflare/r2-cors.json
   ```

3. In R2, create an Object Read & Write API token scoped to `cratelink-files`. Add the Cloudflare account ID, S3 access key ID, and S3 secret as `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, and `R2_SECRET_ACCESS_KEY`. Add the new project's server-only key as `SUPABASE_SERVICE_ROLE_KEY`, and a generated 32-byte secret as `CRON_SECRET`. Set `ADMIN_TOTP_SECRET` only if the operator needs the existing admin workflow. Store these as encrypted Worker secrets. `npx wrangler secret bulk` accepts an ignored local file or stdin. Worker secrets are runtime values. [R2 API tokens](https://developers.cloudflare.com/r2/api/tokens/) · [Workers secrets](https://developers.cloudflare.com/workers/configuration/secrets/)
4. Build with `npm run cf:build`, then deploy with `npm run cf:deploy`. These scripts strip embedded dotenv values from OpenNext's generated Worker so it only uses runtime configuration. Wrangler attaches the three custom domains and a ten-minute cleanup trigger. Check the Cloudflare dashboard for active TLS on all three domains. The configuration disables public `workers.dev` and version preview URLs.
5. Verify each hostname loads and its upload sends bytes to R2. Upload a disposable file with a one-download limit and open its share URL on a second hostname. Check the downloaded bytes match, a second download is rejected, the R2 URL requires authorization, and the cleanup trigger removes the expired object. Repeat with two files in a crate and with the browser ZIP option.

The application quota is 8 GB and includes pending reservations. Signed PUTs expire after 30 minutes. A download URL expires after 60 seconds and can be reused within that window. The cleanup job protects newly issued downloads from immediate deletion and claims rows before removing objects. Keep physical deletion with the database-driven cleanup job since temporary and permanent files share the same bucket.

See [the security review](security_best_practices_report.md) and [the original architecture notes](ARCHITECTURE.md).
