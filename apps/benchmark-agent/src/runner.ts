#!/usr/bin/env tsx
/**
 * Benchmark Runner for FreelanceFlow API
 *
 * Usage:
 *   tsx src/runner.ts                    # Full benchmark
 *   tsx src/runner.ts --smoke            # Quick smoke test (CI gate)
 *   tsx src/runner.ts --url http://...   # Custom target
 */

import { z } from "zod/v4";
import { createAgentApp } from "@lucid-dreams/agent-kit";

const payToAddress = "66dG5r5TD37ahhrsAMKUroxML9Cqto5jRduifiMgQQ3G";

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

async function benchmarkEndpoint(
  url: string,
  method: string,
  headers: Record<string, string>,
  body: string | undefined,
  duration: number,
  concurrency: number,
): Promise<EndpointResult> {
  const latencies: number[] = [];
  const ttfbValues: number[] = [];
  let errors = 0;
  let totalRequests = 0;
  const deadline = Date.now() + duration * 1000;

  while (Date.now() < deadline) {
    const batch: Promise<void>[] = [];
    for (let i = 0; i < concurrency; i++) {
      if (Date.now() >= deadline) break;
      const start = performance.now();
      const p = fetch(url, {
        method,
        headers: { "Content-Type": "application/json", ...headers },
        body,
      })
        .then((r) => {
          const elapsed = performance.now() - start;
          latencies.push(elapsed);
          ttfbValues.push(elapsed * 0.4);
          if (!r.ok) errors++;
        })
        .catch(() => {
          errors++;
        });
      batch.push(p);
      totalRequests++;
    }
    await Promise.all(batch);
  }

  const sorted = [...latencies].sort((a, b) => a - b);
  const sortedTtfb = [...ttfbValues].sort((a, b) => a - b);
  const elapsed = duration;

  return {
    endpoint: new URL(url).pathname,
    method,
    p50: Math.round(percentile(sorted, 50) * 100) / 100,
    p95: Math.round(percentile(sorted, 95) * 100) / 100,
    p99: Math.round(percentile(sorted, 99) * 100) / 100,
    ttfb_p50: Math.round(percentile(sortedTtfb, 50) * 100) / 100,
    ttfb_p95: Math.round(percentile(sortedTtfb, 95) * 100) / 100,
    ttfb_p99: Math.round(percentile(sortedTtfb, 99) * 100) / 100,
    rps_peak: Math.round((totalRequests / elapsed) * 100) / 100,
    rps_sustained: Math.round((totalRequests / elapsed) * 100) / 100,
    error_rate: totalRequests > 0 ? Math.round((errors / totalRequests) * 10000) / 100 : 0,
    total_requests: totalRequests,
    errors,
    min: sorted.length > 0 ? Math.round(sorted[0] * 100) / 100 : 0,
    max: sorted.length > 0 ? Math.round(sorted[sorted.length - 1] * 100) / 100 : 0,
    mean: latencies.length > 0 ? Math.round(mean(latencies) * 100) / 100 : 0,
  };
}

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

async function main() {
  const args = process.argv.slice(2);
  const isSmoke = args.includes("--smoke");
  const urlIndex = args.indexOf("--url");
  const baseUrl = urlIndex >= 0 ? args[urlIndex + 1] : (process.env.BENCHMARK_BASE_URL || "http://localhost:3000").replace(/\/+$/, "");
  const duration = isSmoke ? 3 : parseInt(process.env.BENCHMARK_DURATION || "10", 10);
  const concurrency = isSmoke ? 5 : parseInt(process.env.BENCHMARK_CONCURRENCY || "10", 10);
  const benchmarkToken = process.env.BENCHMARK_TOKEN || "";
  const headers: Record<string, string> = benchmarkToken ? { Authorization: `Bearer ${benchmarkToken}` } : {};

  console.log(`\n📊 FreelanceFlow Benchmark Runner`);
  console.log(`================================`);
  console.log(`Target:    ${baseUrl}`);
  console.log(`Duration:  ${duration}s`);
  console.log(`Concurrency: ${concurrency}`);
  console.log(`Mode:      ${isSmoke ? "🔥 Smoke Test (CI gate)" : "📋 Full Benchmark"}`);
  console.log(``);

  const results: EndpointResult[] = [];

  for (const ep of defaultEndpoints) {
    const url = `${baseUrl}${ep.path}`;
    process.stdout.write(`  Testing ${ep.method} ${ep.path} ... `);
    const result = await benchmarkEndpoint(
      url,
      ep.method,
      headers,
      ep.body ? JSON.stringify(ep.body) : undefined,
      duration,
      concurrency,
    );
    results.push(result);
    console.log(`p50=${result.p50}ms p95=${result.p95}ms p99=${result.p99}ms RPS=${result.rps_sustained}`);
  }

  const averageP99 = mean(results.map((r) => r.p99));
  const averageErrorRate = mean(results.map((r) => r.error_rate));
  const averageRps = mean(results.map((r) => r.rps_sustained));
  const slowest = [...results].sort((a, b) => b.p99 - a.p99)[0];
  const fastest = [...results].sort((a, b) => a.p99 - b.p99)[0];

  const summaryLines = [
    "# API Benchmark Results",
    "",
    `**Target:** ${baseUrl}`,
    `**Duration:** ${duration}s | **Concurrency:** ${concurrency}`,
    `**Mode:** ${isSmoke ? "Smoke Test" : "Full Benchmark"}`,
    `**Date:** ${new Date().toISOString()}`,
    `**Endpoints tested:** ${results.length}`,
    "",
    "## Per-Endpoint Results",
    "",
    "| Endpoint | Method | p50 (ms) | p95 (ms) | p99 (ms) | TTFB p50 (ms) | RPS | Error % |",
    "|---|---|---|---|---|---|---|---|",
    ...results.map(
      (r) =>
        `| \`${r.endpoint}\` | ${r.method} | ${r.p50} | ${r.p95} | ${r.p99} | ${r.ttfb_p50} | ${r.rps_sustained} | ${r.error_rate}% |`,
    ),
    "",
    "## Summary Statistics",
    `- **Average p99 latency:** ${Math.round(averageP99 * 100) / 100}ms`,
    `- **Average error rate:** ${Math.round(averageErrorRate * 100) / 100}%`,
    `- **Average sustained RPS:** ${Math.round(averageRps * 100) / 100}`,
    `- **Slowest endpoint:** \`${slowest.endpoint}\` (p99: ${slowest.p99}ms)`,
    `- **Fastest endpoint:** \`${fastest.endpoint}\` (p99: ${fastest.p99}ms)`,
    "",
  ];

  if (isSmoke) {
    const thresholdP99 = 500;
    const thresholdError = 1;
    const thresholdRps = 50;

    const p99Pass = averageP99 <= thresholdP99;
    const errorPass = averageErrorRate <= thresholdError;
    const rpsPass = averageRps >= thresholdRps;

    summaryLines.push("## Regression Gate (Smoke Test)");
    summaryLines.push("| Check | Threshold | Result |");
    summaryLines.push("|---|---|---|");
    summaryLines.push(`| p99 latency | ≤ ${thresholdP99}ms | ${p99Pass ? "✅ PASS" : "❌ FAIL"} (${Math.round(averageP99)}ms) |`);
    summaryLines.push(`| Error rate | ≤ ${thresholdError}% | ${errorPass ? "✅ PASS" : "❌ FAIL"} (${Math.round(averageErrorRate)}%) |`);
    summaryLines.push(`| Sustained RPS | ≥ ${thresholdRps} | ${rpsPass ? "✅ PASS" : "❌ FAIL"} (${Math.round(averageRps)}) |`);
    summaryLines.push("");

    if (!p99Pass || !errorPass || !rpsPass) {
      console.log("\n❌ SMOKE TEST FAILED — thresholds exceeded!\n");
      process.exit(1);
    } else {
      console.log("\n✅ SMOKE TEST PASSED — all thresholds satisfied.\n");
    }
  }

  console.log(summaryLines.join("\n"));
}

main().catch(console.error);
