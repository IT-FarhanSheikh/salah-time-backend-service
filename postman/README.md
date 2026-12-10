# Salah Time API collection

Base URL: **https://9p53hqhktl.execute-api.ap-southeast-2.amazonaws.com**

Import `Salah-Time.postman_collection.json` and
`Sydney.local.postman_environment.json` into Postman, then select **Salah Time —
Sydney Development**. The local environment includes the active development
bearer token. Share it only with authorized developers; it is excluded from Git.
`Sydney.postman_environment.json` is a blank template for other environments.

The collection includes health, nearby discovery, forced Google discovery,
image upload, image URL lookup, public image viewing, coordinate validation,
missing-token rejection, and browser CORS preflight.

For upload, choose a file under **Body → form-data → image**, or set `imageFile`
to an absolute local path. A 1-pixel PNG is included under `fixtures/sample.png`
for automated smoke checks. Upload sets `imageId` and `imageUrl` for subsequent
requests. Do not set multipart Content-Type manually; Postman adds the boundary.
Image uploads accept JPEG, PNG, WebP, HEIC, and HEIF, up to 8 MiB.

The Google key is currently unset, so `expectedNearbyStatus` is `503`. Once the
key is configured on the server, change that variable to `200`. A successful
nearby response has `data` and `discoverySource`. OCR and timing-submission
endpoints are not implemented and are not included.

Run from the backend directory:

```sh
/Users/farhansheikh/.local/bin/postman collection run \
  postman/Salah-Time.postman_collection.json \
  -e postman/Sydney.local.postman_environment.json --no-report-events
```

Frontend example (the token is supplied separately by your development setup):

```js
const baseUrl = 'https://9p53hqhktl.execute-api.ap-southeast-2.amazonaws.com';
const response = await fetch(`${baseUrl}/v1/mosques/nearby?lat=17.3991&lng=78.4132`, {
  headers: { Authorization: `Bearer ${devApiToken}` },
});
const result = await response.json();
```

No AWS keys or IAM signing are needed by the frontend. This shared token gates
development access; production should use individual user authentication. S3
image viewing needs no token and its URLs do not expire while the object remains.

Verified on 28 November 2026: 9 requests and 17 assertions passed through the
public gateway; 11 backend tests passed. Origin certificate renewal dry run passed.

## Google place photos

Nearby/discover requests save the first available photo name into `photoName`.
The new **Resolve Google place photo** request uses it and saves `googlePhotoUrl`.
It skips itself when Google is unconfigured, no place has a photo, or discovery
has not been run. Display the matching nearby photo's `authorAttributions` along
with the image. Photo names can expire; refresh discovery rather than reusing a
404 reference. Photo resolution can incur Google charges.

Photo support was tested locally on 1 December 2026: 18 backend tests passed.
The previously recorded public-gateway verification predates this feature; live
photo verification still needs deployment and a configured Places API key.

Prayer schedules: open **Prayer schedules (writes to database) → Save mosque
prayer times**. Replace the example identifiers/name with real user-submitted data
before sending. Omit `mosqueId` for a new Google mosque. This PUT request stores
the complete payload in MySQL; subsequent nearby results include the active
`prayerSchedule`. It requires migration `002_prayer_schedules.sql`. Do not run
this write folder against the deployed API with placeholder mosque identifiers.

**OCR flow:** Upload image now requests extraction and captures `ocr.draft` as the
`prayerScheduleDraft` environment variable. Review the draft against the image,
then copy its `prayerTimes`, `jummaTimes`, `source` and `imageUrl` into Save mosque
prayer times. Fill the mosque identity, timezone and effective dates yourself;
the collection deliberately does not save OCR output automatically. A successful
upload may have `ocr.status=unavailable` until the selected OCR provider is configured.
For English, Urdu, Arabic and Hindi, configure `OCR_PROVIDER=google-vision` and
`GOOGLE_VISION_API_KEY`. Urdu recognition is experimental upstream and always
requires user review. The request and save payload remain the same for all languages.

Upload image now extracts both azaan and jamaat in one request without `timeType`.
Check each detected candidate’s `type` (`azaan`, `jamaat`, or null). Ambiguous
columns and missing values require manual review; no second time is fabricated.

Prayer responses use arrays: `prayerTimes` entries include `namazName`, `azaan`,
`jamaat`, and `isAzaanEstimated`; Jumma entries also include `namazName: "jumma"`
and `sequence`. Iterate these entries to render the form. `detectedTimes` is an
array of `{ namazName, times }` candidate groups. The save request accepts these
arrays directly after review, while legacy prayer-name objects remain accepted.
Nearby schedules return the same array format, including older database records.

**Get mosque by Place ID:** run nearby first to capture the collection variable
`placeId`, then send `GET /v1/mosques/by-place-id/{{placeId}}`. You can set the
variable manually. Returns one mosque with its active `prayerSchedule`, photos
and identity; it does not require location coordinates or write to the database.

**Compare Gemini:** select the same `imageFile` for **Upload image** and **Upload
image with Gemini**. The latter sends `POST /v1/gemini/upload?extractTimings=true`
and captures `geminiPrayerScheduleDraft` separately from the Vision request's
`prayerScheduleDraft`. Compare candidate times, warnings, typed draft fields and
`ocr.usage`; each request stores its own S3 image. Both responses require review
before using the save request. No timings are written by either upload.

**Compare Claude Haiku:** use **Upload image with Claude Haiku** with the same
`imageFile` as the Vision and Gemini requests. It calls `POST /v1/claude/upload`,
captures `claudePrayerScheduleDraft` and `claudeTokenUsage`, and uses the same
backend bearer token. The backend needs ANTHROPIC_API_KEY; never add that key to
Postman. Each upload stores a separate S3 object. No upload request saves timings.

**Users/history:** migration `003_users_and_history.sql` creates the profile and
history tables. In **Users and timing history**, run **Create user** with a real
test username and international phone number. This writes to MySQL and captures
`userId`. **Get user by ID** and **Get user timing history** are read-only. The
Save mosque prayer times payload now includes `userId: "{{userId}}"` so a confirmed
save creates history. Uploads never create history. History is newest-first; pass
the returned `nextCursor` as `cursor` for another page. Do not run user creation
against a deployed API with the placeholder phone number.

Nearby/discovery list items and Place ID details include top-level `prayerTimes`,
`jummaTimes`, and `timezone` from the active saved schedule. Iterate by `namazName`.
When no schedule is active, both arrays are empty, timezone is null and
timingAvailable is false. The full `prayerSchedule` remains included.

User profiles require `deviceId` in POST /v1/users. Set the deviceId environment variable
to a stable installation ID; GET /v1/users/{{deviceId}} restores the profile without
a login flow. History and timing saves continue to use the returned userId. Apply
sql/004_user_device_id.sql after migration 003 before running these requests.
