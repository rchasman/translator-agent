import { parse, type DefaultTreeAdapterMap } from "parse5";
import { argumentsIn } from "./adapters/json.ts";
import { countWords, type ProjectConfig, type Segment } from "./ir.ts";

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
export function verifySegmentTranslation(
  segment: Segment,
  translated: string,
  config: Partial<ProjectConfig> & { targetLocale?: string }
) {
  const { source } = segment;
  const errors: string[] = [],
    warnings: string[] = [];
  if (source.trim() && !translated.trim()) errors.push("Empty translation");
  if (!same(markup(source), markup(translated))) errors.push("Unexpected raw HTML or JSX tag");
  // ICU branch bodies are translatable. Only exempt the ICU expression itself, not other inserted expressions.
  const rawExpressions = (text: string) =>
    expressions(text).filter(
      (part) =>
        /\.mdx?$/i.test(segment.file) || !/^\{\s*[\w.-]+\s*,\s*(?:plural|selectordinal|select)\b/.test(part)
    );
  if (!same(rawExpressions(source), rawExpressions(translated))) {
    errors.push("Unexpected JSX expression");
  }
  if (!same([...tags(source), ...argumentsIn(source)], [...tags(translated), ...argumentsIn(translated)]))
    errors.push("Placeholder mismatch");
  const stack: string[] = [];
  for (const tag of tags(translated)) {
    if (tag.endsWith("/>")) continue;
    if (!tag.startsWith("</")) stack.push(tag);
    else if (stack.pop() !== tag.replace("/", "")) errors.push("Invalid placeholder nesting");
  }
  if (stack.length) errors.push("Unclosed placeholder");
  for (const term of config.doNotTranslate ?? []) {
    if (source.includes(term) && !translated.includes(term)) errors.push(`Missing protected term: ${term}`);
  }
  if (!same(urls(source), urls(translated))) errors.push("URL mismatch");
  if (translated.length > source.length * 2.5) warnings.push("Extreme length expansion");
  if (source === translated && countWords(source) > 4 && config.sourceLocale !== config.targetLocale)
    warnings.push("Untranslated sentence");
  return { ok: errors.length === 0, errors, warnings };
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
