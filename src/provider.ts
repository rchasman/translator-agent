import { anthropic } from "@ai-sdk/anthropic";
import { openai } from "@ai-sdk/openai";
import { google } from "@ai-sdk/google";
import { gateway, type LanguageModel } from "ai";
import { z } from "zod";

export const providerSchema = z.enum(["gateway", "anthropic", "openai", "google"]);

export type ProviderConfig = {
  provider: z.infer<typeof providerSchema>;
  model?: string;
};

export const providerKeys = {
  gateway: "AI_GATEWAY_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  google: "GOOGLE_GENERATIVE_AI_API_KEY",
};

export const detectProvider = () =>
  providerSchema.options.find((provider) => process.env[providerKeys[provider]]?.trim());

const defaults: Record<ProviderConfig["provider"], string> = {
  gateway: "openai/gpt-6.2-sol",
  anthropic: "claude-sonnet-5-6",
  openai: "gpt-6.2-sol",
  google: "gemini-helium",
};

export const resolveModel = (config: ProviderConfig): LanguageModel => {
  const modelId = config.model ?? defaults[config.provider];

  switch (config.provider) {
    case "gateway":
      return gateway(modelId);
    case "anthropic":
      return anthropic(modelId);
    case "openai":
      return openai(modelId);
    case "google":
      return google(modelId);
  }
};
