import {
  restore,
  spliceRanges,
  token,
  type ExtractedDocument,
  type Placeholder,
  type Range,
  type Segment,
} from "../ir.ts";

export function extractMarkdown(file: string, source: string): ExtractedDocument {
  const segments: Segment[] = [];
  const meta = new Map<string, Range>();
  let yaml = /^---[ \t]*\r?\n/.test(source);
  let fence = "";
  for (const line of source.matchAll(/^[^\r\n]+/gm)) {
    const text = line[0];
    if (yaml) {
      if (line.index && /^(---|\.\.\.)\s*$/.test(text)) yaml = false;
      continue;
    }
    const marker = /^\s*(`{3,}|~{3,})/.exec(text)?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && text.trim() === marker) fence = "";
      continue;
    }
    if (marker) {
      fence = marker;
      continue;
    }
    if (/^\s*(?:[-*_]{3,}|\[[^\]]+\]:.*|<[^>]+>)\s*$/.test(text)) continue;
    const prefix = /^\s*(?:>\s*)*(?:(?:#{1,6}|[-*+]|\d+[.)])\s+)?/.exec(text)![0];
    const start = line.index + prefix.length;
    const raw = text.slice(prefix.length).trimEnd();
    const placeholders: Placeholder[] = [];
    let next = 0;
    function protect(kind: Placeholder["kind"], raw: string, id: number) {
      const p = { kind, raw, id };
      placeholders.push(p);
      return token(p);
    }
    function inline(value: string): string {
      return value.replace(
        /(`+).*?\1|(!?\[)([^\]]*)(\]\((?:[^()\n]|\([^()]*\))*\))/g,
        (match, code: string | undefined, open: string, label: string, close: string) => {
          const id = next++;
          return code
            ? protect("void", match, id)
            : protect("open", open, id) + inline(label) + protect("close", close, id);
        }
      );
    }
    const content = inline(raw);
    if (!content.replace(/<\/?\d+\/?>/g, "").trim()) continue;
    const id = `${file}#${segments.length}`;
    segments.push({
      file,
      id,
      source: content,
      kind: prefix.includes("#") ? "heading" : "body",
      placeholders,
    });
    meta.set(id, { start, end: start + raw.length });
  }
  return { file, type: "markdown", source, segments, meta };
}
export function applyMarkdownSegments(doc: ExtractedDocument, translations: Record<string, string>) {
  const { meta } = doc;
  if (!(meta instanceof Map)) throw new Error("Invalid Markdown document");
  return spliceRanges(
    doc.source,
    doc.segments.flatMap((segment) => {
      const value = translations[segment.id];
      return value === undefined || value === segment.source
        ? []
        : [{ ...meta.get(segment.id), text: restore(value, segment.placeholders) }];
    })
  );
}
