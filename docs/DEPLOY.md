# Deploying Talkback

You do not need any of this to run Talkback locally (see the README Quickstart). This is how the author deployed it.

The scripts hold no project id, bucket name or email address. They read five settings from the environment, or from
`scripts/deploy.env`, which is git-ignored: copy `scripts/deploy.env.example` to `scripts/deploy.env` and fill in
`GCP_PROJECT`, `GCP_PROJECT_NUMBER`, `DATA_BUCKET`, `PUBLIC_BUCKET` and `OWNER_EMAILS`. A value exported in your shell
wins over the file, and a script stops and names what is missing before it does anything. The region (`us-central1`)
and the service names are constants at the top of each script.

The commands on this page use the same names as shell variables. Load them into your shell once before pasting one:

```
set -a; . <(tr -d '\r' < scripts/deploy.env); set +a
```

One container serves everything (entry point `app.asgi:app`, which also selects the public processing API below when `PUBLIC_API=true`): the FastAPI API, cached audio (`/media`), portraits, and the built frontend (the
backend mounts `frontend/dist` at `/` when it exists). Same origin, so the browser needs no CORS setup.

Status: both services (`talkback` and `talkback-public`) are built and deployed with these scripts.

## Cloud Run (your own GCP project, region `us-central1`)

Needed before the first deploy: Artifact Registry repo `talkback`, service account
`talkback-api@${GCP_PROJECT}.iam.gserviceaccount.com` with its roles, bucket `gs://${DATA_BUCKET}`.

1. Create the one secret (once). The script checks for it and stops, printing this command, if it is missing:
   ```
   printf %s "$BOSON_API_KEY" | gcloud secrets create boson-api-key --data-file=- --project ${GCP_PROJECT}
   ```
2. `scripts/deploy_cloudrun.sh` prints its plan and does nothing; `scripts/deploy_cloudrun.sh --yes` runs it:
   - refuses a dirty git tree unless `--allow-dirty` is passed;
   - syncs `data/books` (skipping `u-*` user uploads and every `cast_settings.json`, so settings saved on the live site survive) to the bucket with `gcloud storage rsync`. Portraits,
     `data/uploads` and `data/samples` are never synced and nothing is deleted from the bucket (it also holds books
     uploaded via the deployed app). Portraits are personal: upload any you want public by hand, e.g.
     `gcloud storage cp data/portraits/<file> gs://${DATA_BUCKET}/portraits/`;
   - builds `us-central1-docker.pkg.dev/${GCP_PROJECT}/talkback/api:<git short sha>` with Cloud Build;
   - deploys service `talkback` with `RETRIEVAL_BACKEND=vertex`, the secret as `BOSON_API_KEY`, the env vars
     `UPLOAD_LLM=gemini`, `ENRICH_GEMINI_MODEL` (empty unless you export it: book processing then runs on `GEMINI_MODEL`,
     `gemini-3.5-flash-lite`, like answers; Vertex AI retired the old `gemini-2.5-flash-lite` on 2026-10-20), `UPLOAD_ENRICH=true`, `UPLOAD_CONFIRM=false`, `UPLOAD_BOOK_CAP_USD` and `UPLOAD_TOTAL_CAP_USD`
    (4 and 15, as in the code; export higher values to raise them on purpose), `GROUNDED_DAILY_CAP` (100, as in the
     code), `USAGE_LOG_FILE=false`
    (usage lines go to Cloud Logging only; appending to `usage.jsonl` on the gcsfuse mount rewrites the whole object
     each time), the per-account settings below, the bucket mounted at `/app/data` (the whole data dir), and
     `--no-allow-unauthenticated --iap` (Google sign-in, see Access control).
3. Health check path: `/api/health`.

The image contains no `data/`, `.env`, logs, `node_modules` or `.venv` (see `.dockerignore`) and no torch: the `embed`
extra is not installed because Vertex AI does the embedding and search.

### Access token (for other public deployments)

The deployed `talkback` service does not use this: it is private behind IAP (see Access control below). For a
deployment that is open to everyone (`--allow-unauthenticated`), set `TALKBACK_ACCESS_TOKEN`: endpoints that spend
credit (voices, `/api/answer`, cloning, upload) then require header `X-Talkback-Token` matching it. Visitors type the code into the
page. Share the code only with people you want spending your credit. The setting reads the env var
`TALKBACK_ACCESS_TOKEN` (plain `ACCESS_TOKEN` also works).

### Per-IP rate limits behind Cloud Run

Behind Cloud Run every request's socket peer is a Google front end, which would put all visitors in one rate-limit
bucket. The service sets `TRUST_PROXY=true`, and `client_ip` then uses the **right-most** `X-Forwarded-For` entry,
which is the one Cloud Run's front end appends. Entries to its left are client-supplied and ignored, so spoofing the
header does not dodge the limits. uvicorn's `--proxy-headers` is deliberately not used (it trusts the leftmost entry).
Only set `TRUST_PROXY` when a trusted proxy is the sole ingress. Buckets keep at most 10,000 keys (oldest evicted).
`/api/retrieve` is gated by the access token (when set) and limited to 30/min per IP because it calls paid Vertex services.

### CORS

`CORS_ORIGINS` (comma-separated, default `http://localhost:5173`) lists browser origins allowed to call the API. The
deployed UI is same-origin, so the script leaves it at the default; add origins only for a separately hosted frontend.

### Public deployments

- `TALKBACK_ACCESS_TOKEN` must be set for any public deployment. Without it the paid endpoints (speech, answers, upload)
  are open to anyone.
- `GET /api/books/{id}` returns the full text of any book, including uploaded ones, to anyone who can reach the service
 (it is not behind the access code). Do not upload copyrighted books to a public deployment.

### Cost guardrails

- `--min-instances 0`: no cost when idle (cold start applies).
- `--max-instances 1`: upload status, the ingest queue and the rate-limit buckets live in process memory, so
  a second instance would split them (a status poll could hit an instance that does not know the upload). Keep it at 1.
- `--no-cpu-throttling`: PDF ingest runs in a background task after the `202` response; with the default request-only CPU
  the instance would be starved once the response is sent. The cost: an instance is billed for CPU while it is warm,
  not just while serving requests. With min-instances 0 it still idles out and stops billing.
- `--memory 1Gi --cpu 1 --timeout 300`.
- Set a monthly spend cap in the Boson workspace and a budget alert on the GCP project.
- Keep IAP on (or the access token set on another host). Rate limits (token mint 10/min, TTS cache misses 120/min,
  clone 5/min, answer 20/min) are per account or per IP.
- The in-app caps are the first limit: the deploy scripts use the code's defaults unless you export other values. The
  Boson workspace cap and the budget hard stop below are the outer ones. A service deployed before Dec 25, 2026 still
  runs with the old $1000 caps until the next deploy. `UPLOAD_TOTAL_CAP_USD` counts all upload spend so far (kept in
  `data/usage`), so if that is already over $15, new books are refused until you raise it.
- Demo mode (`?demo=1`) serves pre-rendered audio only and never calls Boson for speech.

### Budget hard stop (`infra/budget_stop`)

A Cloud Billing budget sends its status to a Pub/Sub topic several times a day, and the Cloud Run function `budget-stop`
unlinks billing from the project once the cost reaches the budget. **Everything paid in the project stops, and Google may
delete resources while billing is off.** To resume, link billing again in the console.

It is a backstop, not an exact limit. Costs reach the budget with a delay (hours), so spending goes on for a while after
the line is crossed: set the budget below what you can afford to lose. It does not cover Boson, which has its own cap.

Setup, once (the project, the billing account id and the email address are yours to fill in):

```bash
PROJECT=your-project-id REGION=us-central1 BILLING_ACCOUNT=XXXXXX-XXXXXX-XXXXXX EMAIL=you@example.com
SA=budget-stop@${PROJECT}.iam.gserviceaccount.com

gcloud services enable cloudbilling.googleapis.com billingbudgets.googleapis.com cloudfunctions.googleapis.com \
  cloudbuild.googleapis.com run.googleapis.com eventarc.googleapis.com pubsub.googleapis.com monitoring.googleapis.com --project "$PROJECT"
gcloud pubsub topics create budget-alerts --project "$PROJECT"

# its own account: may read the project and unlink its billing, nothing else
gcloud iam service-accounts create budget-stop --display-name "Budget hard stop" --project "$PROJECT"
gcloud projects add-iam-policy-binding "$PROJECT" --member "serviceAccount:$SA" --role roles/billing.projectManager
gcloud projects add-iam-policy-binding "$PROJECT" --member "serviceAccount:$SA" --role roles/browser

# DRY_RUN=true first; --retry delivers a failed notification again
gcloud functions deploy budget-stop --gen2 --project "$PROJECT" --region "$REGION" --runtime python312 \
  --source infra/budget_stop --entry-point stop_billing --trigger-topic budget-alerts --retry \
  --service-account "$SA" --trigger-service-account "$SA" --set-env-vars "TARGET_PROJECT=$PROJECT,DRY_RUN=true"
gcloud run services add-iam-policy-binding budget-stop --project "$PROJECT" --region "$REGION" \
  --member "serviceAccount:$SA" --role roles/run.invoker   # the trigger may call the function

gcloud billing budgets create --billing-account "$BILLING_ACCOUNT" --display-name "Talkback hard stop" \
  --budget-amount 50USD --filter-projects "projects/$PROJECT" --threshold-rule percent=0.5 --threshold-rule percent=1.0 \
  --notifications-rule-pubsub-topic "projects/$PROJECT/topics/budget-alerts"

# an email when the function fails, may not be called, or stops billing (its log at WARNING and above)
CHANNEL=$(gcloud beta monitoring channels create --project "$PROJECT" --type email --display-name "Budget stop" \
  --channel-labels "email_address=$EMAIL" --format "value(name)")
gcloud monitoring policies create --project "$PROJECT" --policy-from-file infra/budget_stop_alert.json --notification-channels "$CHANNEL"
```

Check it before you trust it. Send a notification that is over the budget (nothing is unlinked while `DRY_RUN=true`),
then one without a budget amount:

```bash
gcloud pubsub topics publish budget-alerts --project "$PROJECT" --message '{"costAmount": 51, "budgetAmount": 50, "currencyCode": "USD"}'
gcloud pubsub topics publish budget-alerts --project "$PROJECT" --message '{"costAmount": 51}'
gcloud functions logs read budget-stop --gen2 --project "$PROJECT" --region "$REGION" --limit 20
```

The log must show `DRY_RUN: over budget, but billing was left on`, then an `ERROR` that says the budget was not checked,
and the email must arrive. Then deploy again with `DRY_RUN=false`. The second message is delivered again until the
subscription gives up (up to 7 days); to end it sooner, purge the function's subscription
(`gcloud pubsub subscriptions list`, then `gcloud pubsub subscriptions seek NAME --time=$(date -u +%Y-%m-%dT%H:%M:%SZ)`).

A dry run proves the notifications, the reading of the billing state and the alert. It does not prove the permission to
unlink: check that `gcloud projects get-iam-policy "$PROJECT"` lists the account under `roles/billing.projectManager`.

What the function does with a notification:

| Notification | Result |
| --- | --- |
| cost below the budget | logged, nothing else |
| cost at or above the budget | billing is unlinked (`WARNING`; with `DRY_RUN=true` only the warning) |
| no usable cost or budget amount | `ERROR`, the run fails: never read as "under budget" |
| the billing API fails, or billing stays on | `ERROR` with `BILLING IS STILL ON`, the run fails and is tried again |

Tests: `uv run --no-project --with-requirements infra/budget_stop/requirements.txt --with pytest pytest infra/tests`.

## Other hosts (Railway, Fly, Render)

Build from the Dockerfile with variables `BOSON_API_KEY` and `TALKBACK_ACCESS_TOKEN`, and a volume at `/app/data`
(the image has no data in it). Without Vertex configured, leave `RETRIEVAL_BACKEND` unset (BM25 only, since the image
has no embed extra). Add `--extra embed` to the Dockerfile's `uv sync` for local multilingual embeddings at the cost
of a much larger image (torch).

## Without Google Cloud

Gemini works with a Google AI Studio API key instead of Vertex AI (#137), so the whole app runs on any Docker host
(for example a free-tier VM) with no Google Cloud project:

- `GEMINI_API_KEY`: the AI Studio key. Answers (with web search), upload processing, translation, face detection and
  equation readings all use it. `/api/health` shows `"llm": "ai_studio"` (never the key). Leave `GCP_PROJECT`
  unset: with a project whose credentials load, Vertex is used instead.
- `RETRIEVAL_BACKEND=local` (the default): BM25, plus multilingual-e5 if the image is built with `--extra embed`.
  Answers are still written by Gemini (`answer_backend: gemini`).
- `TALKBACK_ACCESS_TOKEN`: the access code for voices and paid calls (there is no IAP in front of the app).
- `BOSON_API_KEY` as everywhere.
- Data on the host disk: mount a directory at `/app/data` (books, uploads, voices, faces, caches, usage). The image
  has no `data/`, so copy the repository's `data/` there first (`cp -r data/. /srv/talkback-data/`): an empty
  directory starts with no books at all, not even the shipped samples.

```bash
docker build -t talkback .
docker run -d -p 8000:8000 -v /srv/talkback-data:/app/data \
  -e BOSON_API_KEY=... -e GEMINI_API_KEY=... -e TALKBACK_ACCESS_TOKEN=... talkback
```

The AI Studio free tier is rate-limited per minute and per day: per-minute 429s are paced and retried like Vertex's,
a spent daily quota fails the call at once without slowing other calls (uploads keep their narrator reading). The spend caps (`UPLOAD_TOTAL_CAP_USD`,
`GROUNDED_DAILY_CAP`) apply unchanged. `scripts/deploy_cloudrun.sh` is not affected.

## Access control (Google sign-in via IAP)
The `talkback` service is private: Cloud Run IAP with a custom OAuth client (personal Gmail projects have no organization, so the
Google-managed client cannot be used). The old `TALKBACK_ACCESS_TOKEN` code is no longer deployed.
- Allow someone (they must also be a test user on the OAuth consent screen while it is in Testing):
  `gcloud beta iap web add-iam-policy-binding --member=user:EMAIL --role=roles/iap.httpsResourceAccessor --resource-type=cloud-run --service=talkback --region=us-central1 --project=${GCP_PROJECT}`
- Remove: same command with `remove-iam-policy-binding`.
- The OAuth client JSON lives in the gitignored `.iap-client.json`; the client needs the redirect URI
  `https://iap.googleapis.com/v1/oauth/clientIds/<CLIENT_ID>:handleRedirect`.
- Turn the gate off (e.g. for a public demo): `gcloud beta run services update talkback --region us-central1 --project ${GCP_PROJECT} --no-iap` and add `allUsers` as `roles/run.invoker`; on again with `--iap` and remove `allUsers`.

## Per-account data (`PER_USER`)
The deploy script sets `PER_USER=true`, `IAP_AUDIENCE=/projects/<PROJECT_NUMBER>/locations/us-central1/services/talkback`,
`OWNER_EMAILS` (the owner's account, from `scripts/deploy.env`) and `OWNER_ONLY_BOOKS=hp*`. Local runs leave `PER_USER` unset and keep one shared
`data/` namespace exactly as before.
- The user is the email in the IAP JWT (`x-goog-iap-jwt-assertion`), verified against Google's IAP public keys and the
  audience above. The plain `x-goog-authenticated-user-email` header is ignored. No IAP header at all (for example when the
  gate is switched off for a demo) means the shared anonymous namespace `public`; a header that fails verification gets 401.
  The server refuses to start with `PER_USER=true` and no `IAP_AUDIENCE`. Lip-sync clips are per account too
 (`data/users/<hash>/lipsync/`, served at `/media/avatar/` only to their owner).
- Per account, under `data/users/<sha256(email)[:16]>/` (anonymous: `data/users/public/`): `voices.json`, `faces.json`,
  `faces/` (served only to their owner at `/portraits/faces/...`), `cast/<book>.json`. Uploaded books stay in
  `data/books/u-*` with an `owner.txt` holding the owner's namespace; other accounts get 404 for them. Built-in books are shared,
  except ids matching `OWNER_ONLY_BOOKS`, which only `OWNER_EMAILS` can list or open. Spend caps stay global; rate limits are per account.
- Sign out: the library header links to `/?gcp-iap-mode=CLEAR_LOGIN_COOKIE` (IAP's logout).
- Migration: on the first start with `PER_USER=true` the shared `voices.json`, `faces.json`, `portraits/faces/*` and every
  `cast_settings.json` are copied to the first owner's namespace, and `u-*` uploads without an owner get the owner.
  It only copies files that are missing, so it is idempotent, never deletes the originals and never overwrites later edits;
  failures are logged, not fatal. To preview or run it by hand against a copy of the bucket:
  `uv run --project backend python scripts/migrate_per_user.py --data-dir <dir>` (dry run) and add `--apply`.
- Check after deploying: sign in as the owner (cloned narrator and face present, `hp*` books listed), then as another
  allowed account (neither visible, only the public sample books).

## Public processing API (`talkback-public`)

A second, much smaller Cloud Run service from the same image. It lets a fresh clone that has only a `BOSON_API_KEY` get
full upload processing (main characters, dialogue split, recap notes) and Gemini-written typed answers, on the author's
GCP project. With `PUBLIC_API=true` the container (entry point `app.asgi:app`) serves **only** `GET /api/health`,
`POST /api/public/enrich` (+ `GET /api/public/enrich/{job_id}` to poll), `POST /api/public/answer`, the small single
calls `POST /api/public/translate` (a non-English question, translated for search), `/api/public/detect` (novel or
textbook), `/api/public/describe` (title and author for the Add book form) and `/api/public/faces/detect` (face box for
the crop), and textbook equation readings: `POST /api/public/equations` (a ticket: estimate first) then
`POST /api/public/equations/{ticket}` (at most 24 cropped PNGs per request). Every other path is 404: no frontend, no media, no portraits, no book data. It uses Gemini only (`UPLOAD_LLM=gemini`, book processing on `GEMINI_MODEL` unless `ENRICH_GEMINI_MODEL` is exported), holds results in
memory for 30 minutes, never logs request bodies (they may contain book text), and never decides what a reader may see:
the local app sends already spoiler-filtered passages.

Limits, all enforced by the service. The dollar figures below are the code defaults, and `deploy_public_api.sh`
uses the same ones unless you export other `PUBLIC_*_CAP_USD` values before deploying:
- Per book: estimate at most $1.5 (`PUBLIC_BOOK_CAP_USD`); a running job also stops at 1.25 times that.
- Cumulative enrichment spend at most $10 (`PUBLIC_TOTAL_CAP_USD`, persisted). Admission counts the unspent estimates of
  running jobs, so concurrent jobs cannot overshoot it.
- Per client address: 1 book per hour (a "busy; try again in a minute" reply does not use it up), and at most $2 of enrichment estimates per UTC day (`PUBLIC_IP_DAILY_CAP_USD`,
  persisted; addresses are stored as short hashes). The estimate is charged at admission and settled to real spend at the end.
- Gemini answers at most $2 per UTC day (`PUBLIC_ANSWER_DAILY_CAP_USD`, persisted). Each answer reserves a worst-case
  cost (estimated input plus 2,748 output tokens: 700 for the answer and 2,048 for the hidden thinking Gemini 3 bills
  as output) at admission and is settled to the real cost afterwards; a stream that
  fails or is dropped before Gemini reports usage is charged the reservation. At most 4 answer streams run at once.
- 20 answers per IP per minute, 3 MB of book text (6,000 paragraphs), two enrichment jobs at a time. Results are kept 30
  minutes after the job finishes.
- Small calls (translate, detect, describe, face box): 30 per IP per minute (face boxes 10 per IP per hour and 100 per
  UTC day in all, persisted in `public_face_calls.json`), counted on the daily answer budget above (worst case
  reserved, real cost settled). Text at most 500 / 3,200 / 6,000 characters; photos PNG/JPEG/WebP up to 5 MB.
- Equation readings: a ticket (2 per IP per hour, one open per IP, 32 open in all) accepts as many pictures as fit
  under the per-book cap, and its estimate (at least $0.02) is checked against the cumulative cap and charged to the
  address's daily cap like a book (settled to the real spend, at least $0.02, when the ticket closes, stops at a cap,
  gets no picture within 2 minutes, or idles 30 minutes). Then at most 24 PNGs (256 KB each, 2 MB in all) per request,
  one request at a time per ticket and two in all; a cap reached mid-run answers the readings so far with `"stopped"`.
A cap answers `402` and a rate limit or full slot `429`, each with `{"detail", "code"}`. Counters live in the bucket's
`usage/` folder: `upload_spend.json` (cumulative enrichment), `public_answer_spend.json` (answers, today),
`public_ip_spend.json` (per address, today). To reset one, delete that file
(`gcloud storage rm gs://${PUBLIC_BUCKET}/usage/<file>`) and restart the instance by redeploying or waiting
for it to idle out (counters are also cached in memory). To change a cap, redeploy with a different env value.

### One-time setup

```
gcloud iam service-accounts create talkback-public --display-name "Talkback public API" --project ${GCP_PROJECT}
gcloud projects add-iam-policy-binding ${GCP_PROJECT} --member serviceAccount:talkback-public@${GCP_PROJECT}.iam.gserviceaccount.com --role roles/aiplatform.user
gcloud storage buckets create gs://${PUBLIC_BUCKET} --project ${GCP_PROJECT} --location us-central1 --uniform-bucket-level-access
gcloud storage buckets add-iam-policy-binding gs://${PUBLIC_BUCKET} --member serviceAccount:talkback-public@${GCP_PROJECT}.iam.gserviceaccount.com --role roles/storage.objectAdmin
```

The service account has no other role: no Secret Manager, no access to the `talkback` data bucket. The service holds no secrets.

### Deploy (ships CLOSED)

`scripts/deploy_public_api.sh` prints its plan; `scripts/deploy_public_api.sh --yes` builds the image if this commit has none,
deploys `talkback-public` with `--no-allow-unauthenticated` (min 0 / max 1 instance, no CPU throttling so a job keeps
running between polls, 120 s request timeout) and prints the service URL. A closed service answers `403` to everyone
without a Google identity token, which the local app treats as "processing service unavailable". Put the printed URL in
`.env.example` as `PUBLIC_API_URL`.

### Open and close it

```
# open: anyone can call it (the caps above bound the spend)
gcloud run services add-iam-policy-binding talkback-public --project ${GCP_PROJECT} --region us-central1 --member=allUsers --role=roles/run.invoker
# close it again
gcloud run services remove-iam-policy-binding talkback-public --project ${GCP_PROJECT} --region us-central1 --member=allUsers --role=roles/run.invoker
```

Check from a shell: `curl -s -o /dev/null -w "%{http_code}\n" <URL>/api/health` is `403` when closed, `200` when open.
Closing is the kill switch; deleting the service removes it entirely. Set a GCP budget alert on the project as well.

### How the local app uses it

`PUBLIC_API_URL` (set in `.env.example`, empty in code) is used only when the machine has no LLM of its own (no
`ANTHROPIC_API_KEY`, no usable GCP credentials). Upload processing then runs through the service and fills the existing
progress status; if the service is closed, unreachable or capped, the upload falls back to the simple local cast with a
message saying which. `/api/answer` retrieves and spoiler-filters locally, then asks the service only to write the answer;
`/api/health` reports `answer_backend: "gemini"` while the service answers its health check (probed at most once a minute)
and `"realtime"` otherwise, so typed questions fall back to Boson Realtime when it is closed.
