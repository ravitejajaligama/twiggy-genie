export interface Point { lat: number; lng: number }

export const CITIES: Record<string, Point> = {
  Bengaluru: { lat: 12.9716, lng: 77.5946 },
  Mumbai: { lat: 19.076, lng: 72.8777 },
  Delhi: { lat: 28.6139, lng: 77.209 },
  Hyderabad: { lat: 17.385, lng: 78.4867 },
  Chennai: { lat: 13.0827, lng: 80.2707 },
  Pune: { lat: 18.5204, lng: 73.8567 },
};
const ALIASES: Record<string, string> = { bangalore: "Bengaluru", bombay: "Mumbai", "new delhi": "Delhi", madras: "Chennai", poona: "Pune" };

export function resolveCity(input: string): string | undefined {
  const key = input.trim().toLowerCase();
  return ALIASES[key] ?? Object.keys(CITIES).find((c) => c.toLowerCase() === key);
}

const ROAD_FACTOR = 1.3; // roads are longer than the straight line
const RIDER_KMH = 25; // city average for a two-wheeler

export function distanceKm(a: Point, b: Point): number {
  const rad = Math.PI / 180;
  const h =
    Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lng - a.lng) * rad) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

export const travelMinutes = (km: number) => Math.ceil(((km * ROAD_FACTOR) / RIDER_KMH) * 60);

/** Dishes in one order cook in parallel, so the slowest one sets the prep time. */
export const etaMinutes = (prepMinutes: number[], km: number) => Math.max(0, ...prepMinutes) + travelMinutes(km);
