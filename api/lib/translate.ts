import { generateText, Output } from "ai";
import { anthropic } from "@ai-sdk/anthropic";
import { z } from "zod";

const SYSTEM_PROMPT = `You are a transcreation specialist. You don't translate — you recreate.

Your output must feel like it was originally written by a native speaker for a native audience.

Rules:
- HUMOR: Adapt jokes to land in the target culture. Replace idioms, references, and cultural touchstones with local equivalents. If a joke can't adapt, write a new one that serves the same emotional purpose using the target culture's humor conventions.
- CURRENCY: Use the locale's currency with correct symbol placement, decimal/thousands separators, and formatting conventions.
- DATES & NUMBERS: Use locale-native formats.
- TONE: Match the source tone through the lens of the target culture's communication norms.
- UI/TECHNICAL: Labels, errors, and technical strings get direct accurate translation.
- NEVER translate literally when meaning would be lost. Recreate the intent.
- Preserve all structural markup (HTML tags, markdown syntax, JSON keys, template variables).`;

const FORMAT_INSTRUCTIONS: Record<string, string> = {
  json: "This is a JSON i18n file. Translate all VALUES only — preserve keys exactly. Output valid JSON.",
  markdown: "This is a Markdown file. Preserve all markdown syntax. Translate the text content.",
  html: "This is an HTML file. Preserve all HTML tags and attributes. Translate text content only.",
};

const TranslationSchema = z.object({
  translated: z.string().describe("The fully transcreated content in the target locale"),
});

export const RequestSchema = z.object({
  content: z.string().min(1).max(100_000),
  locale: z.string().regex(/^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/),
  type: z.enum(["json", "markdown", "html"]).default("json"),
});

export const translateContent = async (content: string, locale: string, type: string, maxPrice: number) => {
  const model = anthropic(process.env.ANTHROPIC_MODEL?.trim() || "claude-sonnet-5-6");

  const { output, usage } = await generateText({
    model,
    maxOutputTokens: 16384,
    output: Output.object({ schema: TranslationSchema }),
    instructions: SYSTEM_PROMPT,
    prompt: `Target locale: ${locale}\n\n${FORMAT_INSTRUCTIONS[type]}\n\nSource content:\n\`\`\`\n${content}\n\`\`\``,
  });

  const { inputTokens, outputTokens } = usage;
  const totalTokens = usage.totalTokens ?? (inputTokens ?? 0) + (outputTokens ?? 0);
  const tokenCost = inputTokens != null && outputTokens != null
    ? inputTokens * 2e-6 + outputTokens * 10e-6
    : totalTokens * 6e-6;
  const cost = Math.min(maxPrice, Math.max(0.001, tokenCost));

  return {
    translated: output.translated,
    locale,
    usage: { totalTokens, cost: `$${cost.toFixed(6)}` },
  };
};
