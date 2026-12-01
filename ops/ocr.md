# Prayer image OCR operations

For the four-language setup, use `OCR_PROVIDER=google-vision` and
`GOOGLE_VISION_API_KEY` from `ocr.env.example`; enable Cloud Vision API and Google
billing. The Places key stays separate. Cloud Vision lists Urdu as experimental,
so verify real Urdu images before relying on recognition. The upload returns a
draft for user review and never saves it automatically.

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
