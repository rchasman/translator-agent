import type { ExtractedDocument, Segment } from "../ir.ts";

export function argumentsIn(text: string) {
  const args: string[] = [];
  const stack: boolean[] = [];
  const argument =
    /\{\{\s*[\w.-]+\s*\}\}|\{\s*[\w.-]+\s*\}|\{\s*[\w.-]+\s*,\s*(plural|selectordinal|select|number|date|time)\b/y;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "}") stack.pop();
    if (text[i] !== "{") continue;
    // Braces directly inside plural/select delimit a branch, not a variable.
    if (stack.at(-1)) {
      stack.push(false);
      continue;
    }
    argument.lastIndex = i;
    const match = argument.exec(text);
    if (!match) {
      stack.push(false);
      continue;
    }
    args.push(match[0]);
    if (match[1]) stack.push(/^(plural|selectordinal|select)$/.test(match[1]));
    i = argument.lastIndex - 1;
  }
  return args;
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
export function extractJson(file: string, source: string): ExtractedDocument {
  const segments: Segment[] = [];
  walk(JSON.parse(source), [], (text, path) => {
    const args = argumentsIn(text);
    segments.push({
      file,
      id: idFor(file, path),
      source: text,
      kind: "label",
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
