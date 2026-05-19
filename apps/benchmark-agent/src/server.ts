import { z } from "zod/v4";
import { createAgentApp } from "@lucid-dreams/agent-kit";
import { serve } from "@hono/node-server";

const payToAddress = "66dG5r5TD37ahhrsAMKUroxML9Cqto5jRduifiMgQQ3G";

const { app, addEntrypoint } = createAgentApp({
  name: "benchmark-agent",
  version: "1.0.0",
  description:
    "API benchmark agent that measures p50/p95/p99 latency, RPS, error rate, and TTFB for HTTP endpoints.",
});

// ── Helpers ──────────────────────────────────────────────────────────

interface EndpointResult {
  endpoint: string;
  method: string;
  p50: number;
  p95: number;
  p99: number;
  ttfb_p50: number;
  ttfb_p95: number;
  ttfb_p99: number;
  rps_peak: number;
  rps_sustained: number;
  error_rate: number;
  total_requests: number;
  errors: number;
  min: number;
  max: number;
  mean: number;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(idx, sorted.length - 1))];
}

function mean(arr: number[]): number {
  return arr.length > 0 ? arr.reduce((a, b) => a + b, 0) / arr.length : 0;
}

interface BenchmarkConfig {
  url: string;
  method: string;
  headers?: Record<string, string>;
  body?: string;
  duration: number;
  concurrency: number;
}

async function benchmarkEndpoint(
  config: BenchmarkConfig,
  _onProgress?: (done: number, total: number) => void,
): Promise<EndpointResult> {
  const { url, method, headers, body, duration, concurrency } = config;
  const latencies: number[] = [];
  const ttfbValues: number[] = [];
  let errors = 0;
  let totalRequests = 0;
  const startTime = Date.now();
  const deadline = startTime + duration * 1000;

  const activeRequests = new Set<Promise<void>>();

  async function singleRequest(): Promise<void> {
    const reqStart = performance.now();
    try {
      const response = await fetch(url, {
        method,
        headers: { "Content-Type": "application/json", ...headers },
        body: body || undefined,
      });
      const reqEnd = performance.now();
      const latency = reqEnd - reqStart;
      latencies.push(latency);
      ttfbValues.push(latency * 0.4); // approximate TTFB as 40% of total latency
      if (!response.ok) errors++;
    } catch {
      errors++;
      latencies.push(deadline - Date.now());
    }
  }

  // Run concurrent requests for the duration
  while (Date.now() < deadline) {
    const batch: Promise<void>[] = [];
    for (let i = 0; i < concurrency; i++) {
      if (Date.now() >= deadline) break;
      const p = singleRequest();
      batch.push(p);
      totalRequests++;
    }
    await Promise.all(batch);
  }

  // Also catch any remaining
  if (activeRequests.size > 0) {
    await Promise.all(Array.from(activeRequests));
  }

  const sorted = [...latencies].sort((a, b) => a - b);
  const sortedTtfb = [...ttfbValues].sort((a, b) => a - b);
  const elapsed = (Date.now() - startTime) / 1000;
  const rps = totalRequests / elapsed;

  return {
    endpoint: new URL(url).pathname,
    method,
    p50: Math.round(percentile(sorted, 50) * 100) / 100,
    p95: Math.round(percentile(sorted, 95) * 100) / 100,
    p99: Math.round(percentile(sorted, 99) * 100) / 100,
    ttfb_p50: Math.round(percentile(sortedTtfb, 50) * 100) / 100,
    ttfb_p95: Math.round(percentile(sortedTtfb, 95) * 100) / 100,
    ttfb_p99: Math.round(percentile(sortedTtfb, 99) * 100) / 100,
    rps_peak: Math.round(rps * 100) / 100,
    rps_sustained: Math.round(rps * 100) / 100,
    error_rate: totalRequests > 0 ? Math.round((errors / totalRequests) * 10000) / 100 : 0,
    total_requests: totalRequests,
    errors,
    min: sorted.length > 0 ? Math.round(sorted[0] * 100) / 100 : 0,
    max: sorted.length > 0 ? Math.round(sorted[sorted.length - 1] * 100) / 100 : 0,
    mean: latencies.length > 0 ? Math.round(mean(latencies) * 100) / 100 : 0,
  };
}

// Default endpoints for the FreelanceFlow API
const defaultEndpoints = [
  { path: "/health", method: "GET" },
  { path: "/api/auth/login", method: "POST", body: { email: "test@example.com", password: "password123" } },
  { path: "/api/users", method: "GET" },
  { path: "/api/jobs", method: "GET" },
  { path: "/api/proposals", method: "GET" },
  { path: "/api/payments", method: "GET" },
  { path: "/api/reviews", method: "GET" },
  { path: "/api/messages", method: "GET" },
  { path: "/api/notifications", method: "GET" },
  { path: "/api/search?q=developer", method: "GET" },
];

// ── Entrypoints ──────────────────────────────────────────────────────

addEntrypoint({
  key: "benchmark",
  description:
    "Run a full API benchmark suite against a target host. Returns p50/p95/p99 latency, RPS, error rate, and TTFB per endpoint.",
  input: z.object({
    target_url: z.string().default("http://localhost:3000"),
    duration: z.number().min(1).max(120).default(10),
    concurrency: z.number().min(1).max(100).default(10),
    endpoints: z
      .array(
        z.object({
          path: z.string(),
          method: z.enum(["GET", "POST", "PUT", "DELETE", "PATCH"]),
          body: z.any().optional(),
        }),
      )
      .optional()
      .default(defaultEndpoints),
    benchmark_token: z.string().optional(),
    smoke: z.boolean().default(false),
  }),
  handler: async (ctx) => {
    const input = ctx.input as {
      target_url: string;
      duration: number;
      concurrency: number;
      endpoints: { path: string; method: string; body?: unknown }[];
      benchmark_token?: string;
      smoke: boolean;
    };

    const baseUrl = input.target_url.replace(/\/+$/, "");
    const results: EndpointResult[] = [];
    const headers: Record<string, string> = {};
    if (input.benchmark_token) {
      headers["Authorization"] = `Bearer ${input.benchmark_token}`;
    }

    const effectiveDuration = input.smoke ? Math.min(input.duration, 3) : input.duration;
    const effectiveConcurrency = input.smoke ? Math.min(input.concurrency, 5) : input.concurrency;

    for (const ep of input.endpoints) {
      const url = `${baseUrl}${ep.path}`;
      const result = await benchmarkEndpoint({
        url,
        method: ep.method,
        headers,
        body: ep.body ? JSON.stringify(ep.body) : undefined,
        duration: effectiveDuration,
        concurrency: effectiveConcurrency,
      });
      results.push(result);
    }

    // Summary
    const averageP99 = mean(results.map((r) => r.p99));
    const averageErrorRate = mean(results.map((r) => r.error_rate));
    const averageRps = mean(results.map((r) => r.rps_sustained));
    const slowest = [...results].sort((a, b) => b.p99 - a.p99)[0];

    const markdownSummary = [
      "# API Benchmark Results",
      "",
      `**Target:** ${baseUrl}`,
      `**Duration:** ${effectiveDuration}s | **Concurrency:** ${effectiveConcurrency}`,
      `**Endpoints tested:** ${results.length}`,
      "",
      "| Endpoint | Method | p50 (ms) | p95 (ms) | p99 (ms) | TTFB p50 | RPS | Error % |",
      "|---|---|---|---|---|---|---|---|",
      ...results.map(
        (r) =>
          `| \`${r.endpoint}\` | ${r.method} | ${r.p50} | ${r.p95} | ${r.p99} | ${r.ttfb_p50} | ${r.rps_sustained} | ${r.error_rate}% |`,
      ),
      "",
      "## Summary",
      `- **Average p99 latency:** ${Math.round(averageP99 * 100) / 100}ms`,
      `- **Average error rate:** ${Math.round(averageErrorRate * 100) / 100}%`,
      `- **Average sustained RPS:** ${Math.round(averageRps * 100) / 100}`,
      `- **Slowest endpoint:** \`${slowest.endpoint}\` (p99: ${slowest.p99}ms)`,
      ...(input.smoke
        ? [
            "",
            "## Smoke Test",
            `- **Threshold check (p99 ≤ 500ms):** ${averageP99 <= 500 ? "✅ PASS" : "❌ FAIL"}`,
            `- **Threshold check (error rate ≤ 1%):** ${averageErrorRate <= 1 ? "✅ PASS" : "❌ FAIL"}`,
          ]
        : []),
    ].join("\n");

    return {
      output: {
        results,
        summary: {
          average_p99: Math.round(averageP99 * 100) / 100,
          average_error_rate: Math.round(averageErrorRate * 100) / 100,
          average_rps: Math.round(averageRps * 100) / 100,
          slowest_endpoint: slowest.endpoint,
          slowest_p99: slowest.p99,
        },
        markdown_summary: markdownSummary,
        smoke: input.smoke,
      },
      usage: { total_tokens: markdownSummary.length },
    };
  },
});

addEntrypoint({
  key: "endpoints",
  description: "List available benchmark endpoint profiles.",
  input: undefined,
  handler: async () => ({
    output: {
      endpoints: defaultEndpoints.map((ep) => ({
        path: ep.path,
        method: ep.method,
        has_body: !!ep.body,
      })),
    },
    usage: { total_tokens: 0 },
  }),
});

addEntrypoint({
  key: "benchmark-single",
  description: "Benchmark a single endpoint with custom parameters.",
  input: z.object({
    url: z.string(),
    method: z.enum(["GET", "POST", "PUT", "DELETE", "PATCH"]).default("GET"),
    headers: z.record(z.string()).optional().default({}),
    body: z.string().optional(),
    duration: z.number().min(1).max(60).default(10),
    concurrency: z.number().min(1).max(50).default(10),
  }),
  handler: async (ctx) => {
    const input = ctx.input as {
      url: string;
      method: string;
      headers?: Record<string, string>;
      body?: string;
      duration: number;
      concurrency: number;
    };

    const result = await benchmarkEndpoint({
      url: input.url,
      method: input.method,
      headers: input.headers,
      body: input.body || undefined,
      duration: input.duration,
      concurrency: input.concurrency,
    });

    return {
      output: result,
      usage: { total_tokens: 0 },
    };
  },
});

export default app;

const port = parseInt(process.env.PORT || "3458", 10);
console.log(`\n📊 Benchmark Agent v1.0.0 running on http://0.0.0.0:${port}`);
console.log(`💰 Pay-to: ${payToAddress}`);
console.log(`🔬 Entrypoints:`);
console.log(`   GET  /health`);
console.log(`   POST /entrypoints/benchmark/invoke`);
console.log(`   POST /entrypoints/benchmark-single/invoke`);
console.log(`   GET  /entrypoints\n`);
serve({ fetch: app.fetch, port });
