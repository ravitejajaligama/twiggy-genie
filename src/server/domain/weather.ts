import { CITIES } from "./geo.ts";

export type Mood = "rain" | "hot" | "cold";
export interface Weather { condition: string; temperature_c: number; mood: Mood | null }
/** Injected, so tests and evals do not depend on the sky. */
export type WeatherOf = (city: string) => Promise<Weather | null>;

const FRESH_MS = 30 * 60_000;
const RETRY_MS = 2 * 60_000;
const TIMEOUT_MS = 2500;
const cache = new Map<string, { until: number; weather: Promise<Weather | null> }>();

/** WMO weather codes, as Open-Meteo reports them. */
function conditionOf(code: number): string {
  if (code >= 95) return "thunderstorm";
  if ((code >= 51 && code <= 67) || (code >= 80 && code <= 82)) return "rain";
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return "snow";
  if (code === 45 || code === 48) return "fog";
  return code >= 2 ? "cloudy" : "clear";
}

export function readWeather(code: number, celsius: number): Weather {
  const condition = conditionOf(code);
  const mood: Mood | null = condition === "rain" || condition === "thunderstorm" ? "rain" : celsius >= 32 ? "hot" : celsius <= 20 ? "cold" : null;
  return { condition, temperature_c: Math.round(celsius), mood };
}

/**
 * Current weather from Open-Meteo, which needs no key. Only the city centre is sent, never the user's
 * address. Weather is a nicety: if it is slow or down, suggestions go by the time of day alone.
 */
export const currentWeather: WeatherOf = (city) => {
  const known = cache.get(city);
  if (known && known.until > Date.now()) return known.weather;
  const entry = { until: Date.now() + FRESH_MS, weather: fetchWeather(city) };
  void entry.weather.then((w) => { if (!w) entry.until = Date.now() + RETRY_MS; });
  cache.set(city, entry);
  return entry.weather;
};

async function fetchWeather(city: string): Promise<Weather | null> {
  const centre = CITIES[city];
  if (!centre) return null;
  try {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${centre.lat}&longitude=${centre.lng}&current=temperature_2m,weather_code`;
    const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    const now = ((await res.json()) as any)?.current;
    return typeof now?.weather_code === "number" && typeof now.temperature_2m === "number" ? readWeather(now.weather_code, now.temperature_2m) : null;
  } catch {
    return null;
  }
}
