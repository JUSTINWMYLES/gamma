/**
 * client/app/src/games/shared/streetMatch.ts
 *
 * Shared types and free/open-source geospatial helpers for Street Match:
 *  - OpenFreeMap vector basemap style (no API key)
 *  - Mapillary v4 coverage tiles & nearest-image search (when MAPILLARY_TOKEN is set)
 *  - Komoot Photon (OpenStreetMap) place search & reverse geocoding (no API key)
 */

export type StockSceneKind =
  | "neon_crossing"
  | "desert_highway"
  | "alpine_lake"
  | "canal_bridge"
  | "suburban_sign"
  | "ancient_ruins"
  | "harbor_sails"
  | "cliff_village"
  | "foggy_loch"
  | "jungle_ruins"
  | "glacier_road"
  | "boardwalk_pier"
  | "red_rock_canyon"
  | "cobbled_alley"
  | "abandoned_plaza"
  | "lighthouse_point";

export interface StockLocationStep {
  label: string;
  caption: string;
  headingOffset: number;
}

export interface StockLocationItem {
  id: string;
  placeLabel: string;
  caption: string;
  lat: number;
  lng: number;
  scene: StockSceneKind;
  tags: string[];
  steps: StockLocationStep[];
}

export interface StreetSpot {
  provider: "mapillary" | "stock";
  imageId: string;
  lat: number;
  lng: number;
  centerX: number;
  centerY: number;
  zoom: number;
  stepIndex?: number;
  placeLabel: string;
}

export interface PublicPromptChoice {
  promptId: string;
  text: string;
}

export interface SpotRevealDetail {
  spotIndex: number;
  spotId: string;
  spot: StreetSpot;
  pickerId: string;
  pickerName: string;
  promptId: string;
  promptText: string;
  authorId: string;
  authorName: string;
  correctGuessers: { playerId: string; playerName: string; points: number }[];
  wrongGuessers: { playerId: string; playerName: string; guessedPromptId: string; guessedPromptText: string }[];
  pickerPoints: number;
}

export interface StandingsEntry {
  playerId: string;
  playerName: string;
  roundPoints: number;
  total: number;
  rank: number;
}

export interface PlaceSearchResult {
  label: string;
  sublabel?: string;
  lat: number;
  lng: number;
  stockLocation?: StockLocationItem;
}

export interface MapillaryImageHit {
  id: string;
  lat: number;
  lng: number;
  isPano: boolean;
  compassAngle?: number;
  thumbUrl?: string;
}

/** OpenFreeMap public OSM vector tile style — free, open-source, no API key. */
export const OPENFREEMAP_STYLE_URL = "https://tiles.openfreemap.org/styles/liberty";

/** Mapillary v4 public coverage vector tiles (sequences & image points). */
export function mapillaryCoverageTileUrl(token: string): string {
  return `https://tiles.mapillary.com/maps/vtp/mly1_public/2/{z}/{x}/{y}?access_token=${encodeURIComponent(token)}`;
}

export function formatCoordLabel(lat: number, lng: number): string {
  const ns = lat >= 0 ? "N" : "S";
  const ew = lng >= 0 ? "E" : "W";
  return `${Math.abs(lat).toFixed(3)}°${ns}, ${Math.abs(lng).toFixed(3)}°${ew}`;
}

/** Build a clean, de-duplicated place label from a Photon GeoJSON properties object. */
export function formatPhotonLabel(props: Record<string, unknown> | null | undefined): string {
  if (!props || typeof props !== "object") return "";
  const rawParts = [
    props.name,
    props.city ?? props.town ?? props.village ?? props.county,
    props.state,
    props.country,
  ];
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const raw of rawParts) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    parts.push(trimmed);
  }
  return parts.slice(0, 3).join(", ");
}

/** Search places worldwide via Komoot Photon (OpenStreetMap). */
export async function searchPlacesPhoton(
  query: string,
  signal?: AbortSignal,
): Promise<PlaceSearchResult[]> {
  const trimmed = query.trim();
  if (trimmed.length < 2) return [];
  try {
    const url = `https://photon.komoot.io/api/?q=${encodeURIComponent(trimmed)}&limit=6&lang=en`;
    const res = await fetch(url, { signal });
    if (!res.ok) return [];
    const body = (await res.json()) as {
      features?: Array<{
        geometry?: { coordinates?: [number, number] };
        properties?: Record<string, unknown>;
      }>;
    };
    const features = Array.isArray(body?.features) ? body.features : [];
    const results: PlaceSearchResult[] = [];
    for (const f of features) {
      const coords = f.geometry?.coordinates;
      if (!Array.isArray(coords) || coords.length < 2) continue;
      const [lng, lat] = coords;
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
      const label = formatPhotonLabel(f.properties) || formatCoordLabel(lat, lng);
      results.push({ label, lat, lng });
    }
    return results;
  } catch {
    return [];
  }
}

/** Reverse-geocode coordinates into a readable location name via Photon. */
export async function reverseGeocodePhoton(
  lat: number,
  lng: number,
  signal?: AbortSignal,
): Promise<string> {
  try {
    const url = `https://photon.komoot.io/reverse?lat=${encodeURIComponent(lat.toFixed(5))}&lon=${encodeURIComponent(lng.toFixed(5))}&lang=en`;
    const res = await fetch(url, { signal });
    if (!res.ok) return formatCoordLabel(lat, lng);
    const body = (await res.json()) as {
      features?: Array<{ properties?: Record<string, unknown> }>;
    };
    const first = body?.features?.[0]?.properties;
    const label = formatPhotonLabel(first);
    return label || formatCoordLabel(lat, lng);
  } catch {
    return formatCoordLabel(lat, lng);
  }
}

/** Search built-in stock locations by name or tags. */
export function searchStockLocations(
  query: string,
  stockLocations: readonly StockLocationItem[],
): PlaceSearchResult[] {
  const q = query.trim().toLowerCase();
  if (!q) {
    return stockLocations.slice(0, 6).map((loc) => ({
      label: loc.placeLabel,
      sublabel: loc.caption,
      lat: loc.lat,
      lng: loc.lng,
      stockLocation: loc,
    }));
  }
  const tokens = q.split(/\s+/).filter(Boolean);
  const scored: { loc: StockLocationItem; score: number }[] = [];
  for (const loc of stockLocations) {
    const hay = `${loc.placeLabel} ${loc.caption} ${loc.tags.join(" ")}`.toLowerCase();
    let score = 0;
    for (const t of tokens) {
      if (loc.placeLabel.toLowerCase().includes(t)) score += 3;
      else if (hay.includes(t)) score += 1;
    }
    if (score > 0) scored.push({ loc, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, 6).map(({ loc }) => ({
    label: loc.placeLabel,
    sublabel: loc.caption,
    lat: loc.lat,
    lng: loc.lng,
    stockLocation: loc,
  }));
}

/** Squared angular distance helper for ranking nearby Mapillary hits. */
function distSq(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const dLat = lat1 - lat2;
  const dLng = (lng1 - lng2) * Math.cos(((lat1 + lat2) * Math.PI) / 360);
  return dLat * dLat + dLng * dLng;
}

/**
 * Query Mapillary Graph API v4 for the best street-level image near `(lat, lng)`.
 * Tries a tight bbox first (~250m), expanding to ~1.5km if needed (stays well
 * under Mapillary's 0.01 sq-deg bbox limit). Prefers 360° panoramas when close.
 */
export async function findNearestMapillaryImage(
  lat: number,
  lng: number,
  token: string,
  signal?: AbortSignal,
): Promise<MapillaryImageHit | null> {
  const deltas = [0.0022, 0.012];
  for (const d of deltas) {
    const minLng = Math.max(-180, lng - d);
    const maxLng = Math.min(180, lng + d);
    const minLat = Math.max(-85, lat - d);
    const maxLat = Math.min(85, lat + d);
    const bbox = `${minLng.toFixed(6)},${minLat.toFixed(6)},${maxLng.toFixed(6)},${maxLat.toFixed(6)}`;
    const url =
      `https://graph.mapillary.com/images?access_token=${encodeURIComponent(token)}` +
      `&fields=id,geometry,is_pano,compass_angle,thumb_1024_url` +
      `&bbox=${bbox}&limit=30`;
    try {
      const res = await fetch(url, { signal });
      if (!res.ok) continue;
      const body = (await res.json()) as {
        data?: Array<{
          id?: string;
          geometry?: { coordinates?: [number, number] };
          is_pano?: boolean;
          compass_angle?: number;
          thumb_1024_url?: string;
        }>;
      };
      const items = Array.isArray(body?.data) ? body.data : [];
      const hits: MapillaryImageHit[] = [];
      for (const item of items) {
        const coords = item.geometry?.coordinates;
        if (!item.id || !Array.isArray(coords) || coords.length < 2) continue;
        const [iLng, iLat] = coords;
        if (!Number.isFinite(iLat) || !Number.isFinite(iLng)) continue;
        hits.push({
          id: String(item.id),
          lat: iLat,
          lng: iLng,
          isPano: Boolean(item.is_pano),
          compassAngle: typeof item.compass_angle === "number" ? item.compass_angle : undefined,
          thumbUrl: typeof item.thumb_1024_url === "string" ? item.thumb_1024_url : undefined,
        });
      }
      if (hits.length === 0) continue;

      hits.sort((a, b) => {
        // Prefer panoramas unless a flat image is drastically closer
        const da = distSq(lat, lng, a.lat, a.lng) * (a.isPano ? 0.55 : 1);
        const db = distSq(lat, lng, b.lat, b.lng) * (b.isPano ? 0.55 : 1);
        return da - db;
      });
      return hits[0];
    } catch {
      if (signal?.aborted) return null;
    }
  }
  return null;
}

/** Fetch a fallback static thumbnail URL for a Mapillary image ID. */
export async function fetchMapillaryImageMeta(
  imageId: string,
  token: string,
  signal?: AbortSignal,
): Promise<{ thumbUrl: string | null; lat?: number; lng?: number }> {
  try {
    const url =
      `https://graph.mapillary.com/${encodeURIComponent(imageId)}` +
      `?access_token=${encodeURIComponent(token)}&fields=thumb_2048_url,thumb_1024_url,geometry`;
    const res = await fetch(url, { signal });
    if (!res.ok) return { thumbUrl: null };
    const body = (await res.json()) as {
      thumb_2048_url?: string;
      thumb_1024_url?: string;
      geometry?: { coordinates?: [number, number] };
    };
    const coords = body?.geometry?.coordinates;
    return {
      thumbUrl: body?.thumb_2048_url ?? body?.thumb_1024_url ?? null,
      lng: Array.isArray(coords) ? coords[0] : undefined,
      lat: Array.isArray(coords) ? coords[1] : undefined,
    };
  } catch {
    return { thumbUrl: null };
  }
}

/** Quick-jump starter cities so players can immediately find rich Mapillary coverage. */
export const QUICK_JUMP_CITIES: readonly { label: string; lat: number; lng: number; zoom: number }[] = [
  { label: "Tokyo", lat: 35.6595, lng: 139.7004, zoom: 14 },
  { label: "New York", lat: 40.758, lng: -73.9855, zoom: 14 },
  { label: "Paris", lat: 48.8566, lng: 2.3522, zoom: 14 },
  { label: "London", lat: 51.5074, lng: -0.1278, zoom: 14 },
  { label: "Venice", lat: 45.438, lng: 12.3359, zoom: 14.5 },
  { label: "Sydney", lat: -33.8568, lng: 151.2153, zoom: 14 },
  { label: "Reykjavik", lat: 64.1466, lng: -21.9426, zoom: 13.5 },
];
