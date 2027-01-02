import { parse, type DefaultTreeAdapterMap } from "parse5";
import { argumentsIn, parseIcu, type IcuMessage } from "./adapters/json.ts";
import { countWords, forbiddenPunctuationFor, type ProjectConfig, type Segment } from "./ir.ts";

const tags = (text: string) => text.match(/<\/?\d+\/?>/g) ?? [];
const urls = (text: string) =>
  (text.match(/https?:\/\/[^\s<>"']+/gi) ?? []).map((url) =>
    url.replace(/[.,;:!?\)\]。！？、，；：）]+$/u, "")
  );
const markup = (text: string) => text.match(/<\/?[a-zA-Z][^>]*>/g) ?? [];
function expressions(text: string) {
  const parts: string[] = [];
  let depth = 0,
    start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "{" && depth++ === 0) start = i;
    if (text[i] === "}" && depth && --depth === 0) parts.push(text.slice(start, i + 1));
  }
  if (depth) parts.push(text.slice(start));
  return parts;
}
const same = (a: string[], b: string[]) => JSON.stringify(a.sort()) === JSON.stringify(b.sort());
export function formatSpecifierSignature(text: string) {
  const clean = text.replace(/https?:\/\/[^\s<>"']+/gi, "").replaceAll("%%", "");
  let next = 1;
  const specifiers =
    /%(?:(\d+)\$)?[+#0]*(-?\d+|\*(?:\d+\$)?)?(?:\.(\d+|\*(?:\d+\$)?))?([hlLqjzt]*[diuoxXfFeEgGaAcsp@])/g;
  const signature: string[] = [];
  for (const [, position, width, precision, type] of clean.matchAll(specifiers)) {
    if (width?.startsWith("*")) signature.push(`${width.slice(1, -1) || next++}:*width`);
    if (precision?.startsWith("*")) signature.push(`${precision.slice(1, -1) || next++}:*precision`);
    signature.push(`${position ?? next++}:${type}`);
  }
  return signature.sort();
}
function punctuationErrors(text: string, marks: string[]) {
  return marks
    .filter((mark) => {
      if (mark === ";") return text.replace(/&(?:[a-z][a-z0-9]*|#\d+|#x[\da-f]+);/gi, "").includes(";");
      if (mark === "—") return /—|\s–\s/u.test(text);
      return text.includes(mark);
    })
    .map((mark) => `Forbidden punctuation: ${mark}`);
}
function plainErrors(source: string, translated: string, tokens: string[]) {
  const errors: string[] = [];
  if (!same(markup(source), markup(translated))) errors.push("Unexpected raw HTML or JSX tag");
  if (!same(expressions(source), expressions(translated))) errors.push("Unexpected JSX expression");
  if (!same([...tags(source), ...argumentsIn(source)], [...tags(translated), ...argumentsIn(translated)]))
    errors.push("Placeholder mismatch");
  const stack: string[] = [];
  for (const tag of tags(translated)) {
    if (tag.endsWith("/>")) continue;
    if (!tag.startsWith("</")) stack.push(tag);
    else if (stack.pop() !== tag.replace("/", "")) errors.push("Invalid placeholder nesting");
  }
  if (stack.length) errors.push("Unclosed placeholder");
  if (!same(urls(source), urls(translated))) errors.push("URL mismatch");
  if (!same(formatSpecifierSignature(source), formatSpecifierSignature(translated)))
    errors.push("Format specifier mismatch");
  for (const token of tokens) {
    if (translated.split(token).length !== source.split(token).length)
      errors.push(`Placeholder mismatch: ${token}`);
  }
  return errors;
}
function compareMessages(source: IcuMessage, target: IcuMessage, tokens: string[]): string[] {
  const errors = plainErrors(source.plain, target.plain, tokens);
  const remaining = [...source.blocks];
  for (const block of target.blocks) {
    const index = remaining.findIndex((other) => other.header === block.header);
    if (index < 0) return [...errors, "ICU argument mismatch"];
    const expected = remaining.splice(index, 1)[0]!;
    if (block.select && !same([...expected.branches.keys()], [...block.branches.keys()]))
      return [...errors, "ICU select keys changed"];
    for (const [key, body] of block.branches) {
      const original = expected.branches.get(key) ?? expected.branches.get("other");
      if (!original || compareMessages(original, body, tokens).length)
        return [...errors, `ICU placeholder mismatch in ${key}`];
    }
  }
  if (remaining.length) errors.push("Missing ICU argument");
  return errors;
}
function messageChecks(
  source: string,
  translated: string,
  markdown: boolean,
  terms: string[],
  marks: string[],
  tokens: string[] = []
) {
  const original = parseIcu(source),
    target = parseIcu(translated);
  const structural =
    original && target ? compareMessages(original, target, tokens) : ["Malformed ICU expression"];
  if (markdown && !same(expressions(source), expressions(translated)))
    structural.push("Unexpected JSX expression");
  const styleErrors = punctuationErrors(translated, marks);
  for (const term of terms) {
    if (!source.includes(term)) continue;
    if (!translated.includes(term)) structural.push(`Missing protected term: ${term}`);
    else if (source.split(term).length !== translated.split(term).length)
      styleErrors.push(`Protected term count mismatch: ${term}`);
  }
  return { structural, styleErrors };
}
export function verifySegmentTranslation(
  segment: Segment,
  translated: string,
  config: Partial<ProjectConfig> & { targetLocale?: string }
) {
  const { source } = segment;
  const errors: string[] = [],
    warnings: string[] = [];
  if (source.trim() && !translated.trim()) errors.push("Empty translation");
  const marks = config.targetLocale
    ? forbiddenPunctuationFor(config, config.targetLocale)
    : (config.forbiddenPunctuation ?? []);
  const { structural, styleErrors } = messageChecks(
    source,
    translated,
    /\.mdx?$/i.test(segment.file),
    config.doNotTranslate ?? [],
    marks
  );
  errors.push(...structural);
  if (segment.maxChars && [...translated].length > segment.maxChars)
    styleErrors.push(`Exceeds maxChars (${segment.maxChars})`);
  if (translated.length > source.length * 2.5) warnings.push("Extreme length expansion");
  if (source === translated && countWords(source) > 4 && config.sourceLocale !== config.targetLocale)
    warnings.push("Untranslated sentence");
  return { ok: errors.length === 0, errors, styleErrors, warnings };
}
function skeleton(html: string) {
  function walk(node: DefaultTreeAdapterMap["node"]): string {
    if (!("childNodes" in node)) return "";
    const children = "content" in node ? walk(node.content) : node.childNodes.map(walk).join("");
    return "tagName" in node ? `<${node.tagName}>${children}</${node.tagName}>` : children;
  }
  return walk(parse(html));
}
export function verifyHtmlStructure(sourceHtml: string, outputHtml: string) {
  const ok = skeleton(sourceHtml) === skeleton(outputHtml);
  return { ok, errors: ok ? [] : ["HTML structure changed"] };
}
