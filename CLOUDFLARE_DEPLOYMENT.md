# Deploy Matchering on Cloudflare Containers

This deployment keeps the repository's existing Matchering Python package as
the audio-processing engine. FastAPI runs inside the Python container; the
Worker is the only public API and gates every endpoint with an API key.

## Cloudflare resources to configure

1. Enable Cloudflare Containers for the account and connect this repository to
   **Workers Builds**. Use the repository root as the build directory and
   `npx wrangler deploy` as the deploy command. The included `package.json`
   also provides `npm run deploy`.
2. Create the private R2 bucket referenced by `wrangler.jsonc`:

   ```sh
   npx wrangler r2 bucket create matchering-private-audio
   ```

   Do not enable public access for this bucket. The Worker accesses it through
   its `AUDIO_BUCKET` binding.
3. Add the Worker API key as a Cloudflare Worker secret. Generate a unique
   value locally and enter it at the prompt; do not commit it or put it in
   `wrangler.jsonc`:

   ```sh
   openssl rand -hex 32
   npx wrangler secret put API_KEY
   ```

   Set the same secret for the production Worker/Workers Builds environment.
4. The Cloudflare zone for `marketingcursor.com` must be active in the account.
   The `custom_domain` route in `wrangler.jsonc` attaches
   `mastering.marketingcursor.com` during deployment. If Cloudflare reports
   that the hostname is unavailable, first add/activate the zone and remove any
   conflicting DNS record or Worker route.
5. In Workers Builds, deploy the production branch after the resources above
   are ready. The first deploy creates the Worker, Durable Objects, and
   container image. Container availability and billing depend on the
   Cloudflare account's Containers access.

No R2 access key is needed: the Worker uses the private bucket binding.
Uploads and completed outputs remain in R2 until removed. Before accepting
customer audio, set an R2 lifecycle rule for the `uploads/` and `results/`
prefixes that matches your retention policy.

## API

All routes below require `Authorization: Bearer <API_KEY>` (or `X-API-Key`).
Upload raw WAV bytes, not a multipart form. Uploads are limited to 100 MiB each
and must contain a valid RIFF/RF64/RIFX WAV header.

### Upload target and reference

```sh
curl -X POST 'https://mastering.marketingcursor.com/v1/uploads?role=target' \
  -H "Authorization: Bearer $API_KEY" \
  -H 'Content-Type: audio/wav' \
  --data-binary @target.wav

curl -X POST 'https://mastering.marketingcursor.com/v1/uploads?role=reference' \
  -H "Authorization: Bearer $API_KEY" \
  -H 'Content-Type: audio/wav' \
  -H 'X-Reference-Authorization: I_OWN_OR_HAVE_PERMISSION' \
  --data-binary @reference.wav
```

Each response includes an `upload_id`. The reference header is an explicit
rights confirmation from the API client; it is not an independent legal
verification. Only upload reference recordings you own or are authorized to
use.

### Create a mastering job

```sh
curl -X POST 'https://mastering.marketingcursor.com/v1/jobs' \
  -H "Authorization: Bearer $API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{
    "target_upload_id": "TARGET_UPLOAD_ID",
    "reference_upload_id": "REFERENCE_UPLOAD_ID",
    "reference_authorized": true,
    "bit_depths": [16, 24]
  }'
```

The request returns `202 Accepted` and a job ID. `bit_depths` may contain
`16`, `24`, or both; it defaults to both.

### Check status, play previews, and download WAVs

```text
GET /v1/jobs/{job_id}
GET /v1/jobs/{job_id}/previews/target
GET /v1/jobs/{job_id}/previews/mastered
GET /v1/jobs/{job_id}/downloads/16
GET /v1/jobs/{job_id}/downloads/24
```

Poll the status URL from the job response until `state` is `completed` or
`failed`. Preview and download routes return real WAV files produced by
Matchering, and are unavailable until processing completes. All upload,
status, preview, and download requests require the API key.

## Local checks

```sh
npx tsc --noEmit
npx wrangler deploy --dry-run
```

The dry run builds the Docker image and validates Worker bindings/configuration
without publishing anything.
