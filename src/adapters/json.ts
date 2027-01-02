import type { ExtractedDocument, Segment, SegmentKind } from "../ir.ts";

type IcuBlock = { header: string; select: boolean; branches: Map<string, IcuMessage> };
export type IcuMessage = { plain: string; blocks: IcuBlock[] };
const choice = /\{\s*([\w.-]+)\s*,\s*(plural|selectordinal|select)\s*,\s*(?:offset\s*:\s*(\d+)\s*)?/y;
const branch = /\s*(=?[\w.-]+)\s*\{/y;

// Keep ordinary expressions opaque. A choice owns its branches, so adding a
// plural category does not duplicate placeholders in the enclosing message.
export function parseIcu(text: string): IcuMessage | undefined {
  let pos = 0;
  const hasChoice = /\{\s*[\w.-]+\s*,\s*(?:plural|selectordinal|select)\b/.test(text);
  if (!hasChoice) return { plain: text, blocks: [] };
  function message(depth: number): IcuMessage | undefined {
    if (depth > 32) return;
    let plain = "";
    const blocks: IcuBlock[] = [];
    while (pos < text.length && text[pos] !== "}") {
      if (text[pos] !== "{") {
        plain += text[pos++];
        continue;
      }
      choice.lastIndex = pos;
      const head = choice.exec(text);
      if (!head) {
        const start = pos++;
        let balance = 1;
        while (pos < text.length && balance) {
          const char = text[pos++];
          if (char === "{") balance++;
          if (char === "}") balance--;
        }
        if (balance) return;
        plain += text.slice(start, pos);
        continue;
      }
      pos = choice.lastIndex;
      const select = head[2] === "select";
      const branches = new Map<string, IcuMessage>();
      while (pos < text.length) {
        branch.lastIndex = pos;
        const key = branch.exec(text)?.[1];
        if (!key) break;
        if (branches.has(key) || (!select && !/^(?:zero|one|two|few|many|other|=-?\d+)$/.test(key))) return;
        pos = branch.lastIndex;
        const body = message(depth + 1);
        if (!body || text[pos++] !== "}") return;
        branches.set(key, body);
      }
      while (pos < text.length && /\s/.test(text[pos]!)) pos++;
      if (!branches.size || (!select && !branches.has("other")) || text[pos++] !== "}") return;
      blocks.push({ header: `${head[1]},${head[2]},${head[3] ?? ""}`, select, branches });
    }
    return { plain, blocks };
  }
  const result = message(0);
  return pos === text.length ? result : undefined;
}

export function argumentsIn(text: string): string[] {
  const parsed = parseIcu(text);
  function collect({ plain, blocks }: IcuMessage): string[] {
    const args =
      plain.match(/\{\{\s*[\w.-]+\s*\}\}|\{\s*[\w.-]+\s*\}|\{\s*[\w.-]+\s*,\s*(?:number|date|time)\b/g) ?? [];
    return [
      ...args,
      ...blocks.flatMap((block) => [
        `{${block.header.split(",").slice(0, 2).join(", ")}`,
        ...Array.from(block.branches.values()).flatMap(collect),
      ]),
    ];
  }
  return parsed ? collect(parsed) : [];
}
function walk(value: unknown, path: string[], leaf: (source: string, path: string[]) => string): unknown {
  if (typeof value === "string") return leaf(value, path);
  if (Array.isArray(value)) return value.map((child, i) => walk(child, [...path, String(i)], leaf));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [key, walk(child, [...path, key], leaf)])
    );
  return value;
}
const idFor = (file: string, path: string[]) =>
  `${file}#${path.map((key) => key.replaceAll("~", "~0").replaceAll(".", "~1")).join(".")}`;
function styleHint(path: string[], text: string): SegmentKind {
  const key = path
    .join(".")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[._/-]/g, " ")
    .toLowerCase();
  if (/\b(?:title|heading)\b/.test(key)) return "heading";
  if (/\b(?:alt|aria|label)\b/.test(key)) return "attr";
  if (/\b(?:meta)\b/.test(key)) return "meta";
  const length = [...text].length;
  if (length <= 40 && /\b(?:cta|button|join|save|craft|watch|close|retry|link)\b/.test(key)) return "cta";
  if (
    length >= 75 ||
    /[.?!] /.test(text) ||
    /\b(?:description|intro|story|purpose|lead|note|body|questions|sharing|compare|grow|shortlist|disclaimer|interpretation|reading)\b/.test(
      key
    )
  )
    return "body";
  return "label";
}
export function extractJson(file: string, source: string): ExtractedDocument {
  const segments: Segment[] = [];
  walk(JSON.parse(source), [], (text, path) => {
    const args = argumentsIn(text);
    segments.push({
      file,
      id: idFor(file, path),
      source: text,
      kind: "label",
      styleHint: styleHint(path, text),
      placeholders: [],
      context: [path.join("."), ...args].join(" "),
    });
    return text;
  });
  return { file, source, type: "json", segments, meta: null };
}
export function applyJsonSegments(doc: ExtractedDocument, translations: Record<string, string>) {
  const value = walk(JSON.parse(doc.source), [], (text, path) => translations[idFor(doc.file, path)] ?? text);
  const indent = /\n([\t ]+)/.exec(doc.source)?.[1] ?? "";
  const newline = doc.source.includes("\r\n") ? "\r\n" : "\n";
  return (
    JSON.stringify(value, null, indent).replaceAll("\n", newline) + (doc.source.endsWith("\n") ? newline : "")
  );
}
