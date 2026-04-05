/**
 * Tests for pure utility functions exported from db/schema.ts.
 * These tests do NOT require a database connection.
 */

import { assertEquals } from "@std/assert";
import {
  deriveAgentName,
  extractEmail,
  getEffectiveMaxAgents,
  MAX_AGENTS_PER_USER,
} from "../db/schema.ts";

// ============ extractEmail ============

Deno.test("extractEmail - bare email address", () => {
  assertEquals(extractEmail("alice@example.com"), "alice@example.com");
});

Deno.test("extractEmail - angle bracket format", () => {
  assertEquals(extractEmail("Alice <alice@example.com>"), "alice@example.com");
});

Deno.test("extractEmail - trims whitespace", () => {
  assertEquals(extractEmail("  alice@example.com  "), "alice@example.com");
});

Deno.test("extractEmail - lowercases email", () => {
  assertEquals(extractEmail("Alice@Example.COM"), "alice@example.com");
});

Deno.test("extractEmail - angle brackets with mixed case", () => {
  assertEquals(
    extractEmail("Bob Smith <Bob@Company.COM>"),
    "bob@company.com",
  );
});

// ============ deriveAgentName ============

Deno.test("deriveAgentName - default agent address", () => {
  assertEquals(deriveAgentName("agent@emaila.gent"), "Agent");
});

Deno.test("deriveAgentName - simple name", () => {
  assertEquals(deriveAgentName("bob@emaila.gent"), "Bob");
});

Deno.test("deriveAgentName - hyphenated name", () => {
  assertEquals(deriveAgentName("my-assistant@emaila.gent"), "My Assistant");
});

Deno.test("deriveAgentName - underscore separated", () => {
  assertEquals(deriveAgentName("code_review@emaila.gent"), "Code Review");
});

Deno.test("deriveAgentName - dot separated", () => {
  assertEquals(deriveAgentName("daily.digest@emaila.gent"), "Daily Digest");
});

Deno.test("deriveAgentName - multiple separators", () => {
  assertEquals(
    deriveAgentName("my-cool.agent@emaila.gent"),
    "My Cool Agent",
  );
});

// ============ getEffectiveMaxAgents ============

Deno.test("getEffectiveMaxAgents - returns system default when null", () => {
  assertEquals(
    getEffectiveMaxAgents({ max_agents: null }),
    MAX_AGENTS_PER_USER,
  );
});

Deno.test("getEffectiveMaxAgents - returns user override when set", () => {
  assertEquals(getEffectiveMaxAgents({ max_agents: 10 }), 10);
});

Deno.test("getEffectiveMaxAgents - respects zero as valid value", () => {
  assertEquals(getEffectiveMaxAgents({ max_agents: 0 }), 0);
});

// ============ MAX_AGENTS_PER_USER ============

Deno.test("MAX_AGENTS_PER_USER is 5", () => {
  assertEquals(MAX_AGENTS_PER_USER, 5);
});
