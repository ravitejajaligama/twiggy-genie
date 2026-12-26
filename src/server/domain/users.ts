import { createHash, randomBytes, randomInt, scrypt, timingSafeEqual, type BinaryLike } from "node:crypto";
import { promisify } from "node:util";
import { z } from "zod";
import type { Db, Queryable } from "../db.ts";
import { DomainError } from "./errors.ts";
import { CITIES, distanceKm, resolveCity } from "./geo.ts";
import { normalizeAllergens, normalizeDiet, type Diet } from "./safety.ts";

export interface User {
  id: string; name: string; email: string | null;
  diet: Diet; allergens: string[]; city: string; address_line: string; lat: number; lng: number; budget: number | null;
}

const scryptAsync = promisify(scrypt) as (password: BinaryLike, salt: BinaryLike, length: number) => Promise<Buffer>;

const ALPHABET = "23456789abcdefghjkmnpqrstvwxyz"; // no look-alikes: models and people copy these
export const newId = (prefix: string, length = 12) =>
  `${prefix}_${Array.from({ length }, () => ALPHABET[randomInt(ALPHABET.length)]).join("")}`;

export const ProfileInput = z.object({
  diet: z.string().transform((v, ctx) => normalizeDiet(v) ?? (ctx.addIssue("diet must be veg, jain, eggetarian or nonveg"), z.NEVER)),
  allergens: z.array(z.string().max(40)).max(20).nullish().transform((v) => normalizeAllergens(v ?? [])),
  city: z.string().transform((v, ctx) => resolveCity(v) ?? (ctx.addIssue(`city must be one of ${Object.keys(CITIES).join(", ")}`), z.NEVER)),
  budget: z.coerce.number().positive().max(100_000).nullish().transform((v) => (v ? Math.floor(v) : null)),
  address_line: z.string().trim().min(3).max(200).nullish(),
  lat: z.number().nullish(),
  lng: z.number().nullish(),
});
export type ProfileInput = z.output<typeof ProfileInput>;

async function saveProfile(q: Queryable, userId: string, p: ProfileInput) {
  const centre = CITIES[p.city]!;
  const point = p.lat != null && p.lng != null ? { lat: p.lat, lng: p.lng } : centre;
  if (distanceKm(point, centre) > 40) throw new DomainError("INVALID_INPUT", `That location is not in ${p.city}.`);
  await q.query(
    `INSERT INTO profiles (user_id, diet, allergens, city, address_line, lat, lng, budget) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (user_id) DO UPDATE SET diet=$2, allergens=$3, city=$4, address_line=$5, lat=$6, lng=$7, budget=$8`,
    [userId, p.diet, p.allergens, p.city, p.address_line ?? "City centre", point.lat, point.lng, p.budget]);
}

export const Credentials = z.object({
  email: z.email().max(200).transform((v) => v.toLowerCase()),
  password: z.string().min(8, "password needs at least 8 characters").max(200),
});

export async function signUp(db: Db, name: string, creds: z.output<typeof Credentials>, profile: ProfileInput): Promise<string> {
  const salt = randomBytes(16);
  const hash = `${salt.toString("hex")}:${(await scryptAsync(creds.password, salt, 64)).toString("hex")}`;
  return db.tx(async (q) => {
    const id = newId("usr");
    const inserted = await q.query(
      "INSERT INTO users (id, email, password_hash, name) VALUES ($1,$2,$3,$4) ON CONFLICT (email) DO NOTHING RETURNING id",
      [id, creds.email, hash, name]);
    if (!inserted.length) throw new DomainError("EMAIL_TAKEN", "An account with this email already exists.");
    await saveProfile(q, id, profile);
    return id;
  });
}

const DUMMY_HASH = `${"00".repeat(16)}:${"00".repeat(64)}`;

export async function logIn(db: Db, creds: { email: string; password: string }): Promise<string> {
  const [user] = await db.query("SELECT id, password_hash FROM users WHERE email = $1", [creds.email.toLowerCase()]);
  // Hash even when the user is unknown, so response time does not reveal which emails exist.
  const [salt, expected] = (user?.password_hash ?? DUMMY_HASH).split(":").map((h: string) => Buffer.from(h, "hex"));
  const actual = await scryptAsync(creds.password, salt, 64);
  if (!timingSafeEqual(actual, expected) || !user) throw new DomainError("UNAUTHORIZED", "Wrong email or password.");
  return user.id;
}

/** A user without a login: the evals and "Try it without an account". */
export async function createEvalUser(db: Db, profile: ProfileInput, name = "Eval user"): Promise<string> {
  return db.tx(async (q) => {
    const id = newId("usr");
    await q.query("INSERT INTO users (id, name) VALUES ($1, $2)", [id, name]);
    await saveProfile(q, id, profile);
    return id;
  });
}

/** Public on purpose, for reviewers. It is an ordinary account with no rights beyond its own cart and orders. */
export const DEMO_LOGIN = { email: "demo@twiggy.example", password: "order-a-dosa" };
export const DEMO_PROFILE = { diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 500, address_line: "12 Residency Road" };

export async function ensureDemoUser(db: Db) {
  const profile = ProfileInput.parse(DEMO_PROFILE);
  const [existing] = await db.query("SELECT id FROM users WHERE email = $1", [DEMO_LOGIN.email]);
  if (existing) await updateProfile(db, existing.id, profile); // undo what the last visitor changed
  else await signUp(db, "Demo", DEMO_LOGIN, profile);
}

export const updateProfile = (db: Db, userId: string, profile: ProfileInput) => db.tx((q) => saveProfile(q, userId, profile));

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

export async function issueToken(q: Queryable, userId: string, kind: "session" | "mcp", days: number): Promise<string> {
  const token = `twg_${randomBytes(32).toString("base64url")}`;
  await q.query("INSERT INTO tokens (token_hash, user_id, kind, expires_at) VALUES ($1,$2,$3, now() + $4 * interval '1 day')",
    [sha256(token), userId, kind, days]);
  return token;
}
export const revokeToken = (q: Queryable, token: string) => q.query("DELETE FROM tokens WHERE token_hash = $1", [sha256(token)]);
export const revokeMcpTokens = (q: Queryable, userId: string) => q.query("DELETE FROM tokens WHERE user_id = $1 AND kind = 'mcp'", [userId]);

const USER_COLUMNS = "u.id, u.name, u.email, p.diet, p.allergens, p.city, p.address_line, p.lat, p.lng, p.budget";

export async function userByToken(q: Queryable, token: string | undefined): Promise<User | undefined> {
  if (!token) return undefined;
  const [user] = await q.query<User>(
    `SELECT ${USER_COLUMNS} FROM tokens t JOIN users u ON u.id = t.user_id JOIN profiles p ON p.user_id = u.id
     WHERE t.token_hash = $1 AND t.expires_at > now()`, [sha256(token)]);
  return user;
}
/** Always re-read before a decision that depends on the profile: allergens may have changed since the request began. */
export async function userById(q: Queryable, id: string): Promise<User> {
  const [user] = await q.query<User>(`SELECT ${USER_COLUMNS} FROM users u JOIN profiles p ON p.user_id = u.id WHERE u.id = $1`, [id]);
  if (!user) throw new DomainError("UNAUTHORIZED", "Unknown user.");
  return user;
}
