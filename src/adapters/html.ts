import { parse, type DefaultTreeAdapterMap } from "parse5";
import { getLocaleStyle } from "../locale-styles.ts";
import {
  restore,
  spliceRanges,
  token,
  type Edit,
  type ExtractedDocument,
  type Placeholder,
  type Range,
  type Segment,
  type SegmentKind,
} from "../ir.ts";

type Element = DefaultTreeAdapterMap["element"];
type Child = DefaultTreeAdapterMap["childNode"];
export class HydratedHtmlError extends Error {}
export type HtmlOptions = { allowHydrated?: boolean; targetLocale?: string; injectHtmlAttrs?: boolean };
const skipped = (el: Element) =>
  /^(script|style|noscript|template|pre|svg|code|kbd)$/.test(el.tagName) ||
  el.attrs.some((a) => a.name === "translate" && a.value.toLowerCase() === "no");
const blocks: Record<string, SegmentKind> = {
  title: "meta",
  h1: "heading",
  h2: "heading",
  h3: "heading",
  h4: "heading",
  h5: "heading",
  h6: "heading",
  a: "cta",
  button: "cta",
  p: "body",
  li: "body",
  blockquote: "body",
  figcaption: "body",
  td: "body",
  th: "label",
  dt: "label",
  dd: "body",
  label: "label",
  summary: "label",
  option: "label",
  legend: "label",
  caption: "label",
};
class HtmlMeta {
  ranges = new Map<string, Range & { attribute?: string }>();
  tags = new Map<Placeholder, Range>();
  root?: Element;
}
export function extractHtml(file: string, source: string, opts: HtmlOptions = {}): ExtractedDocument {
  if (
    !opts.allowHydrated &&
    /__NEXT_DATA__|self\.__next_f|astro-island|data-reactroot|data-v-app/i.test(source)
  ) {
    throw new HydratedHtmlError(`${file}: hydrated HTML detected. Translate JSON/MDX catalogs instead.`);
  }
  const tree = parse(source, { sourceCodeLocationInfo: true });
  const segments: Segment[] = [];
  const meta = new HtmlMeta();
  const add = (
    kind: SegmentKind,
    text: string,
    start: number,
    end: number,
    placeholders: Placeholder[],
    attribute?: string
  ) => {
    if (!text.replace(/<\/?\d+\/?>/g, "").trim()) return;
    const id = `${file}#${segments.length}`;
    segments.push({ id, file, kind, source: text, placeholders });
    meta.ranges.set(id, { start, end, attribute });
  };
  function attributes(el: Element) {
    const isMeta =
      el.tagName === "meta" &&
      el.attrs.some(
        (a) =>
          /^(name|property)$/.test(a.name) &&
          /^(description|(?:og|twitter):(?:title|description))$/i.test(a.value)
      );
    for (const { name, value } of el.attrs) {
      const loc = el.sourceCodeLocation?.attrs?.[name];
      if (!loc || !((isMeta && name === "content") || /^(alt|title|placeholder|aria-label)$/.test(name)))
        continue;
      const raw = source.slice(loc.startOffset, loc.endOffset);
      const prefix = /^[^=]+=\s*(["']?)/.exec(raw);
      if (prefix)
        add(
          name === "content" ? "meta" : "attr",
          value,
          loc.startOffset + prefix[0].length,
          loc.endOffset - (prefix[1]?.length ?? 0),
          [],
          prefix[1] ?? ""
        );
    }
  }
  function inline(nodes: Child[], kind: SegmentKind) {
    const first = nodes[0]?.sourceCodeLocation,
      last = nodes.at(-1)?.sourceCodeLocation;
    if (!first || !last) return;
    const placeholders: Placeholder[] = [];
    let next = 0;
    function mark(start: number, end: number, id: number, kind: Placeholder["kind"]) {
      const p = { id, kind, raw: source.slice(start, end) };
      placeholders.push(p);
      meta.tags.set(p, { start, end });
      return token(p);
    }
    function render(node: Child): string {
      if ("value" in node) return node.value;
      const loc = node.sourceCodeLocation;
      if (!loc) return "";
      const id = next++;
      if ("tagName" in node && !skipped(node)) {
        attributes(node);
        const tag = node.sourceCodeLocation;
        if (tag?.startTag && tag.endTag) {
          return (
            mark(tag.startOffset, tag.startTag.endOffset, id, "open") +
            node.childNodes.map(render).join("") +
            mark(tag.endTag.startOffset, tag.endOffset, id, "close")
          );
        }
      }
      return mark(loc.startOffset, loc.endOffset, id, "void");
    }
    add(kind, nodes.map(render).join(""), first.startOffset, last.endOffset, placeholders);
  }
  function visit(node: Child) {
    if (!("tagName" in node) || skipped(node)) return;
    if (node.tagName === "html") meta.root = node;
    attributes(node);
    const leaf =
      /^(div|span)$/.test(node.tagName) &&
      node.childNodes.some((child) => "value" in child && child.value.trim()) &&
      !node.childNodes.some(
        (child) =>
          "tagName" in child &&
          child.tagName !== "a" &&
          (blocks[child.tagName] ||
            /^(article|aside|div|fieldset|footer|form|header|main|nav|ol|section|table|ul)$/.test(
              child.tagName
            ))
      );
    const kind = leaf ? "body" : blocks[node.tagName];
    if (!kind) return node.childNodes.forEach(visit);
    let group: Child[] = [];
    for (const child of node.childNodes) {
      if (
        "tagName" in child &&
        child.tagName !== "a" &&
        (blocks[child.tagName] || /^(div|ul|ol|table|section|article)$/.test(child.tagName))
      ) {
        inline(group, kind);
        group = [];
        visit(child);
      } else group.push(child);
    }
    inline(group, kind);
  }
  tree.childNodes.forEach(visit);
  return { file, source, type: "html", segments, meta };
}
const escapeText = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const escapeAttr = (text: string) => escapeText(text).replaceAll('"', "&quot;").replaceAll("'", "&#39;");
export function applyHtmlSegments(
  doc: ExtractedDocument,
  translations: Record<string, string>,
  opts: HtmlOptions = {}
) {
  const { meta, source } = doc;
  if (!(meta instanceof HtmlMeta)) throw new Error("Invalid HTML document");
  const edits: Edit[] = [];
  for (const segment of doc.segments) {
    const value = translations[segment.id];
    const range = meta.ranges.get(segment.id);
    if (!range || value === undefined || value === segment.source) continue;
    if (range.attribute !== undefined) {
      const text = escapeAttr(value);
      edits.push({ ...range, text: range.attribute ? text : `"${text}"` });
      continue;
    }
    // Inline attributes are extracted before the enclosing block. Fold their edits into the raw tag before moving it.
    const tags = segment.placeholders.map((p) => {
      const loc = meta.tags.get(p)!;
      const nested: Edit[] = [];
      for (let i = edits.length - 1; i >= 0 && edits[i]!.start >= range.start; i--) {
        if (edits[i]!.start >= loc.start && edits[i]!.end <= loc.end) nested.push(...edits.splice(i, 1));
      }
      return { ...p, raw: spliceRanges(p.raw, nested, loc.start) };
    });
    edits.push({ ...range, text: restore(value, tags, escapeText) });
  }
  const root = meta.root?.sourceCodeLocation;
  if (root?.startTag && opts.targetLocale && opts.injectHtmlAttrs !== false) {
    let insert = "";
    for (const [name, value] of Object.entries({
      lang: opts.targetLocale,
      dir: getLocaleStyle(opts.targetLocale).dir,
    })) {
      const loc = root.attrs?.[name];
      const text = `${name}="${escapeAttr(value)}"`;
      if (loc) edits.push({ start: loc.startOffset, end: loc.endOffset, text });
      else insert += ` ${text}`;
    }
    const end = root.startTag.endOffset - 1;
    if (insert) edits.push({ start: end, end, text: insert });
  }
  return spliceRanges(source, edits);
}
