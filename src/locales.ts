// Every locale worth shipping a website in — covers ~95% of internet users
export const ALL_LOCALES = [
  // East Asia
  "zh-CN", "zh-TW", "ja", "ko",
  // Southeast Asia
  "vi", "th", "id", "ms", "fil", "my",
  // South Asia
  "hi", "bn", "ta", "te", "mr", "gu", "kn", "ml", "pa", "ur",
  // Central/West Asia
  "fa", "tr", "he", "ar", "kk", "uz",
  // Europe — Western
  "fr", "de", "es", "pt", "pt-BR", "it", "nl", "ca", "gl",
  // Europe — Northern
  "sv", "da", "no", "fi", "is",
  // Europe — Eastern
  "pl", "cs", "sk", "hu", "ro", "bg", "hr", "sr", "sl", "uk", "ru", "lt", "lv", "et",
  // Europe — Other
  "el", "ga",
  // Africa
  "sw", "am", "ha", "yo", "zu", "af",
  // Other
  "km", "lo", "ne", "si", "ka", "az", "mn",
] as const;

export type Locale = (typeof ALL_LOCALES)[number];

export const resolveLocales = (input: string): string[] =>
  input === "all"
    ? [...ALL_LOCALES]
    : input.split(",").map((l) => l.trim());

export function validateLocale(locale: string) {
  if (!/^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/.test(locale)) throw new Error(`Invalid locale: ${locale}`);
  return locale;
}

// ISO 639-1, plus supported three-letter languages and legacy aliases.
const isoLanguages = "aa ab ae af ak am an ar as av ay az ba be bg bh bi bm bn bo br bs ca ce ch co cr cs cu cv cy da de dv dz ee el en eo es et eu fa ff fi fj fo fr fy ga gd gl gn gu gv ha he hi ho hr ht hu hy hz ia id ie ig ii ik io is it iu ja jv ka kg ki kj kk kl km kn ko kr ks ku kv kw ky la lb lg li ln lo lt lu lv mg mh mi mk ml mn mr ms mt my na nb nd ne ng nl nn no nr nv ny oc oj om or os pa pi pl ps pt qu rm rn ro ru rw sa sc sd se sg si sk sl sm sn so sq sr ss st su sv sw ta te tg th ti tk tl tn to tr ts tt tw ty ug uk ur uz ve vi vo wa wo xh yi yo za zh zu".split(" ");
const KNOWN_LOCALES = new Set([...isoLanguages, ...ALL_LOCALES, "iw", "in", "ji"].map(tag => tag.toLowerCase()));
export function isKnownLocale(tag: string) {
  if (KNOWN_LOCALES.has(tag.toLowerCase())) return true;
  if (!/^[a-z]{2,3}(?:-[a-z]{4})?(?:-[a-z]{2}|-\d{3})?$/i.test(tag)) return false;
  return KNOWN_LOCALES.has(new Intl.Locale(tag).language);
}
