export class GooglePlacesError extends Error {}
export class GooglePlacesConfigurationError extends GooglePlacesError {}

function distanceKm(lat1, lon1, lat2, lon2) {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLon = (lon2 - lon1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 6371.0088 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function createGooglePlaces(apiKey) {
  return {
    async findNearby({ lat, lng, radiusKm }) {
      if (!apiKey) throw new GooglePlacesConfigurationError('GOOGLE_PLACES_API_KEY is not configured');

      let response;
      try {
        response = await fetch('https://places.googleapis.com/v1/places:searchNearby', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Goog-Api-Key': apiKey,
            'X-Goog-FieldMask': 'places.id,places.displayName,places.formattedAddress,places.location',
          },
          body: JSON.stringify({
            includedTypes: ['mosque'],
            maxResultCount: 20,
            rankPreference: 'DISTANCE',
            locationRestriction: { circle: { center: { latitude: lat, longitude: lng }, radius: radiusKm * 1000 } },
          }),
          signal: AbortSignal.timeout(5000),
        });
      } catch {
        throw new GooglePlacesError('Google Places request failed');
      }

      if (!response.ok) throw new GooglePlacesError(`Google Places returned ${response.status}`);
      let body;
      try {
        body = await response.json();
      } catch {
        throw new GooglePlacesError('Google Places returned invalid JSON');
      }
      return (body.places ?? []).flatMap(place => {
        const latitude = place.location?.latitude;
        const longitude = place.location?.longitude;
        if (!place.id || !place.displayName?.text || !Number.isFinite(latitude) || !Number.isFinite(longitude)) return [];
        const distance = distanceKm(lat, lng, latitude, longitude);
        if (distance > radiusKm) return [];
        return [{
          mosqueId: null,
          placeId: place.id,
          name: place.displayName.text,
          address: place.formattedAddress ?? null,
          latitude,
          longitude,
          distanceKm: distance,
          timingAvailable: false,
          source: 'google',
        }];
      });
    },
  };
}
