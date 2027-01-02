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

export function resolveApiReviewModel() {
  const provider = configuredProvider();
  const gatewayModel = process.env.AI_GATEWAY_REVIEW_MODEL?.trim();
  const anthropicModel = process.env.ANTHROPIC_REVIEW_MODEL?.trim();
  if (provider === "gateway" && gatewayModel) return gateway(gatewayModel);
  if (provider === "anthropic" && anthropicModel) return anthropic(anthropicModel);
  return resolveApiModel();
}
