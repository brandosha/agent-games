/** Private request diagnostics; absent counters mean unknown, not zero. */
export interface ModelRequestMetadata {
  model: string;
  modelVersion?: string;
  thinkingLevel?: string;
  elapsedMs: number;
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  thinkingTokens?: number;
}

export interface ModelUsageContext {
  reportMetadata?: (metadata: ModelRequestMetadata) => void;
}

export class ModelUsageSummary {
  calls = 0;
  reportedCalls = 0;
  cacheReportedCalls = 0;
  inputTokens = 0;
  cachedInputTokens = 0;
  cacheEligibleInputTokens = 0;

  record(metadata: ModelRequestMetadata | undefined): void {
    this.calls++;
    if (metadata?.inputTokens !== undefined) {
      this.reportedCalls++;
      this.inputTokens += metadata.inputTokens;
      if (metadata.cachedInputTokens !== undefined) {
        this.cacheReportedCalls++;
        this.cachedInputTokens += metadata.cachedInputTokens;
        this.cacheEligibleInputTokens += metadata.inputTokens;
      }
    }
  }

  format(): string {
    const rate = this.cacheReportedCalls === 0 || this.cacheEligibleInputTokens === 0
      ? "unknown" : `${(100 * this.cachedInputTokens / this.cacheEligibleInputTokens).toFixed(1)}%`;
    return `Model usage: ${this.inputTokens} reported input tokens (${this.reportedCalls}/${this.calls} calls); ` +
      `${this.cachedInputTokens} reported cached tokens; cache read ${rate} (${this.cacheReportedCalls}/${this.calls} calls with both counters). ` +
      "Elapsed request times include SDK retries.";
  }
}
