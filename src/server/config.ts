const env = process.env;
const num = (value: string | undefined, fallback: number) => {
  const n = Number(value);
  return value && Number.isFinite(n) ? n : fallback;
};

export const config = {
  port: num(env.PORT, 3000),
  databaseUrl: env.DATABASE_URL,
  /** Where the embedded Postgres keeps its files when DATABASE_URL is unset. */
  dataDir: env.PGLITE_DIR ?? ".data/pg",
  production: env.NODE_ENV === "production",
  confirmationTtlMinutes: num(env.CONFIRMATION_TTL_MINUTES, 10),
  /** Orders above this always need a second, separate yes. */
  reconfirmAbove: 2000,
  /** 1 = a full delivery takes about 3 minutes of real time. */
  simulatorSpeed: num(env.SIM_SPEED, 1),
};
