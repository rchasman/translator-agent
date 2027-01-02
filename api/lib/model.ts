import { anthropic } from "@ai-sdk/anthropic";
import { gateway } from "ai";

export function configuredProvider() {
  if (process.env.AI_GATEWAY_API_KEY?.trim()) return "gateway";
  if (process.env.ANTHROPIC_API_KEY?.trim()) return "anthropic";
}

export function resolveApiModel() {
  switch (configuredProvider()) {
    case "gateway":
      return gateway(process.env.AI_GATEWAY_MODEL?.trim() || "openai/gpt-6.2-sol");
    case "anthropic":
      return anthropic(process.env.ANTHROPIC_MODEL?.trim() || "claude-sonnet-5-6");
    default:
      throw new Error("translation_provider_unconfigured");
  }
}
