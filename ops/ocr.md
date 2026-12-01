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
