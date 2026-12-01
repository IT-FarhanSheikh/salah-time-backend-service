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

## Save mosque prayer times

`PUT /v1/mosques/prayer-times` — bearer authentication and `Content-Type: application/json`.
Send the complete [example payload](test/fixtures/prayer-schedule.json). The response is
`200 { "data": { ...savedSchedule } }` with the canonical mosque ID and Place ID.
This saves reviewed OCR/manual input; it does not extract text from an image or
calculate estimated times. `isAzaanEstimated` records the submitted flag.

- Supply an existing `mosqueId`, a Google `placeId`, or both. If both are supplied,
  they must identify the same mosque. For a new Google mosque, omit `mosqueId` and
  a UUID is generated. `MOSQUE_001` in the example is only an example ID.
- A new Google link stores only its Place ID in `mosques`. `mosqueName` in the
  schedule must be independently supplied by the user/OCR, not copied from Google.
  The API does not fetch Google details when saving.
- All five prayers are required. Times use local `HH:mm` (24-hour); either azaan or
  jamaat may be null, but not both. Estimated azaan requires an azaan time.
- `jummaTimes` supports up to ten congregations with unique sequences (1–10);
  an empty array is allowed. Returned sequences are sorted.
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
