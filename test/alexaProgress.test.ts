import type { HandlerInput } from "ask-sdk-core";
import { describe, expect, it, vi } from "vitest";
import { createProgressSender } from "../src/alexa/progress.js";

function inputWith(system: Record<string, unknown>, requestId: string | undefined = "amzn1.echo-api.request.1"): HandlerInput {
  return { requestEnvelope: { context: { System: system }, request: { requestId } } } as unknown as HandlerInput;
}

describe("progressive response", () => {
  it("posts the line to Alexa's directive service with the request's own token", async () => {
    const fetchFn = vi.fn(async () => new Response(null, { status: 204 }));
    await createProgressSender(fetchFn as never)(inputWith({ apiEndpoint: "https://api.eu.amazonalexa.com/", apiAccessToken: "tok" }), "I'm on it. One moment.");
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.eu.amazonalexa.com/v1/directives");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["Authorization"]).toBe("Bearer tok");
    expect(JSON.parse(String(init.body))).toEqual({
      header: { requestId: "amzn1.echo-api.request.1" },
      directive: { type: "VoicePlayer.Speak", speech: "I'm on it. One moment." },
    });
  });

  it("posts nothing to a host that is not Alexa's, or without a token or request id", async () => {
    const fetchFn = vi.fn(async () => new Response(null, { status: 204 }));
    const send = createProgressSender(fetchFn as never);
    await send(inputWith({ apiEndpoint: "https://api.amazonalexa.com.evil.example", apiAccessToken: "tok" }), "x");
    await send(inputWith({ apiEndpoint: "http://api.amazonalexa.com", apiAccessToken: "tok" }), "x");
    await send(inputWith({ apiEndpoint: "https://api.amazonalexa.com" }), "x");
    await send(inputWith({ apiEndpoint: "https://api.amazonalexa.com", apiAccessToken: "tok" }, ""), "x");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("rejects when the service refuses, so the caller can log it", async () => {
    const fetchFn = vi.fn(async () => new Response(null, { status: 403 }));
    await expect(createProgressSender(fetchFn as never)(inputWith({ apiEndpoint: "https://api.amazonalexa.com", apiAccessToken: "tok" }), "x")).rejects.toThrow("403");
  });
});
