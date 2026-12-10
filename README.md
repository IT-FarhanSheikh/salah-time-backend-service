# Salah Time backend

Plain JavaScript Node.js and MySQL API for nearby mosques. It searches community-contributed mosque locations first. If none are nearby, or `discover=true` is requested, it uses Google Places Nearby Search and joins results by Place ID. Google names, addresses, and coordinates are returned to the client but are not saved in MySQL.

## Setup

1. Run `sql/001_init.sql`, then `sql/002_prayer_schedules.sql` against MySQL 8.0 or newer.
2. Run `npm install`.
3. Copy `.env.example` to `.env` and set the MySQL credentials. Set `GOOGLE_PLACES_API_KEY` when available; enable Places API (New) and billing for that key.
4. Run `npm run dev`.

For production, run `npm start`. The process checks its MySQL connection before listening. Run `npm test` to verify changes.

## Nearby endpoint

`GET /v1/mosques/nearby?lat=17.3991&lng=78.4132&radiusKm=3`

- `lat` and `lng` are required. `radiusKm` defaults to 3 and accepts 0.1–20.
- `discover=true` requests Google discovery even when local mosques exist. This helps users find places missing from community records.
- The response has `data` and `discoverySource` (`database`, `google`, or `mixed`). Community records include `mosqueId`; Google-only results have `mosqueId: null`.
- If Google fails while community results exist, the API returns those results with `googleUnavailable: true`. If Google is needed and no community results exist, it returns 502 or 503.
- Google results are limited to 20 by Places Nearby Search. A non-empty local result does not establish complete area coverage.

Example:

```json
{
  "data": [{
    "mosqueId": null,
    "placeId": "ChIJ...",
    "name": "Example Mosque",
    "address": "Example address",
    "latitude": 17.4,
    "longitude": 78.4,
    "distanceKm": 0.8,
    "timingAvailable": false,
    "source": "google"
  }],
  "discoverySource": "google"
}
```

The `mosques` table can hold a Google Place ID alone, allowing a later clock-image submission to attach timings without copying Google listing data. Name, address, and coordinates may be filled only from independently contributed data. Use the image upload and prayer schedule submission endpoints described below.

The mobile UI must show Google's required attribution when displaying Google-sourced results. A Google-only mosque with timings but no independently contributed location still requires Google discovery to appear in a geographic search. Restrict the server key to Places API (New), set a billing budget and quota, and keep it out of the mobile app.

## Clock image upload

Set `AWS_REGION` and `S3_BUCKET` in `.env`. The bucket policy grants public HTTPS reads for `clock-images/*` and `mosque-images/*`. Public listing and writes are not granted. On EC2, give the instance role `s3:PutObject` for those prefixes. Locally, the AWS SDK uses your configured AWS credentials. Do not put AWS access keys in the mobile app.

Send one JPEG, PNG, WebP, HEIC, or HEIF image (up to 8 MB) as the `image` field. This leaves room for multipart headers under API Gateway's 10 MB request limit:

```sh
curl -F 'image=@clock.jpg' http://localhost:3000/v1/images
```

`POST /v1/images` returns HTTP 201 with `imageId` and a permanent public S3 `url`. Use the returned URL as `imageUrl` in a prayer schedule submission. `GET /v1/images/{imageId}/url` returns the same public URL; it does not check whether the object exists. The existing upload endpoint stores files under `clock-images/`; `mosque-images/` is reserved for mosque photos. URLs remain usable while the objects exist at the same bucket and key.

## Public development API

Base URL: `https://9p53hqhktl.execute-api.ap-southeast-2.amazonaws.com`.
Send `Authorization: Bearer <development token>` for every `/v1` request.
Health and browser OPTIONS requests are public. `API_TOKEN` enables this check;
leave it empty only for isolated local testing. The token must not be used as
production user authentication. See [Postman instructions](postman/README.md).

## VM repository and PM2

The Lightsail VM deploys directly from this Git repository. See
[VM deployment and PM2 commands](ops/README.md). On the VM, run
`sudo salah-time-deploy main` or specify another pushed branch. No laptop is
needed for deployment. The runtime reads secrets from `/etc/nodeapp*.env` files.

## Google mosque photos

Google-sourced nearby results now include `photos` metadata: `name`, `widthPx`,
`heightPx`, and `authorAttributions`. Places without photos return `photos: []`.
Community-only database results have no Google photo references. Use
`discover=true` to retrieve fresh Google references even when local mosques exist.
When a community mosque matches a Google Place ID, discovery preserves its
Google photos alongside community fields and prayer-timing availability.

Resolve one of those fresh photo names on demand:

```http
GET /v1/places/photo?name=places%2FPLACE_ID%2Fphotos%2FPHOTO_RESOURCE&maxWidthPx=800
Authorization: Bearer YOUR_DEVELOPMENT_TOKEN
```

Response: `{ "url": "https://...googleusercontent.com/..." }`. Use this URL as
the image source. The endpoint accepts `maxWidthPx` and/or `maxHeightPx`, each
from 1 to 4800 pixels. If neither is supplied, width defaults to 800. It returns
404 when a photo reference is expired/unavailable, 503 when the Google key is
unconfigured, and 502 for other Google failures. Refresh nearby discovery after
a 404. Existing validation and bearer-token requirements apply.

The Google key stays on the backend. Photo resolution uses a separate Google
request and may incur photo-service charges, so call it only when displaying a
photo. Do not store the references or images in MySQL/S3, or treat the returned
URL as permanent. Google responses containing photo references and photo URL
responses use `Cache-Control: no-store`. Display Google's required branding and
every returned author attribution beside its photo, including photos attached
to community records. See [Google Place Photos documentation](https://developers.google.com/maps/documentation/places/web-service/place-photos).

This photo feature is implemented and tested locally; deployment and live Google
verification are still pending. No live Google API calls were made by the tests.

## Prayer times in mosque listings

Each mosque returned by `GET /v1/mosques/nearby` includes active saved timings
directly as `prayerTimes`, `jummaTimes`, and `timezone`, including Google results
linked to a saved schedule. The Place ID detail endpoint uses the same shape.
`prayerSchedule` is also retained with the full schedule metadata.

```json
{
  "placeId": "ChIJxxxxxxxxxxxxxxxx",
  "name": "Example Mosque",
  "timingAvailable": true,
  "timezone": "Asia/Kolkata",
  "prayerTimes": [
    { "namazName": "fajr", "azaan": "05:00", "jamaat": "05:15", "isAzaanEstimated": false }
  ],
  "jummaTimes": [
    { "namazName": "jumma", "sequence": 1, "azaan": "13:00", "jamaat": "13:30", "isAzaanEstimated": false }
  ]
}
```

The example is abbreviated; saved schedules contain all five daily prayers.
Without an active saved schedule, `timingAvailable` is false, `timezone` and
`prayerSchedule` are null, and both timing arrays are empty. Timings are read
from our database, not generated or obtained from Google. This adds no database
queries or extra Google calls. Effective-date/timezone selection remains unchanged.

## Get mosque by Place ID

`GET /v1/mosques/by-place-id/:placeId` — bearer authentication. Use a `placeId`
from nearby results; no coordinates or request body are needed.

```bash
curl "$BASE_URL/v1/mosques/by-place-id/ChIJBZbdP5aWyzsRFprcwKajve4" \
  -H "Authorization: Bearer $API_TOKEN"
```

Returns `200 { "data": { ...mosque } }` with `mosqueId`, `placeId`, `name`,
`address`, `latitude`, `longitude`, `photos`, `source`, `timingAvailable`, and
`prayerSchedule`. The active schedule uses `prayerTimes` arrays with `namazName`,
matching nearby and upload responses. Without a schedule, `prayerSchedule` is null
and `timingAvailable` is false. No `distanceKm` is returned because no origin was supplied.

MySQL is checked first. Complete community details avoid a Google call; missing
or ID-only records use [Google Place Details (New)](https://developers.google.com/maps/documentation/places/web-service/place-details)
with a restricted field mask, then merge locally saved timings. Google details
are returned without persisting them. If Google fails but a local record exists,
it is returned with `googleUnavailable: true`; unavailable fields remain null.
All responses use `Cache-Control: no-store`.

Invalid IDs return `400` (excessively long path parameters return `414`), unknown
or non-mosque places without local records return `200 { "data": null }`, Google errors without
local records return `502`, and missing Google configuration or database failures
return `503`. Existing locally saved records remain available if Google no longer
returns that Place ID. New Google-only lookups do not create mosque records.

## Save mosque prayer times

`PUT /v1/mosques/prayer-times` — bearer authentication and `Content-Type: application/json`.
Send the complete payload shown in the Postman collection. The response is
`200 { "data": { ...savedSchedule } }` with the canonical mosque ID and Place ID.
This save endpoint accepts reviewed OCR/manual input; it does not itself extract
text or calculate estimated times. The image upload endpoint returns an OCR draft. `isAzaanEstimated` records the submitted flag.

- Supply an existing `mosqueId`, a Google `placeId`, or both. If both are supplied,
  they must identify the same mosque. For a new Google mosque, omit `mosqueId` and
  a UUID is generated. `MOSQUE_001` in the example is only an example ID.
- A new Google link stores only its Place ID in `mosques`. `mosqueName` in the
  schedule must be independently supplied by the user/OCR, not copied from Google.
  The API does not fetch Google details when saving.
- `prayerTimes` is an array of objects with `namazName`, `azaan`, `jamaat`, and
  `isAzaanEstimated`. Each daily type (`fajr`, `dhuhr`, `asr`, `maghrib`, `isha`)
  must appear exactly once. Legacy objects keyed by prayer name are still accepted
  on save; all API responses use arrays, including existing database schedules.
- All five prayers are required. Times use local `HH:mm` (24-hour); either azaan or
  jamaat may be null, but not both. Estimated azaan requires an azaan time.
- `jummaTimes` supports up to ten congregations with unique sequences (1–10);
  an empty array is allowed. Returned sequences are sorted and include `namazName: "jumma"`.
- Use an IANA timezone, for example `Asia/Kolkata`. Dates are inclusive and use
  that timezone. `effectiveUntil: null` means no end date.
- The same mosque and `effectiveFrom` replace the complete schedule atomically.
  Overlapping periods are accepted without an error. Nearby results use the
  active schedule with the latest `effectiveFrom`. Changing `effectiveFrom`
  creates a distinct period, not a rename.
- `source` accepts `OCR`, `MANUAL`, or `USER`. `imageUrl` accepts an HTTPS URL or
  null; use the URL from the image upload API. It is stored as metadata and never
  fetched by this endpoint. `remarks` accepts up to 2,000 characters or null.
- Invalid payloads return `400`; an unknown mosque ID without a Place ID returns
  `404`; conflicting identities or concurrent update conflicts
  return `409`. Storage failures return a sanitized `503`.

Nearby results include `prayerSchedule` containing the entire saved payload, or
null when no schedule is active. `timingAvailable` reflects the active schedule.
The listing's `source` remains `google` or `community`; the schedule has its own
`source`. Google results are joined by Place ID, including Google-only mosques
without a stored community location. Both database-only and mixed listings
include the same schedule shape. Reads batch schedules, avoiding one query per
mosque. Expired/future schedules are retained and are not shown as current.

### Schema and deployment

Apply `sql/001_init.sql`, then `sql/002_prayer_schedules.sql` with a MySQL schema
owner before starting this version. `002` is additive and can be rerun. It creates
`mosque_prayer_schedules`, storing the complete document as native MySQL JSON with
indexed mosque/effective-date columns. The earlier `prayer_timings` table is left
intact, but its rows are not read by this version; migrate any legacy timings into
the new API with explicit timezone/effective dates before upgrading.

The updated `ops/deploy.sh` applies numbered SQL scripts in order. Existing VMs
must install that updated helper before deploying this version:

```sh
cd /opt/nodeapp/repo
git pull --ff-only
sudo install -m 0750 ops/deploy.sh /usr/local/bin/salah-time-deploy
sudo salah-time-deploy main
```

API Gateway HTTP API CORS must allow `PUT` for browser clients. This is included
in the updated infrastructure `main.tf`; apply the Terraform change separately
or add `PUT` to the existing API's allowed methods in the AWS console. Keep the
existing GET, POST, OPTIONS methods, origins, and allowed headers.

## Extract prayer times from a clock image

`POST /v1/images?extractTimings=true` now uploads the image to S3,
then runs the configured OCR provider on that server-generated object.
Use Google Cloud Vision for English, Urdu, Arabic and Hindi; Textract remains
available for existing deployments. Existing `imageId` and `url` fields are preserved; `ocr` is added to the
response. Authentication, file sniffing and the 8 MiB limit still apply.

```sh
curl -X POST "$BASE_URL/v1/images?extractTimings=true" \
  -H "Authorization: Bearer $API_TOKEN" \
  -F 'image=@clock.jpg'
```

Example response (abbreviated; the draft contains all five prayers):

```json
{
  "imageId": "generated-uuid",
  "url": "https://your-bucket.s3.ap-southeast-2.amazonaws.com/clock-images/generated-uuid",
  "ocr": {
    "status": "completed",
    "provider": "google-vision",
    "requiresReview": true,
    "draft": {
      "prayerTimes": [
        { "namazName": "fajr", "azaan": "05:00", "jamaat": "05:15", "isAzaanEstimated": false }
      ],
      "jummaTimes": [{ "namazName": "jumma", "sequence": 1, "azaan": "13:00", "jamaat": "13:10", "isAzaanEstimated": false }],
      "source": "OCR",
      "imageUrl": "https://your-bucket.s3.ap-southeast-2.amazonaws.com/clock-images/generated-uuid"
    },
    "detectedTimes": [
      { "namazName": "fajr", "times": [{ "rawText": "05:00", "time": "05:00", "type": "azaan", "periodInferred": true, "confidence": 99 }] }
    ],
    "warnings": ["Confirm inferred AM/PM and the extracted times before saving."]
  }
}
```

Render `ocr.draft.prayerTimes` and `jummaTimes` by iterating their objects;
use `namazName` for the prayer identity. `ocr.detectedTimes` is an array of
`{ namazName, times }` groups, including groups with no detected candidates.

Frontend flow:

1. Upload the mosque clock image. Show the draft, warnings and original image.
2. Let the user correct prayer times and whether they are azaan/jamaat times.
3. Add `placeId` (and `mosqueId` if known), independently confirmed `mosqueName`,
   `timezone`, `effectiveFrom`, `effectiveUntil`, and `remarks` to the reviewed
   draft. Never use the clock's display date as an effective date automatically.
4. Send the complete payload to `PUT /v1/mosques/prayer-times`. Nearby responses
   then include the active saved schedule. Upload alone never writes timings.

Extraction deliberately returns missing times as null. Prayer labels may be in
English, Urdu, Arabic or Hindi, including mixed-language boards and common spelling
variants. Latin, Arabic-Indic, Urdu/Persian and Devanagari digits normalize to the
same `HH:mm` response format. Arabic diacritics and presentation forms, Hindi
nukta variants, and RTL formatting marks are normalized for matching. Original
OCR line text is retained as `detectedTimes[].times[].rawText` for review; extracted
content is treated as data and never executed or fed to an agent.

Azaan and jamaat are extracted together. No `timeType` selection is required.
The parser uses explicit inline labels (for example `Fajr Azaan 05:00 Jamaat
05:15`) or column headings in English, Urdu, Arabic and Hindi. Per-word geometry
preserves the column of each time even when Vision combines the whole row into
one OCR line. Column order may be reversed for RTL layouts. Multiple labelled
Jumma rows return separate sequence entries.

A missing or unreadable field remains null. Values without a clear azaan/jamaat
label remain unclassified in `detectedTimes` (`type: null`) for manual review;
they are not copied into either draft field. Conflicts and confidence below 90%
affect only the corresponding field, preserving the other recognized time.
Twelve-hour values without AM/PM use prayer-name assumptions and carry a review
warning. No missing azaan time is invented or calculated from jamaat. Confidence
comes from the OCR provider, not a calibrated probability that the resulting
prayer schedule is correct. Older `timeType` query values remain accepted for
compatibility but are ignored.

`ocr.status` is `completed` when both times are populated for all five daily
prayers and every detected Jumma row. Otherwise it is `partial` when any times
were detected (including unclassified candidates), or `no_timings` when none were
detected. A stored
image still returns HTTP 201 if OCR fails (`unavailable`), with no draft and a
manual-entry warning. JPEG/PNG support extraction; WebP/HEIC/HEIF remain valid
uploads but return `unsupported_format`. Convert those images to JPEG/PNG on the
client for OCR. Use `extractTimings=false` for upload-only (`skipped`).

### OCR provider setup

For English, Urdu, Arabic and Hindi together, enable **Cloud Vision API** and
billing in your Google Cloud project. Create a separate server API key restricted
to Cloud Vision API and your VM's public IP; do not reuse or expose the Places
key. Add these values to `/etc/nodeapp.env` (see `ops/ocr.env.example`):

```dotenv
OCR_PROVIDER=google-vision
GOOGLE_VISION_API_KEY=YOUR_SERVER_VISION_KEY
```

A service-account JSON can be used instead of the API key. Configure
`GOOGLE_APPLICATION_CREDENTIALS=/etc/salah-time/google-vision-service-account.json`
in the VM environment, with the credential stored outside the repository and
readable only by root and the `nodeapp` group. This takes precedence over
`GOOGLE_VISION_API_KEY` and uses cached OAuth access tokens. See [credential setup](ops/ocr.md).
The credential's project must have both Cloud Vision API and billing enabled.

Cloud Vision uses `DOCUMENT_TEXT_DETECTION` with hints `en`, `ur`, `ar`, `hi`.
[Google's language list](https://cloud.google.com/vision/docs/languages) lists
Urdu as **experimental**; recognition quality must be verified with actual mosque
photos, especially Urdu Nastaliq and LED clocks. Labels/digits passing parser
tests do not establish OCR accuracy. Users must review every language's draft.

The request contains only the HTTPS S3 URL assembled from the configured bucket,
region and server-generated upload ID. It never accepts a user-supplied URL. The
existing public HTTPS bucket policy allows Cloud Vision to read that uploaded
image. No AWS OCR permission is required
for this provider. It makes one provider request per extraction; failures do not
trigger an automatic second-provider call.

Google Cloud Vision is the default when `OCR_PROVIDER` is unset. For an existing
Textract deployment, explicitly set `OCR_PROVIDER=textract`. That path still uses `DetectDocumentText`, the VM's AWS region and
credentials, and the policy described in [OCR operations](ops/ocr.md). Textract
does not list Urdu support; matching Urdu labels in a parser is not a workaround
for a missing OCR language. The provider is explicit and never changes just
because a new API key happens to be present.

After configuring and deploying, run `sudo systemctl restart pm2-nodeapp` to
load environment changes. No new database migration is required beyond `002`.
Both providers have a ten-second extraction timeout. The feature has unit/route
coverage with simulated provider output, but live multilingual/LED-image
recognition remains to be checked after credentials are configured.

## Gemini image upload for comparison

`POST /v1/gemini/upload?extractTimings=true` accepts the same multipart `image`
field and bearer token as `/v1/images`, with the same 8 MiB limit. It stores the
image in S3 and extracts a draft with Gemini 3.8 Flash; `/v1/images` continues to
use its existing OCR provider. Each request uploads a separate S3 object.

```bash
curl "$BASE_URL/v1/gemini/upload?extractTimings=true" \
  -H "Authorization: Bearer $API_TOKEN" \
  -F "image=@/path/to/mosque-clock.jpg"
```

Response: `201 { imageId, url, ocr }`. The `ocr` object includes `provider: "gemini"`,
`model`, `status`, `requiresReview: true`, `detectedTimes`, `warnings`, `draft`,
and aggregate token `usage`. The draft uses the same `prayerTimes` and `jummaTimes`
arrays with `namazName`; after review it can be sent to the existing save API.
Unknown timing types remain in `detectedTimes` with `type: null`. Candidate
confidence is null because Gemini does not provide calibrated OCR confidence.
Ambiguous/conflicting timings and symbolic sunset rules require manual review.

JPEG, PNG and WebP support extraction. HEIC/HEIF upload with `unsupported_format`.
Set `extractTimings=false` for upload-only. Extraction failure preserves the image
and returns `ocr.status: "unavailable"` with a safe `errorCode`. There is no
provider fallback and no automatic database timing write.

Use `GOOGLE_APPLICATION_CREDENTIALS` for the existing service account;
`GOOGLE_CLOUD_PROJECT` optionally overrides the project from the JSON file.
`GEMINI_MODEL` defaults to `gemini-3.8-flash`. The project needs the Agent Platform
API enabled, billing and the service-account role `roles/aiplatform.user`.
See [Gemini operations](ops/ocr.md) and [safe configuration example](ops/ocr.env.example).

## Claude Haiku image upload for comparison

`POST /v1/claude/upload?extractTimings=true` accepts multipart field `image` and
the existing backend bearer token. It uploads the image to S3 and reads timings
using Claude Haiku 5.5 through Anthropic's API. Vision and Gemini remain available
through their existing endpoints, so the same photo can be tested with all three.

```bash
curl "$BASE_URL/v1/claude/upload" \
  -H "Authorization: Bearer $API_TOKEN" \
  -F "image=@/path/to/mosque-clock.jpg"
```

Configure `ANTHROPIC_API_KEY` in the private backend environment. `CLAUDE_MODEL`
defaults to `claude-haiku-5-5`. This requires Anthropic API access and available
credits; Google credentials and backend API tokens do not authenticate to Claude.
See [OCR configuration](ops/ocr.env.example) and [operations](ops/ocr.md).

Returns `201 { imageId, url, ocr }` with `ocr.provider: "claude"`, `model`,
`usage`, `requiresReview: true`, warnings and the same draft/detectedTimes arrays
with `namazName`. Missing types are not guessed, conflicting fields stay null,
and timings are never automatically saved. Review the original image before
submitting the draft to the existing save API.

JPEG/PNG/WebP support extraction. The upload limit is 8 MiB; Claude's encoded
image limit allows approximately 7.5 MiB of binary image data for extraction.
Larger images remain stored with `OCR_IMAGE_TOO_LARGE`. HEIC/HEIF remain uploaded
with `unsupported_format`. Use `extractTimings=false` to skip inference. Provider
failures preserve the uploaded image and return the safe extraction error code.

## Users and timing-update history

Apply [003_users_and_history.sql](sql/003_users_and_history.sql) and then
[004_user_device_id.sql](sql/004_user_device_id.sql) after the existing
mosque/schedule migrations. It creates `users` and `user_timing_history`; existing
tables and timings are retained. The migration uses CREATE TABLE IF NOT EXISTS
and can be rerun by the existing deployment helper. All three APIs require the
existing backend bearer token and return `Cache-Control: no-store`.

### Create a user

`POST /v1/users` with `Content-Type: application/json`:

```json
{
  "username": "Farhan",
  "deviceId": "android-1234567890",
  "phoneNumber": "+919876543210"
}
```

Returns `201` and a Location header:

```json
{
  "data": {
    "userId": "6df80fc1-a2dd-4393-98fa-b8c77c61f180",
    "username": "Farhan",
  "deviceId": "android-1234567890",
    "phoneNumber": "+919876543210",
    "createdAt": "2026-12-07T10:00:00.000Z"
  }
}
```

Username is trimmed, 1–100 characters and need not be unique. Phone numbers are
strings with an explicit +countrycode and 8–15 digits; spaces, parentheses and
hyphens are removed before storage. No country code is guessed. Device IDs are required, case-sensitive installation identifiers (1–128 ASCII letters,
digits, `.`, `_`, `:`, `-`), and are unique. Generate and retain a random installation
ID on the frontend; do not use a hardware identifier. Existing profiles keep their
user IDs/history and have null device IDs; they are not automatically linked by phone.
The phone number remains unique: a duplicate device or phone returns `409`; invalid input returns `400`.
User IDs are server-generated UUIDs. Profiles are not login sessions: this API
does not verify phone ownership, send OTPs or authenticate an individual user.
The existing shared bearer token authorizes these development APIs; submitted
userId is attribution supplied by the caller, not proof of identity.

### Get a user

`GET /v1/users/:deviceId` returns `200 { "data": { ...user } }` with the same profile
fields. An unknown device ID returns `200 { "data": null }`; malformed device IDs return `400`.
The old user-ID lookup is replaced; history and timing submissions still use the
returned `userId`. Device IDs identify installations and are not authentication.
Database failures return a sanitized `503`.

### Attribute a timing update

Add `userId` to the existing `PUT /v1/mosques/prayer-times` payload:

```json
{
  "userId": "6df80fc1-a2dd-4393-98fa-b8c77c61f180",
  "placeId": "ChIJxxxxxxxxxxxxxxxx",
  "mosqueName": "Example Mosque",
  "timezone": "Asia/Kolkata",
  "prayerTimes": [
    { "namazName": "fajr", "azaan": "05:00", "jamaat": "05:15", "isAzaanEstimated": false }
  ]
}
```

This is abbreviated: send all five daily prayers and the existing required
jummaTimes/effectiveFrom/effectiveUntil/source/imageUrl/remarks fields. Use an
existing user UUID; unknown users return `400` without saving timings. Each
attributed save appends a snapshot in the same database transaction as the
schedule update. A failed history write rolls back the schedule update too.
Replacing the same mosque/effective date still creates a separate history event.
Uploads and OCR drafts alone never create history. Older save clients may omit
userId, but those submissions cannot appear in a user's history; previous
unattributed data is not backfilled. User attribution is not included in public
mosque schedule responses.

### Get a user's history

`GET /v1/users/:userId/history?limit=20&cursor=123`

- `limit`: 1–100, default 20.
- Omit cursor for the first page; use `nextCursor` for the next page.
- Results are newest-first by a monotonic history ID, preserving repeated edits.
- Unknown users or users with no attributed saves return an empty array.

```json
{
  "data": [
    {
      "historyId": "123",
      "updatedAt": "2026-12-07T10:05:00.000Z",
      "mosque": {
        "mosqueId": "MOSQUE_001",
        "placeId": "ChIJxxxxxxxxxxxxxxxx",
        "name": "Example Mosque",
        "address": null,
        "latitude": null,
        "longitude": null
      },
      "prayerSchedule": {
        "mosqueId": "MOSQUE_001",
        "placeId": "ChIJxxxxxxxxxxxxxxxx",
        "mosqueName": "Example Mosque",
        "timezone": "Asia/Kolkata",
        "prayerTimes": [
          { "namazName": "fajr", "azaan": "05:00", "jamaat": "05:15", "isAzaanEstimated": false }
        ],
        "jummaTimes": [],
        "effectiveFrom": "2026-12-07",
        "effectiveUntil": null,
        "source": "USER",
        "imageUrl": null,
        "remarks": null
      }
    }
  ],
  "nextCursor": null
}
```

Prayer times are abbreviated here; each saved snapshot contains the complete
submission. Mosque name, community-supplied address/coordinates, schedule, source,
image URL and dates reflect that save, not later edits. Google-only mosque links
have null address/coordinates; history never calls Google or persists Google
place details. History IDs and cursors are strings to preserve BIGINT precision.
`updatedAt` is the UTC time of the save event; effective dates still use the
mosque's timezone. Phone numbers are not copied into history snapshots.
