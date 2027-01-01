import { runTranslationJobs, TranslationSchema, type TranslateJobOptions, type TranslationRun } from "./translator.ts";

const DEFAULT_API_URL = "https://translate.translator-agent.com";

export type RemoteTranslateOptions = Omit<TranslateJobOptions, "translateFn"> & {
  apiUrl?: string;
};

export const translateRemote = ({
  apiUrl = DEFAULT_API_URL,
  ...opts
}: RemoteTranslateOptions): Promise<TranslationRun> => {
  const endpoint = `${apiUrl.replace(/\/+$/, "")}/api/translate`;
  const controller = new AbortController();
  return runTranslationJobs({
    ...opts,
    translateFn: async (locale, file) => {
      controller.signal.throwIfAborted();
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: file.content, locale, type: file.type }),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]),
      });
      if (res.status === 402) {
        const payment = res.headers.get("X-Payment") ?? res.headers.get("Payment-Required");
        controller.abort(new Error(
          "Payment required. Use an x402-compatible wallet to pay for hosted translation.\n" +
          "See: https://docs.cdp.coinbase.com/x402/quickstart-for-buyers" +
          (payment ? `\nPayment details: ${payment}` : "")
        ));
        controller.signal.throwIfAborted();
      }
      if (!res.ok) {
        throw new Error(`Translation API error (${res.status}): ${await res.text()}`);
      }
      const { translated } = TranslationSchema.parse(await res.json());
      return { locale, file, translated };
    },
  });
};
