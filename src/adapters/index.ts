import type { ExtractedDocument } from "../ir.ts";
import type { ScannedFile } from "../scanner.ts";
import { applyHtmlSegments, extractHtml, type HtmlOptions } from "./html.ts";
import { applyJsonSegments, extractJson } from "./json.ts";
import { applyMarkdownSegments, extractMarkdown } from "./markdown.ts";

export function extractDocument(
  file: Pick<ScannedFile, "relativePath" | "content" | "type">,
  opts: HtmlOptions = {}
) {
  const { relativePath, content } = file;
  switch (file.type) {
    case "html":
      return extractHtml(relativePath, content, opts);
    case "json":
      return extractJson(relativePath, content);
    case "markdown":
      return extractMarkdown(relativePath, content);
  }
}
export function applyDocument(
  doc: ExtractedDocument,
  translations: Record<string, string>,
  opts: HtmlOptions = {}
) {
  switch (doc.type) {
    case "html":
      return applyHtmlSegments(doc, translations, opts);
    case "json":
      return applyJsonSegments(doc, translations);
    case "markdown":
      return applyMarkdownSegments(doc, translations);
  }
}
