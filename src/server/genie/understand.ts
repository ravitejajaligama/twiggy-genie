/**
 * Deterministic reading of a user message. The model never decides these things:
 * which limits the user stated, whether they said yes, and whether there is enough to act on.
 */
import { ALLERGEN_WORDS, normalizeAllergens, type Diet } from "../domain/safety.ts";
import type { Mood } from "../domain/weather.ts";

export interface Stated {
  avoid_allergens: string[];
  diet?: Diet;
  /** "I'm vegetarian" lasts for the chat; "a veg dinner" is about this message only. */
  dietIsPersonal?: boolean;
  max_total?: number;
  max_eta_minutes?: number;
}

const words = (text: string) => text.toLowerCase().replace(/[’']/g, "'").match(/[\p{L}\p{N}'_]+/gu) ?? [];
const singular = (w: string) => (w.length > 3 && w.endsWith("s") ? w.slice(0, -1) : w);

/** After "no" or "without", dish-like words ("no paneer") are a taste, not an allergy. After "allergic to" they count. */
const TASTE_WORDS = new Set(["paneer", "butter", "cheese", "crab", "fish"]);
const FILLER = new Set(["and", "or", "any", "the", "all", "to", "also", "tree", "no", "of", "kinds", "aur", "ya"]);

function allergensIn(text: string): string[] {
  const w = words(text);
  const found = new Set<string>();
  const take = (start: number, step: 1 | -1, severe: boolean) => {
    for (let i = start; i >= 0 && i < w.length; i += step) {
      const word = singular(w[i]!);
      if (word === "nut" && w[i - 1] === "tree") found.add("tree_nut");
      else if (ALLERGEN_WORDS.includes(word) && (severe || !TASTE_WORDS.has(word))) found.add(word);
      else if (!FILLER.has(w[i]!)) return;
    }
  };
  w.forEach((word, i) => {
    if (["no", "without", "avoid", "bina", "minus"].includes(word)) take(i + 1, 1, false);
    if (["allergic", "allergy", "allergies", "intolerant"].includes(word)) {
      take(i + 1, 1, true); // "allergic to soy and eggs"
      take(i - 1, -1, true); // "peanut allergy"
      if (w[i - 1] === "se") take(i - 2, -1, true); // "mujhe peanut se allergy hai"
    }
    if (["free", "nahi", "nahin", "mat"].includes(word)) take(i - 1, -1, false); // "gluten free", "peanut nahi"
  });
  return normalizeAllergens([...found]);
}

function dietIn(text: string): Pick<Stated, "diet" | "dietIsPersonal"> {
  const t = text.toLowerCase().replace(/non[\s-]*veg(etarian)?/g, "nonveg");
  const diet: Diet | undefined = /\bjain\b/.test(t) ? "jain"
    : /\b(vegan|vegetarian|pure veg|only veg|veg only|shakahari|veg)\b/.test(t) && !/\bnonveg\b/.test(t) ? "veg"
    : /\beggetarian\b/.test(t) ? "eggetarian" : undefined;
  if (!diet) return {};
  return { diet, dietIsPersonal: /\b(i am|i'm|im|we are|we're|main|mai|hum)\b[^.,!?]{0,20}\b(jain|veg|vegan|vegetarian|eggetarian|shakahari)\b/.test(t) };
}

function moneyIn(text: string): number | undefined {
  const t = text.toLowerCase().replace(/(\d),(\d{3})/g, "$1$2");
  const n = String.raw`(?:rs\.?|inr|₹|rupees)?\s*(\d{2,6})(?!\d)(?!\s*(?:min|km|star|g\b|%|pm|am))`;
  const patterns = [
    new RegExp(String.raw`\b(?:under|below|within|less than|cheaper than|max(?:imum)?|up ?to|at most|not more than|no more than|budget(?: is| of| to)?|limit(?: is| of| to)?)\s*(?:of\s*)?${n}`),
    /(?:rs\.?|inr|₹)?\s*(\d{2,6})\s*(?:rs\.?|rupees|rupaye|₹)?\s*(?:tak|ke andar|se kam|ke neeche|max|or less)\b/,
    new RegExp(String.raw`\b(?:raise|increase|change|set|make)\b.{0,25}\b(?:budget|limit)\b.{0,10}${n}`),
  ];
  for (const p of patterns) {
    const m = t.match(p);
    // "under 300 each" limits a dish, not the order; the model can pass that as max_price.
    if (m && !/^\s*(?:rs\.?|rupees)?\s*(?:each|per|apiece|a plate)/.test(t.slice(m.index! + m[0].length))) return Number(m[1]);
  }
  return undefined;
}

function etaIn(text: string): number | undefined {
  const t = text.toLowerCase();
  if (/\bhalf an hour\b|\baadhe ghante\b/.test(t)) return 30;
  if (/\b(?:in|within|under) an hour\b/.test(t)) return 60;
  const m = t.match(/(\d{1,3})\s*-?\s*(?:min|mins|minute|minutes|minat)\b/);
  return m ? Number(m[1]) : undefined;
}

export function readLimits(text: string): Stated {
  const allergens = allergensIn(text);
  if (/\bvegan\b/i.test(text)) allergens.push("dairy");
  return { avoid_allergens: normalizeAllergens(allergens), ...dietIn(text), max_total: moneyIn(text), max_eta_minutes: etaIn(text) };
}

// ---------- yes ----------

const YES = /^(yes|yeah|yep|yup|ya|sure|ok|okay|confirm|confirmed|go ahead|do it|place it|place the order|place order|order it|please do|sounds good|looks good|perfect|haan|han|haa|ha|ji|theek hai|thik hai|kar do|order kar do|bilkul|chalo)\b/;
const NOT_YES = /\b(no|not|don'?t|dont|never|wait|hold|stop|but|instead|except|change|swap|replace|remove|add|make it|less|more|extra|cancel|only if|nahi|nahin|mat|ruko|lekin|badal|hata)\b|\?|\d/;

/**
 * True only for a plain yes. "Yes, but make it two" is an edit, so it returns false and the user
 * gets a fresh preview. Being too strict costs one extra question; being too loose costs an order.
 */
export function isPlainYes(text: string): boolean {
  const t = text.toLowerCase().replace(/[’']/g, "'").replace(/[^\p{L}\p{N}'?\s]/gu, " ").replace(/\s+/g, " ").trim();
  return t.split(" ").length <= 9 && YES.test(t) && !NOT_YES.test(t);
}
export const isPlainNo = (text: string) => /^\s*(no|nope|nah|nahi|nahin|not now|cancel that|don'?t|stop|ruko|mat karo)\b/i.test(text) && text.split(/\s+/).length <= 6;

// ---------- language ----------

export const isHinglish = (t: string) => /\b(mujhe|kuch|kuchh|chahiye|chaiye|karo|kar do|mangwa|manga|haan|nahi|hai|bhai|yaar|teekha|wala|wali|kya|khana|bhook|theek)\b/i.test(t);

/** Models drift into Hinglish because the topic is Indian food, so code names the language. Newest message first; a bare "yes" says nothing. */
export function replyLanguage(messages: string[]): string {
  const telling = messages.find((m) => isHinglish(m) || /\p{Script=Devanagari}/u.test(m) || words(m).length > 2) ?? "";
  if (/\p{Script=Devanagari}/u.test(telling)) return "Hindi, in Devanagari script";
  return isHinglish(telling) ? "Hinglish, in Latin script" : "English only, with no Hindi words except dish names";
}

// ---------- ask or act ----------

export type Decision = { action: "act" } | { action: "ask"; why: string };

const POINTS_BACK = /\b(make (it|that|them)|the same|another one|one more|double it|swap|replace|remove it|the (first|second|third|last) one|do kar do|ek aur|instead of)\b/i;

/** Words that ask for food without saying anything about it. */
const VAGUE = new Set(("a an the i i'm im am me my we us our you your it its is are be was to of for with and or in on at from by so very really just please pls some something " +
  "anything any thing things stuff food foods eat eating hungry starving order ordering get give bring want wanna need like would could can will should have having let let's lets find show nice good great " +
  "tasty yummy delicious amazing awesome dish dishes meal meals item now today tonight here there this that dinner lunch breakfast snack office home family friends place plate plates " +
  "kuch kuchh khana khane khaana bhook bhookh lagi lag rahi hai hain mujhe mujhko mere mera liye chahiye chaiye karo kar do de dena dedo mangwa mangao mangwana manga accha achha acha badhiya ka ki ke ko se bhai yaar aur wala wali").split(" "));

export const contentWords = (text: string) => words(text).filter((w) => !VAGUE.has(w));

/**
 * Ask when acting would be a guess: the message points back at something that does not exist, or
 * nothing is left of it once filler is removed. Otherwise act; a preview still comes before any order.
 */
export function decide(text: string, s: { cartEmpty: boolean; hasHistory: boolean }): Decision {
  if (s.hasHistory || !s.cartEmpty) return { action: "act" }; // the context disambiguates
  if (POINTS_BACK.test(text)) return { action: "ask", why: "The message refers to an earlier dish, but the cart is empty and this chat has no earlier request." };
  if (!contentWords(text).length) return { action: "ask", why: "The message names no dish, cuisine, taste, price or time." };
  return { action: "act" };
}

/** "What do you have?" or "suggest something" wants a choice. Anything else that finds an exact match wants an order. */
export const wantsOptions = (text: string) => asksForWeatherFood(text) || /\?|\b(suggest|recommend|options?|show|list|menu|which|what|compare|kya|batao|dikhao)\b/i.test(text);

// ---------- weather ----------

/** The weather as the user describes it: "it's raining", "bahut garmi hai". Food can be hot too, so "hot" alone does not count. */
export function weatherIn(text: string): Mood | undefined {
  const t = text.toLowerCase();
  if (/\b(rain|rains|raining|rainy|monsoon|baa?rish)\b/.test(t)) return "rain";
  if (/\b(garmi|heat ?wave|(hot|sunny) (day|weather|outside|afternoon)|(so|very|too) hot (today|outside))\b/.test(t)) return "hot";
  if (/\b(thand|sardi|winter|chilly|(cold|cool) (day|weather|outside|evening|night)|(so|very|too) cold (today|outside))\b/.test(t)) return "cold";
  return undefined;
}
export const asksForWeatherFood = (text: string) => weatherIn(text) !== undefined || /\b(weather|mausam)\b/i.test(text);
