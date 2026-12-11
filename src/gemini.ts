import { GoogleGenAI, ThinkingLevel, type GenerateContentParameters, type GenerateContentResponse } from "@google/genai";
import { z } from "zod";
import { ModelOutputError, type ModelClient, type ModelContext } from "./loop.js";
import type { PromptPayload } from "./prompt.js";
import { AgentResponseSchema } from "./schema.js";
import { MemorySummarySchema } from "./memory.js";
import type { ModelRequestMetadata } from "./usage.js";

export const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";
const thinkingLevels: ThinkingLevel[] = [ThinkingLevel.MINIMAL, ThinkingLevel.LOW, ThinkingLevel.MEDIUM, ThinkingLevel.HIGH, ThinkingLevel.XHIGH];

// Gemini supports a JSON Schema subset. Local Zod validation still enforces string lengths.
function geminiSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(geminiSchema);
  if (value === null || typeof value !== "object") return value;
  const schema = value as Record<string, unknown>;
  return Object.fromEntries(Object.entries(schema).flatMap(([key, entry]) => {
    if (["$schema", "minLength", "maxLength"].includes(key)) return [];
    if (key === "const") return [["enum", [entry]]];
    if (key === "exclusiveMinimum" && schema.type === "integer" && typeof entry === "number") return [["minimum", Math.floor(entry) + 1]];
    return [[key, geminiSchema(entry)]];
  }));
}
export const GeminiResponseJsonSchema = geminiSchema(z.toJSONSchema(AgentResponseSchema));
export const GeminiMemoryJsonSchema = geminiSchema(z.toJSONSchema(MemorySummarySchema));

export interface GeminiClientOptions {
  apiKey?: string;
  model?: string;
  thinkingLevel?: string;
  timeoutMs?: number;
  /** SDK transport seam for offline tests. */
  generateContent?: (params: GenerateContentParameters) => Promise<GenerateContentResponse>;
}

export class GeminiClient implements ModelClient {
  readonly promptOptions = { nativeStructuredOutput: true } as const;
  readonly model: string;
  readonly thinkingLevel: ThinkingLevel | undefined;
  private readonly request: (params: GenerateContentParameters) => Promise<GenerateContentResponse>;
  private readonly apiKey: string;

  constructor(options: GeminiClientOptions = {}) {
    this.apiKey = (options.apiKey ?? process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY ?? "").trim();
    this.model = (options.model ?? process.env.GEMINI_MODEL ?? DEFAULT_GEMINI_MODEL).trim();
    if (!this.model) throw new Error("Gemini model must not be empty");
    const thinkingLevel = (options.thinkingLevel ?? process.env.GEMINI_THINKING_LEVEL ?? "").trim().toUpperCase();
    if (thinkingLevel && !thinkingLevels.includes(thinkingLevel as ThinkingLevel)) {
      throw new Error("GEMINI_THINKING_LEVEL must be minimal, low, medium, high, or xhigh (leave empty for the model default)");
    }
    this.thinkingLevel = thinkingLevel ? thinkingLevel as ThinkingLevel : undefined;
    if (!this.apiKey && !options.generateContent) throw new Error("Set GEMINI_API_KEY in your environment or .env file, or use --mock for the console preview");
    const timeout = options.timeoutMs ?? 120_000;
    if (!Number.isSafeInteger(timeout) || timeout <= 0) throw new Error("Gemini timeout must be a positive integer in milliseconds");
    if (options.generateContent) this.request = options.generateContent;
    else {
      const ai = new GoogleGenAI({ apiKey: this.apiKey, httpOptions: {
        timeout, retryOptions: { attempts: 10, initialDelay: 5, maxDelay: 60 },
      } });
      this.request = params => ai.models.generateContent(params);
    }
  }

  async generate(prompt: PromptPayload, context: ModelContext): Promise<unknown> {
    return this.generateJson(prompt, context, GeminiResponseJsonSchema, 16_384);
  }

  async summarize(prompt: PromptPayload, context: ModelContext): Promise<unknown> {
    return this.generateJson(prompt, context, GeminiMemoryJsonSchema, 8192, "memory summary");
  }

  private async generateJson(prompt: PromptPayload, context: ModelContext, schema: unknown, maxOutputTokens: number, purpose = "turn"): Promise<unknown> {
    const label = `${context.agentId}, tick ${context.tick}, model ${this.model}, ${purpose}`;
    const started = performance.now();
    const metadata = (): ModelRequestMetadata => ({ model: this.model,
      ...(this.thinkingLevel === undefined ? {} : { thinkingLevel: this.thinkingLevel.toLowerCase() }),
      elapsedMs: Math.round(performance.now() - started) });
    let response: GenerateContentResponse;
    try {
      response = await this.request({ model: this.model, contents: prompt.userPrompt, config: {
        systemInstruction: prompt.systemPrompt, responseMimeType: "application/json",
        responseJsonSchema: schema, candidateCount: 1, maxOutputTokens,
        ...(this.thinkingLevel === undefined ? {} : { thinkingConfig: { thinkingLevel: this.thinkingLevel } }),
      } });
    } catch (error) {
      context.reportMetadata?.(metadata());
      let detail = error instanceof Error ? error.message : String(error);
      if (this.apiKey) detail = detail.split(this.apiKey).join("[REDACTED]");
      throw new Error(`Gemini request failed (${label}): ${detail}`);
    }
    const usage = response.usageMetadata;
    const count = (value: number | undefined): number | undefined =>
      value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
    const counters = {
      inputTokens: count(usage?.promptTokenCount), cachedInputTokens: count(usage?.cachedContentTokenCount),
      outputTokens: count(usage?.candidatesTokenCount), thinkingTokens: count(usage?.thoughtsTokenCount),
    };
    context.reportMetadata?.({ ...metadata(),
      ...(response.modelVersion === undefined ? {} : { modelVersion: response.modelVersion }),
      ...Object.fromEntries(Object.entries(counters).filter(([, value]) => value !== undefined)),
    });
    const text = response.text;
    const finishReason = response.candidates?.[0]?.finishReason;
    const raw = { text: text ?? null, finishReason: finishReason ?? null, promptFeedback: response.promptFeedback ?? null,
      modelVersion: response.modelVersion ?? this.model, responseId: response.responseId ?? null, usageMetadata: response.usageMetadata ?? null };
    if (response.promptFeedback?.blockReason || (finishReason && finishReason !== "STOP")) {
      throw new ModelOutputError(`Gemini did not complete a response (${label}): ${response.promptFeedback?.blockReason ?? finishReason}`, raw);
    }
    if (!text?.trim()) throw new ModelOutputError(`Gemini returned an empty response (${label})`, raw);
    let parsed: unknown;
    try { parsed = JSON.parse(text); }
    catch { throw new ModelOutputError(`Gemini returned invalid JSON (${label})`, raw); }
    if (parsed === null) throw new ModelOutputError(`Gemini returned null instead of an agent response (${label})`, raw);
    return parsed;
  }
}
