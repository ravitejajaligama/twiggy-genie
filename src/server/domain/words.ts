/** Turns text into comparable words. Used for menus, queries and the planner. */
const SYNONYMS: Record<string, string> = {
  biriyani: "biryani", briyani: "biryani", shrimp: "prawn", jhinga: "prawn", murg: "chicken", murgh: "chicken",
  anda: "egg", machli: "fish", machhli: "fish", sweet: "dessert", meetha: "dessert", mithai: "dessert", chawal: "rice",
  desert: "dessert", chilly: "chilli", chili: "chilli", szechuan: "schezwan", sichuan: "schezwan",
};
/** Words that carry no meaning for matching. Diet words are filters, not dish names. */
const STOP = new Set(("a an the of for with and or in on from to me my i some any something anything food foods dish dishes meal meals order get want " +
  "please lunch dinner breakfast snack restaurant restaurants veg vegetarian nonveg jain eggetarian free").split(" "));

/** `synonyms: false` keeps restaurant names literal: "Sweet Co 111" is a name, not a dessert. */
export function tokenize(text: string, synonyms = true): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .map((w) => (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w))
    .map((w) => (synonyms && SYNONYMS[w]) || w)
    .filter((w) => !STOP.has(w));
}
