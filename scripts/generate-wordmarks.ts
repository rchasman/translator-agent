// bun scripts/generate-wordmarks.ts. No fonts or generator dependencies ship to the browser.
// DotMatrix Sans Regular 2.000, copyright 2026 The DotMatrix Project Authors, SIL OFL-1.1.
// https://github.com/Gissio/font_DotMatrix
import { mkdir, writeFile } from "node:fs/promises";

const brands: Record<string, string> = {
  en: "translator-agent", ja: "翻訳エージェント", ar: "وكيل الترجمة", de: "Übersetzer-Agent",
  fr: "agent-traducteur", es: "agente-traductor", ko: "번역 에이전트", "zh-CN": "翻译智能体",
  "zh-TW": "翻譯智能體", "pt-BR": "agente-tradutor", hi: "अनुवाद एजेंट", th: "เอเจนต์แปลภาษา",
  ru: "агент-переводчик", vi: "trợ-lý-dịch", it: "agente-traduttore", nl: "vertaal-agent",
  tr: "çeviri-ajanı", pl: "agent-tłumacz", sv: "översättar-agent", uk: "агент-перекладач",
  el: "μεταφραστής", cs: "překladatel", id: "agen penerjemah", ms: "ejen penterjemah",
  fil: "tagasalin", my: "ဘာသာပြန်အကူ", bn: "অনুবাদ সহায়ক", ta: "மொழிபெயர்ப்பாளர்",
  te: "అనువాద సహాయకుడు", mr: "भाषांतर सहाय्यक", gu: "અનુવાદ સહાયક", kn: "ಅನುವಾದ ಸಹಾಯಕ",
  ml: "പരിഭാഷാ സഹായി", pa: "ਅਨੁਵਾਦ ਸਹਾਇਕ", ur: "ترجمہ معاون", fa: "دستیار ترجمه",
  he: "סוכן-תרגום", kk: "аудармашы", uz: "tarjimon", pt: "agente-tradutor",
  ca: "agent-traductor", gl: "axente-tradutor", da: "oversætteragent", no: "oversetteragent",
  fi: "käännösagentti", is: "þýðandi", sk: "prekladateľ", hu: "fordítóügynök",
  ro: "agent-traducător", bg: "агент-преводач", hr: "prevoditelj", sr: "агент-преводилац",
  sl: "prevajalec", lt: "vertimo agentas", lv: "tulkošanas aģents", et: "tõlkeagent",
  ga: "aistritheoir", sw: "mtafsiri", am: "ተርጓሚ", ha: "mai fassara", yo: "atúmọ̀ èdè",
  zu: "umhumushi", af: "vertaalagent", km: "ជំនួយការបកប្រែ", lo: "ຜູ້ຊ່ວຍແປພາສາ",
  ne: "अनुवाद सहायक", si: "පරිවර්තන සහායක", ka: "მთარგმნელი", az: "tərcüməçi", mn: "орчуулагч",
};

interface Glyph {
  index: number;
  advanceWidth: number;
  getContours(): { x: number; y: number }[][];
}
interface Font {
  unitsPerEm: number;
  charToGlyph(ch: string): Glyph;
  getKerningValue(left: Glyph, right: Glyph): number;
}

const cache = "/tmp/dm-inspect";
await mkdir(cache, { recursive: true });
async function pinned(path: string, url: string, sha256: string) {
  const file = Bun.file(`${cache}/${path}`);
  if (await file.exists()) {
    const bytes = await file.arrayBuffer();
    if (Bun.SHA256.hash(bytes, "hex") !== sha256) throw new Error(`Unexpected checksum: ${file.name}`);
    return bytes;
  }
  const response = await fetch(url, { headers: { Accept: "application/vnd.github.raw+json" } });
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  const bytes = await response.arrayBuffer();
  if (Bun.SHA256.hash(bytes, "hex") !== sha256) throw new Error(`Unexpected checksum: ${url}`);
  await writeFile(`${cache}/${path}`, new Uint8Array(bytes), { flag: "wx" });
  return bytes;
}

const [ttf, parser] = await Promise.all([
  pinned("Regular.ttf", "https://api.github.com/repos/Gissio/font_DotMatrix/git/blobs/04e200d66e80d8851903ce807b7987f1fd51a729",
    "1c6922fb64c12377e3529cd0ad42068fbfe6f48b9dce91230233478d5beb112a"),
  pinned("opentype-2.0.2.mjs", "https://cdn.jsdelivr.net/npm/opentype.js@2.0.2/dist/opentype.mjs",
    "f380992945f1fa3113dc062d97cd95aa7fd29478fe4034c25e3d9801fa3f6de0"),
]);
// Import only the verified bytes, not a mutable module in a shared temporary directory.
const { parse } = await import(`data:text/javascript;base64,${Buffer.from(parser).toString("base64")}`);
const font: Font = parse(ttf);

function wordmark(brand: string, code: string) {
  const letters = Array.from(brand);
  // The only covered RTL label is a Hebrew pair joined with a neutral hyphen.
  if (code === "he") letters.reverse();
  const glyphs = letters.map(ch => font.charToGlyph(ch));
  if (glyphs.some((glyph, i) => !glyph.index && letters[i] !== " ")) return { k: "text", t: brand };

  // One design pitch is about 8 units. A round zero-length stroke paints one dot.
  const scale = 80 / font.unitsPerEm;
  let pen = 0;
  const dots: { x: number; y: number }[] = [];
  let previous: Glyph | undefined;
  for (const glyph of glyphs) {
    if (previous) pen += font.getKerningValue(previous, glyph);
    for (const contour of glyph.getContours()) {
      const xs = contour.map(point => point.x);
      const ys = contour.map(point => point.y);
      dots.push({
        x: Math.round((pen + (Math.min(...xs) + Math.max(...xs)) / 2) * scale),
        y: Math.round(-(Math.min(...ys) + Math.max(...ys)) / 2 * scale),
      });
    }
    pen += glyph.advanceWidth;
    previous = glyph;
  }
  const xs = dots.map(dot => dot.x);
  const ys = dots.map(dot => dot.y);
  let left = Math.min(...xs) - 5;
  let top = Math.min(...ys) - 5;
  const w = Math.max(...xs) - left + 5;
  const h = Math.max(...ys) - top + 5;
  let d = "";
  for (const { x, y } of dots) {
    d += `${d ? "m" : "M"}${x - left}${y < top ? "" : " "}${y - top}h0`;
    left = x;
    top = y;
  }
  return { k: "dot", w, h, d };
}

const file = Bun.file("www/data/locales.json");
const source: { code: string }[] = await file.json();
const locales = source.map(locale => {
  const brand = brands[locale.code]?.normalize("NFC");
  if (!brand) throw new Error(`Missing brand for ${locale.code}`);
  return { ...locale, brand, wm: wordmark(brand, locale.code) };
});
const mark = wordmark(">_", "en");
if (!mark.d) throw new Error("Missing prompt mark");
const template = Bun.file("www/index.html");
const html = await template.text();
const svg = `<svg class="mark" aria-hidden="true" viewBox="0 0 ${mark.w} ${mark.h}"><path d="${mark.d}"/></svg>`;
if (!html.includes('<svg class="mark"')) throw new Error("Missing mark in header");
await Bun.write(template, html.replace(/<svg class="mark".*?<\/svg>/, svg));
await Bun.write(file, JSON.stringify(locales, null, 2) + "\n");
console.log(`${locales.filter(locale => locale.wm.d).length} dot wordmarks of ${locales.length}`);
