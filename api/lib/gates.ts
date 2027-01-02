// Dependency-free: shared by the CLI and the independently deployed hosted API.
const scripts: Record<string, string> = {
  Arab: "Arabic",
  Hebr: "Hebrew",
  Cyrl: "Cyrillic",
  Grek: "Greek",
  Deva: "Devanagari",
  Beng: "Bengali",
  Guru: "Gurmukhi",
  Gujr: "Gujarati",
  Taml: "Tamil",
  Telu: "Telugu",
  Knda: "Kannada",
  Mlym: "Malayalam",
  Sinh: "Sinhala",
  Thai: "Thai",
  Laoo: "Lao",
  Khmr: "Khmer",
  Mymr: "Myanmar",
  Geor: "Georgian",
  Ethi: "Ethiopic",
  Armn: "Armenian",
  Latn: "Latin",
  Hani: "Han",
  Hira: "Hiragana",
  Kana: "Katakana",
  Hang: "Hangul",
  Orya: "Oriya",
  Tibt: "Tibetan",
  Thaa: "Thaana",
  Syrc: "Syriac",
  Cher: "Cherokee",
};
const dual = new Set(["sr", "uz", "az", "kk", "mn"]);
const overrides: Record<string, string[]> = {
  ja: ["Hiragana", "Katakana", "Han"],
  ko: ["Hangul", "Han"],
  zh: ["Han"],
};
const patterns = Object.values(scripts).map((name) => ({
  name,
  pattern: new RegExp(`\\p{Script=${name}}`, "u"),
}));
function letters(text: string) {
  const found = new Set<string>();
  for (const c of text) {
    if (!/\p{L}/u.test(c) || /[\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u.test(c)) continue;
    found.add(patterns.find(({ pattern }) => pattern.test(c))?.name ?? `U+${c.codePointAt(0)?.toString(16)}`);
  }
  return found;
}
export type GateOptions = {
  targetLocale?: string;
  doNotTranslate?: string[];
  forbiddenPunctuation?: string[];
  forbiddenTerms?: string[];
  forbiddenPhrases?: string[];
};
type Message = { plain: string; blocks: { header: string; branches: Map<string, Message> }[] };
function visible(message: Message, plurals: Set<string>[]): string {
  const parts = [
    message.plain.replace(
      /https?:\/\/[^\s<>"']+|\{[^{}]*\}|<\/?\d+\/?>|%(?:\d+\$)?[+#0.\d*-]*[hlLqjzt]*[diuoxXfFeEgGaAcsp@]/gi,
      " "
    ),
  ];
  for (const block of message.blocks) {
    if (block.header.includes(",plural,")) plurals.push(new Set(block.branches.keys()));
    for (const branch of block.branches.values()) parts.push(visible(branch, plurals));
  }
  return parts.join(" ");
}
export function hygiene(
  source: string,
  translated: string,
  options: GateOptions,
  original?: Message,
  target?: Message
) {
  const errors: string[] = [],
    styleErrors: string[] = [];
  if (/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F\uFFFD\uD800-\uDFFF]|\r(?!\n)/u.test(translated))
    errors.push("Invalid control character, replacement character or unpaired surrogate");
  const lower = translated.toLowerCase();
  for (const term of options.forbiddenTerms ?? [])
    if (lower.includes(term.toLowerCase()) && !source.toLowerCase().includes(term.toLowerCase()))
      errors.push(`Forbidden term: ${term}`);
  for (const phrase of options.forbiddenPhrases ?? [])
    if (lower.includes(phrase.toLowerCase())) styleErrors.push(`Forbidden phrase: ${phrase}`);
  for (const mark of options.forbiddenPunctuation ?? []) {
    const present =
      mark === ";"
        ? translated.replace(/&(?:[a-z][a-z0-9]*|#\d+|#x[\da-f]+);/gi, "").includes(";")
        : mark === "—"
          ? /—|\s–\s/u.test(translated)
          : translated.includes(mark);
    if (present) styleErrors.push(`Forbidden punctuation: ${mark}`);
  }
  const { targetLocale } = options;
  if (!targetLocale || !original || !target) return { errors, styleErrors };
  let tag: Intl.Locale;
  try {
    tag = new Intl.Locale(targetLocale).maximize();
  } catch {
    return { errors, styleErrors };
  }
  const { language, script } = tag;
  const native = dual.has(language)
    ? ["Cyrillic", "Latin"]
    : (overrides[language] ?? (script && scripts[script] ? [scripts[script]] : []));
  const plurals: Set<string>[] = [];
  let input = visible(original, []);
  const output = visible(target, plurals);
  const present = letters(output);
  const allowed = new Set([...native, ...letters(input)]);
  if (native.length)
    for (const name of present)
      if (!allowed.has(name)) errors.push(`Foreign script character detected (${name})`);
  const wrong = language === "uk" ? /[ыъэёЫЪЭЁ]/gu : language === "fa" ? /[يك]/gu : undefined;
  if (wrong)
    for (const c of new Set(output.match(wrong)))
      if (!input.includes(c)) styleErrors.push(`Wrong-language letter: ${c}`);
  for (const term of options.doNotTranslate ?? []) input = input.replaceAll(term, "");
  if (
    native.length &&
    !native.includes("Latin") &&
    !native.some((name) => present.has(name)) &&
    (input.match(/(?=\p{L})\p{Script=Latin}/gu)?.length ?? 0) >= 6
  )
    styleErrors.push(`Missing native script for ${targetLocale}`);
  if (plurals.length && /,\s*plural\s*,/.test(source)) {
    const missing = new Intl.PluralRules(targetLocale)
      .resolvedOptions()
      .pluralCategories.filter(
        (category) =>
          !(category === "many" && ["fr", "es", "it", "pt"].includes(language)) &&
          plurals.some((keys) => !keys.has(category))
      );
    if (missing.length) styleErrors.push(`Missing plural categories: ${missing.join(", ")}`);
  }
  return { errors, styleErrors };
}
