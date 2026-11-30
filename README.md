# Salah Time backend

Plain JavaScript Node.js and MySQL API for nearby mosques. It searches community-contributed mosque locations first. If none are nearby, or `discover=true` is requested, it uses Google Places Nearby Search and joins results by Place ID. Google names, addresses, and coordinates are returned to the client but are not saved in MySQL.

## Setup

1. Run `sql/001_init.sql` against MySQL 8.0 or newer.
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

The `mosques` table can hold a Google Place ID alone, allowing a later clock-image submission to attach timings without copying Google listing data. Name, address, and coordinates may be filled only from independently contributed data. The clock-image upload and submission endpoint are a separate implementation step.

The mobile UI must show Google's required attribution when displaying Google-sourced results. A Google-only mosque with timings but no independently contributed location still requires Google discovery to appear in a geographic search. Restrict the server key to Places API (New), set a billing budget and quota, and keep it out of the mobile app.

## Clock image upload

Set `AWS_REGION` and `S3_BUCKET` in `.env`. The bucket policy grants public HTTPS reads for `clock-images/*` and `mosque-images/*`. Public listing and writes are not granted. On EC2, give the instance role `s3:PutObject` for those prefixes. Locally, the AWS SDK uses your configured AWS credentials. Do not put AWS access keys in the mobile app.

Send one JPEG, PNG, WebP, HEIC, or HEIF image (up to 8 MB) as the `image` field. This leaves room for multipart headers under API Gateway's 10 MB request limit:

```sh
curl -F 'image=@clock.jpg' http://localhost:3000/v1/images
```

`POST /v1/images` returns HTTP 201 with `imageId` and a permanent public S3 `url`. Save the `imageId` with the future timing submission. `GET /v1/images/{imageId}/url` returns the same public URL; it does not check whether the object exists. The existing upload endpoint stores files under `clock-images/`; `mosque-images/` is reserved for mosque photos. URLs remain usable while the objects exist at the same bucket and key.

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
