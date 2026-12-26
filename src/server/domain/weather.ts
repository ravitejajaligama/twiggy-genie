import { CITIES, type Point } from "./geo.ts";

export type Mood = "rain" | "hot" | "cold";
export interface Weather { condition: string; temperature_c: number; mood: Mood | null; source: string }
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

export function readWeather(code: number, celsius: number, source = "Open-Meteo"): Weather {
  const condition = conditionOf(code);
  const mood: Mood | null = condition === "rain" || condition === "thunderstorm" ? "rain" : celsius >= 32 ? "hot" : celsius <= 20 ? "cold" : null;
  return { condition, temperature_c: Math.round(celsius), mood, source };
}

const get = async (url: string) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`answered ${res.status}`);
  return res;
};

/** wttr.in describes the sky in words, so they are turned back into the nearest weather code. */
export function codeOf(words: string): number {
  if (/thunder/i.test(words)) return 95;
  if (/snow|sleet|ice|blizzard/i.test(words)) return 71;
  if (/rain|drizzle|shower/i.test(words)) return 63;
  if (/fog|mist|haze|smoke/i.test(words)) return 45;
  return /cloud|overcast/i.test(words) ? 3 : 0;
}

/** Tried in order. Free services count requests per address, and a free host shares its address with many other apps. */
const SOURCES: [string, (at: Point) => Promise<[code: number, celsius: number]>][] = [
  ["Open-Meteo", async ({ lat, lng }) => {
    const { current } = (await (await get(`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lng}&current=temperature_2m,weather_code`)).json()) as any;
    return [current.weather_code, current.temperature_2m];
  }],
  ["wttr.in", async ({ lat, lng }) => {
    const [words, degrees] = (await (await get(`https://wttr.in/${lat},${lng}?m&format=%C|%t`)).text()).split("|");
    return [codeOf(words!), parseFloat(degrees!)];
  }],
];
/** What each source last said, for /api/health. */
export const weatherStatus: Record<string, string> = {};

/**
 * Current weather without an API key. Only the city centre is sent, never the user's address.
 * Weather is a nicety: if no source answers, suggestions go by the time of day alone.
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
  for (const [source, ask] of SOURCES) {
    try {
      const [code, celsius] = await ask(centre);
      if (!Number.isFinite(code) || !Number.isFinite(celsius)) throw new Error("sent something unreadable");
      weatherStatus[source] = "ok";
      return readWeather(code, celsius, source);
    } catch (error) {
      weatherStatus[source] = (error as Error).message.slice(0, 80);
    }
  }
  return null;
}
