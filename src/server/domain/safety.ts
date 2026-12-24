/**
 * The only place that decides whether a dish is safe for a user. Search, cart, preview and
 * place_order all call `violations`, so no caller (or prompt) can skip it.
 */
export const DIETS = ["jain", "veg", "eggetarian", "nonveg"] as const; // strictest first
export type Diet = (typeof DIETS)[number];

export interface SafetyDish {
  name: string;
  veg_type: "veg" | "egg" | "nonveg";
  jain_friendly: boolean;
  allergens: string[];
}
export interface SafetyRules { diet: Diet; allergens: string[] }
export interface Violation { code: "ALLERGEN_BLOCKED" | "DIET_BLOCKED"; reason: string }

const DIET_ALIASES: Record<string, Diet> = {
  jain: "jain", veg: "veg", vegetarian: "veg", eggetarian: "eggetarian", egg: "eggetarian",
  nonveg: "nonveg", nonvegetarian: "nonveg",
};
export const normalizeDiet = (input: string): Diet | undefined => DIET_ALIASES[input.toLowerCase().replace(/[^a-z]/g, "")];

/** What people type, mapped to the dataset's allergen tags. */
const ALLERGEN_ALIASES: Record<string, string[]> = {
  peanut: ["peanut"], groundnut: ["peanut"], moongfali: ["peanut"], mungfali: ["peanut"],
  tree_nut: ["tree_nut"], treenut: ["tree_nut"], cashew: ["tree_nut"], almond: ["tree_nut"], walnut: ["tree_nut"],
  pistachio: ["tree_nut"], kaju: ["tree_nut"], badam: ["tree_nut"],
  nut: ["peanut", "tree_nut"],
  dairy: ["dairy"], milk: ["dairy"], lactose: ["dairy"], cheese: ["dairy"], paneer: ["dairy"], butter: ["dairy"], doodh: ["dairy"],
  gluten: ["gluten"], wheat: ["gluten"], maida: ["gluten"],
  soy: ["soy"], soya: ["soy"], egg: ["egg"], anda: ["egg"],
  shellfish: ["shellfish"], prawn: ["shellfish"], shrimp: ["shellfish"], crab: ["shellfish"], crustacean: ["shellfish"],
  seafood: ["shellfish", "fish"], fish: ["fish"],
};
export const ALLERGEN_WORDS = Object.keys(ALLERGEN_ALIASES);
const TAGGED = new Set(["peanut", "tree_nut", "dairy", "gluten", "soy", "egg", "shellfish"]);

export function normalizeAllergens(input: string[]): string[] {
  const out = new Set<string>();
  for (const raw of input) {
    const key = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
    if (!key || key === "none") continue;
    const singular = key.replace(/s$/, "");
    for (const tag of ALLERGEN_ALIASES[key] ?? ALLERGEN_ALIASES[singular] ?? [singular]) out.add(tag);
  }
  return [...out].sort();
}

/** Allergens the menu data does not tag. We can only match these against dish names, and we say so. */
export const unverifiableAllergens = (allergens: string[]) => allergens.filter((a) => !TAGGED.has(a));

/** Second line of defence if a dish is mislabelled: its name gives the allergen away. */
const NAME_HINTS: Record<string, RegExp> = {
  peanut: /peanut|groundnut/i, dairy: /paneer|butter|cheese|rasmalai|lassi/i, egg: /\begg\b|omelette/i,
  shellfish: /prawn|shrimp|crab|lobster/i, fish: /\bfish\b/i, soy: /\bsoya?\b/i, tree_nut: /cashew|almond|badam|kaju|pista/i,
};

function hasAllergen(dish: SafetyDish, allergen: string): boolean {
  if (dish.allergens.includes(allergen)) return true;
  const hint = NAME_HINTS[allergen];
  return hint ? hint.test(dish.name) : dish.name.toLowerCase().includes(allergen.replaceAll("_", " "));
}

function fitsDiet(dish: SafetyDish, diet: Diet): boolean {
  switch (diet) {
    case "jain": return dish.veg_type === "veg" && dish.jain_friendly;
    case "veg": return dish.veg_type === "veg";
    case "eggetarian": return dish.veg_type !== "nonveg";
    case "nonveg": return true;
  }
}

export function violations(dish: SafetyDish, rules: SafetyRules): Violation[] {
  const found: Violation[] = rules.allergens
    .filter((a) => hasAllergen(dish, a))
    .map((a) => ({ code: "ALLERGEN_BLOCKED", reason: `contains ${a.replaceAll("_", " ")}` }));
  if (!fitsDiet(dish, rules.diet)) {
    const kind = dish.veg_type === "veg" ? "not Jain-friendly" : dish.veg_type === "egg" ? "contains egg" : "non-vegetarian";
    found.push({ code: "DIET_BLOCKED", reason: `${kind}, but the diet is ${rules.diet}` });
  }
  return found;
}

/** Per-request limits can only tighten the profile, never loosen it. */
export function tighten(profile: SafetyRules, extra: { diet?: Diet; avoid_allergens?: string[] } = {}): SafetyRules {
  const diet = extra.diet && DIETS.indexOf(extra.diet) < DIETS.indexOf(profile.diet) ? extra.diet : profile.diet;
  return { diet, allergens: normalizeAllergens([...profile.allergens, ...(extra.avoid_allergens ?? [])]) };
}
