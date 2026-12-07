# Prayer image OCR operations

For the four-language setup, use `OCR_PROVIDER=google-vision` and
`GOOGLE_VISION_API_KEY` from `ocr.env.example`; enable Cloud Vision API and Google
billing. The Places key stays separate. Cloud Vision lists Urdu as experimental,
so verify real Urdu images before relying on recognition. The upload returns a
draft for user review and never saves it automatically.

The backend also accepts a Google service-account JSON through
`GOOGLE_APPLICATION_CREDENTIALS`. When that path is configured, service-account
OAuth takes precedence over the API key; failed OAuth does not silently fall
back to a different identity. The official Google auth client caches/refreshes
access tokens with the Cloud Vision OAuth scope. Store the file outside the Git
checkout, for example `/etc/salah-time/google-vision-service-account.json` with
owner `root`, group `nodeapp`, mode `0640`, and directory mode `0750`.
The application runs as `nodeapp` and needs group read access. Never commit the
JSON or put its contents in an environment variable. Set only the absolute path
in `/etc/nodeapp.env`, restart PM2, and run the diagnostic below. Cloud Vision API
and billing must be enabled in the service-account's project too.

For an explicitly configured `OCR_PROVIDER=textract` deployment, the app uses Amazon
Textract DetectDocumentText in the same region as its S3 bucket. It reads only the object created by the authenticated image upload
request; it never fetches a user-supplied URL. SDK credentials are inherited from
`/etc/nodeapp-aws.env`; no additional access key is needed.

The generated Textract-only baseline policy is committed as `ops/textract-policy.json`.
It grants only DetectDocumentText; that operation does not support a resource ARN.
It has not been attached to your account by this change.

Regenerate the policy locally from the runtime SDK code (AWS IAM
Policy Autopilot analyzes source locally; the command does not upload or apply
policies):

```sh
DISABLE_IAM_POLICY_AUTOPILOT_TELEMETRY=true uvx iam-policy-autopilot@latest generate-policies \
  /Users/farhansheikh/Documents/salah-time/salah-time-backend-service/src/prayer-ocr.js \
  --region ap-southeast-2 --account 657498838475 \
  --service-hints textract \
  --tf-dir /Users/farhansheikh/Documents/salah-time/mumbai-node-mysql \
  --pretty
```

If using Textract, review and attach `ops/textract-policy.json` as an additional inline policy to the existing
`salah-time-dev-image-upload` IAM user. Also ensure it can read objects under
`salah-time-dev-657498838475-images/clock-images/*` for S3-backed OCR. Keep its
existing PutObject permission. Do not grant Textract administration or broader
S3 access. Deploying application files does not update IAM permissions.

After IAM is configured and code is pushed, run `sudo salah-time-deploy main` on
the VM. Upload a clear JPEG/PNG clock image and inspect `ocr.status`, the draft,
confidence and warnings. `unavailable` with an AccessDeniedException name in PM2
logs indicates that AWS permissions still need attention. Logs deliberately omit
extracted image text and AWS credential details. Validate actual LED-clock images
before relying on the feature: successful parsing tests do not prove OCR quality.

## Diagnose a Cloud Vision upload failure

A successful S3 upload with `ocr.status=unavailable` means extraction failed;
it does not establish that the image was unreadable. Run one direct diagnostic
on the VM using the already-uploaded image ID (this makes one Vision request):

```sh
cd /opt/nodeapp/repo
sudo /usr/local/bin/node --env-file=/etc/nodeapp.env ops/check-vision.js IMAGE_ID
```

The script prints configuration booleans, Google HTTP/error codes and the provider
message with the configured key redacted. It does not print the key, image text,
or raw provider response. Missing configuration stops before making a request.
If the direct check succeeds but the API fails, restart `pm2-nodeapp` to load the
current environment and inspect its logs. The API now returns safe `ocr.errorCode`
values: OCR_NOT_CONFIGURED, OCR_ACCESS_DENIED, OCR_BILLING_DISABLED,
OCR_API_DISABLED, OCR_RATE_LIMITED,
OCR_IMAGE_UNREADABLE, OCR_TIMEOUT or OCR_UPSTREAM_ERROR. Server logs include
safe status/reason fields for Google failures; public responses retain the image
URL so users can still enter timings manually.

## Compare Gemini uploads

`POST /v1/gemini/upload` uses Gemini on Vertex AI independently of the existing
`POST /v1/images` OCR provider. Both accept the multipart `image` field (8 MiB),
require the same bearer token and return `201` with the stored image and reviewable
`ocr.draft`. Send the same photo to each route to compare extraction. Each upload
creates its own S3 object. Neither route saves prayer timings automatically.

Gemini uses the same `GOOGLE_APPLICATION_CREDENTIALS` service-account file, with
an OAuth cloud-platform scope and automatic token refresh. No Gemini API key is
required. Enable `aiplatform.googleapis.com`, billing, and grant the service account
`roles/aiplatform.user` on its Google project. `GOOGLE_CLOUD_PROJECT` is optional:
the default is `project_id` in the credential JSON. `GEMINI_MODEL` defaults to
`gemini-3.8-flash` on the global endpoint. Use this supported model; 2.5 Flash is
retired. No new AWS permissions or database migration are needed.

The provider sends the uploaded image bytes inline, not a client-controlled URL.
Inference is bounded to 20 seconds, 4096 output tokens and LOW thinking, with no
automatic retries. JPEG, PNG and WebP support extraction; HEIC/HEIF remain uploaded
but return `unsupported_format`. `extractTimings=false` skips inference entirely.

Gemini returns the same `namazName` arrays as Vision, plus `ocr.model` and `ocr.usage`
(input, response, reasoning and total token counts). `detectedTimes[].times[].confidence`
is null: the model does not supply calibrated OCR confidence. All drafts require
review. Explicit types populate fields; unclassified readings stay in detectedTimes.
Inferred AM/PM is normalized using prayer names and flagged for confirmation;
explicit periods are preserved. Duplicate readings are reconciled per prayer,
time and Jumma sequence. Conflicting values leave the affected field null.
Nonnumeric sunset rules remain warnings; numeric times are never calculated.

Malformed/truncated/blocked model responses return `ocr.status=unavailable` and
`OCR_INVALID_RESPONSE`; unavailable models return `OCR_MODEL_UNAVAILABLE`.
Authentication, rate limits, timeout and upstream failures use the existing safe
OCR error codes. Successful S3 uploads are preserved when extraction fails.
Provider output, image bytes and tokens are not logged. Invocation costs are
separate from Cloud Vision and AWS; compare quality and token usage before choosing
a default provider. The Gemini route does not silently fall back to Vision.

## Compare Claude Haiku uploads

`POST /v1/claude/upload` is a third independent image-upload route. It uses the
direct Anthropic Messages API, with `CLAUDE_MODEL=claude-haiku-5-5` by default.
Set `ANTHROPIC_API_KEY` privately in the server environment; do not put it in
Postman, Git, chat or frontend code. This provider uses your Anthropic API account,
not the Google service account or an AWS Bedrock integration. No additional AWS
permissions or database migration are required. The route remains available
without a configured key: uploads succeed and extraction reports OCR_NOT_CONFIGURED.

Compare the same `image` against `/v1/images`, `/v1/gemini/upload` and
`/v1/claude/upload`. Each request stores its own S3 image and returns a reviewable
draft using `namazName` arrays. Both image-model providers share the same prompt,
reading validation, AM/PM normalization, duplicate handling and conflict rules.
Unlabelled times remain candidates; symbolic sunset text stays in warnings.
Confidence is null rather than a fabricated confidence score. No route auto-saves
prayer timings, calls another provider on failure or changes the default provider.

The shared upload limit remains 8 MiB. JPEG/PNG/WebP support extraction; HEIC/HEIF
return unsupported_format. Claude's 10 MiB base64-image limit means inline
extraction is limited to approximately 7.5 MiB of binary data. Larger images
remain stored with OCR_IMAGE_TOO_LARGE. Provider dimension limits still apply.
Use a smaller image or extractTimings=false if inference is not needed.

Requests use the fixed https://api.anthropic.com/v1/messages endpoint, API version
2026-10-21, structured JSON output, low effort, 4096 maximum output tokens, a
20-second inference timeout and no automatic retries. Refused, truncated or
malformed responses produce OCR_INVALID_RESPONSE and preserve the stored image.
Rate limits, authentication and missing models use the same safe error codes as
Gemini. Provider response bodies, image bytes and keys are not logged. `ocr.usage`
contains input/output, reasoning, cache read/write and total token counts;
reasoning tokens are already included in outputTokens, not added twice to totals.

Model and API references:
- https://platform.claude.com/docs/en/models/overview
- https://platform.claude.com/docs/en/build-with-claude/structured-outputs
- https://platform.claude.com/docs/en/build-with-claude/vision
