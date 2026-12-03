export class GooglePlacesError extends Error {}
export class GooglePlacesConfigurationError extends GooglePlacesError {}
export class GooglePlaceNotFoundError extends GooglePlacesError {}
export class GooglePhotoUnavailableError extends GooglePlacesError {}

export const PHOTO_NAME_PATTERN = '^places/[A-Za-z0-9_-]+/photos/[A-Za-z0-9_-]+$';
const PHOTO_NAME_REGEX = new RegExp(PHOTO_NAME_PATTERN);
const BASE_URL = 'https://places.googleapis.com/v1/';

function distanceKm(lat1, lon1, lat2, lon2) {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLon = (lon2 - lon1) * rad;
  const a = Math.min(1, Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2);
  return 6371.0088 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function mapPlace(place) {
  const latitude = place?.location?.latitude;
  const longitude = place?.location?.longitude;
  if (!place?.id || !place.displayName?.text || !Number.isFinite(latitude) || !Number.isFinite(longitude)) {
    throw new GooglePlacesError('Google Places returned invalid place details');
  }
  return {
    mosqueId: null, placeId: place.id, name: place.displayName.text,
    address: place.formattedAddress ?? null, latitude, longitude,
    timingAvailable: false, source: 'google',
    photos: (Array.isArray(place.photos) ? place.photos : [])
      .filter(photo => typeof photo?.name === 'string' && PHOTO_NAME_REGEX.test(photo.name))
      .map(({ name, widthPx, heightPx, authorAttributions }) => ({
        name, widthPx, heightPx,
        authorAttributions: Array.isArray(authorAttributions) ? authorAttributions : [],
      })),
  };
}

export function createGooglePlaces(apiKey, { fetchImpl = fetch } = {}) {
  async function request(url, options = {}, photo = false) {
    if (!apiKey) throw new GooglePlacesConfigurationError('GOOGLE_PLACES_API_KEY is not configured');
    let response;
    try {
      response = await fetchImpl(url, {
        ...options,
        headers: { ...options.headers, 'X-Goog-Api-Key': apiKey },
        signal: AbortSignal.timeout(5000),
        redirect: 'error',
      });
    } catch {
      throw new GooglePlacesError('Google Places request failed');
    }
    if (photo && [400, 404].includes(response.status)) throw new GooglePhotoUnavailableError('Photo reference is unavailable');
    if (!photo && response.status === 404) throw new GooglePlaceNotFoundError('Place not found');
    if (!response.ok) throw new GooglePlacesError(`Google Places returned ${response.status}`);
    try {
      return await response.json();
    } catch {
      throw new GooglePlacesError('Google Places returned invalid JSON');
    }
  }

  return {
    async findNearby({ lat, lng, radiusKm }) {
      const body = await request(`${BASE_URL}places:searchNearby`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-FieldMask': 'places.id,places.displayName,places.formattedAddress,places.location,places.photos',
        },
        body: JSON.stringify({
          includedTypes: ['mosque'],
          maxResultCount: 20,
          rankPreference: 'DISTANCE',
          locationRestriction: { circle: { center: { latitude: lat, longitude: lng }, radius: radiusKm * 1000 } },
        }),
      });
      if (!body || !Array.isArray(body.places ?? [])) throw new GooglePlacesError('Google Places returned invalid places');
      return (body.places ?? []).flatMap(place => {
        const latitude = place?.location?.latitude;
        const longitude = place?.location?.longitude;
        if (!place?.id || !place.displayName?.text || !Number.isFinite(latitude) || !Number.isFinite(longitude)) return [];
        const distance = distanceKm(lat, lng, latitude, longitude);
        if (distance > radiusKm) return [];
        return [{ ...mapPlace(place), distanceKm: distance }];
      });
    },
    async getByPlaceId(placeId) {
      let place;
      try {
        place = await request(`${BASE_URL}places/${encodeURIComponent(placeId)}`, {
          method: 'GET',
          headers: { 'X-Goog-FieldMask': 'id,displayName,formattedAddress,location,photos,types' },
        });
      } catch (error) {
        if (error instanceof GooglePlaceNotFoundError) return null;
        throw error;
      }
      if (place?.id !== placeId || !Array.isArray(place.types)) throw new GooglePlacesError('Google Places returned invalid place details');
      if (!place.types.includes('mosque')) return null;
      return mapPlace(place);
    },
    async getPhotoUrl({ name, maxWidthPx, maxHeightPx }) {
      const url = new URL(`${name.split('/').map(encodeURIComponent).join('/')}/media`, BASE_URL);
      url.searchParams.set('skipHttpRedirect', 'true');
      if (maxWidthPx == null && maxHeightPx == null) maxWidthPx = 800;
      if (maxWidthPx != null) url.searchParams.set('maxWidthPx', maxWidthPx);
      if (maxHeightPx != null) url.searchParams.set('maxHeightPx', maxHeightPx);
      const body = await request(url.toString(), {}, true);
      let photoUrl;
      try { photoUrl = new URL(body.photoUri); } catch { throw new GooglePlacesError('Google Places returned an invalid photo URL'); }
      if (photoUrl.protocol !== 'https:' || photoUrl.username || photoUrl.password) {
        throw new GooglePlacesError('Google Places returned an invalid photo URL');
      }
      return { url: photoUrl.toString() };
    },
  };
}
