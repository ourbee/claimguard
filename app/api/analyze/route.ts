/*
 * Copyright © 2026 Ritwik Balo. All rights reserved.
 * https://github.com/ourbee
 */

import { NextRequest, NextResponse } from "next/server";
import { extractDocument, UserFacingError, MAX_FILE_BYTES } from "@/lib/extract";
import { SYSTEM_PROMPT, wrapDocument } from "@/lib/prompt";
import { Provider, activeProviders, candidateModels, invalidateModelCache } from "@/lib/models";
import { selectPolicyExcerpts, trimHeadTail } from "@/lib/select";
import { checkRateLimit } from "@/lib/ratelimit";

export const runtime = "nodejs";
export const maxDuration = 60;

const SLOTS = ["policy", "bill", "letter"] as const;
type SlotKey = (typeof SLOTS)[number];

const SLOT_LABELS: Record<SlotKey, string> = {
  policy: "POLICY WORDING",
  bill: "HOSPITAL BILL / SETTLEMENT BREAKUP",
  letter: "INSURER LETTER / EMAIL",
};

const MAX_FILES_PER_SLOT = 6;
const MAX_IMAGES_TOTAL = 5; // Groq accepts at most 5 images per request

const CHARS_PER_TOKEN = 3.5; // rough English/PDF estimate
const IMAGE_TOKENS = 1250; // conservative estimate per attached image

const estTokens = (s: string) => Math.ceil(s.length / CHARS_PER_TOKEN);
const SYSTEM_TOKENS = estTokens(SYSTEM_PROMPT);

// Priority weights for splitting the text budget across present documents.
const DOC_WEIGHT: Record<SlotKey, number> = { policy: 0.5, bill: 0.28, letter: 0.22 };

// ---------- response shape ----------

export interface Finding {
  verdict: "UNJUSTIFIED" | "JUSTIFIED" | "UNCLEAR";
  description: string;
  amount: number | null;
  policyBasis: string;
  note: string;
}

export interface AuditResult {
  totalUnjustified: number;
  summary: string;
  findings: Finding[];
  arithmeticCheck: string;
  regulatoryNotes: string;
  emailSubject: string;
  emailBody: string;
  caveats: string;
  docNotes: string[];
}

// ---------- helpers ----------

function friendly(error: string, status: number) {
  return NextResponse.json({ error }, { status });
}

function asString(v: unknown, max = 8000): string {
  return typeof v === "string" ? v.slice(0, max).trim() : "";
}

function asAmount(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return Math.abs(v);
  if (typeof v === "string") {
    const m = v.match(/\d[\d,]*(?:\.\d+)?/);
    if (m) {
      const n = parseFloat(m[0].replace(/,/g, ""));
      if (Number.isFinite(n)) return Math.abs(n);
    }
  }
  return null;
}

function parseModelJson(content: string): Omit<AuditResult, "totalUnjustified" | "docNotes"> | null {
  let text = content.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
  text = text.replace(/^```(?:json)?/m, "").replace(/```\s*$/m, "");
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) return null;

  let raw: any;
  try {
    raw = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;

  const findings: Finding[] = (Array.isArray(raw.findings) ? raw.findings : [])
    .slice(0, 30)
    .map((f: any): Finding => {
      const v = asString(f?.verdict, 20).toUpperCase();
      return {
        verdict: v === "UNJUSTIFIED" || v === "JUSTIFIED" ? v : "UNCLEAR",
        description: asString(f?.description, 300) || "Deduction",
        amount: asAmount(f?.amount),
        policyBasis: asString(f?.policyBasis, 1500),
        note: asString(f?.note, 600),
      };
    });

  const summary = asString(raw.summary);
  if (!summary && findings.length === 0) return null;

  return {
    summary,
    findings,
    arithmeticCheck: asString(raw.arithmeticCheck),
    regulatoryNotes: asString(raw.regulatoryNotes),
    emailSubject: asString(raw.emailSubject, 300),
    emailBody: asString(raw.emailBody, 12000),
    caveats: asString(raw.caveats),
  };
}

interface ChatOutcome {
  ok: boolean;
  status: number;
  content?: string;
  errorCode?: string;
  errorMessage?: string;
}

async function callChat(
  provider: Provider,
  model: string,
  messages: any[],
  jsonMode: boolean,
  deadline: number
): Promise<ChatOutcome> {
  const body: any = {
    model,
    temperature: 0.2,
    max_tokens: provider.replyTokens,
    messages,
  };
  if (jsonMode) body.response_format = { type: "json_object" };
  // Thinking models spend hidden reasoning tokens from the reply budget; left
  // unbounded this makes replies slow, or cuts the JSON answer off entirely.
  // Gemini's OpenAI-compat layer and Groq's gpt-oss models both accept this.
  if (provider.name === "gemini" || /gpt-oss/.test(model)) body.reasoning_effort = "low";

  // Never let one attempt eat the whole serverless time budget — a slow model
  // must leave room for the fallbacks to run.
  const timeout = Math.max(5_000, Math.min(30_000, deadline - Date.now()));

  try {
    const res = await fetch(`${provider.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${provider.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    });

    if (!res.ok) {
      let code = "";
      let message = "";
      try {
        let errBody = await res.json();
        // Gemini wraps its error object in a one-element array.
        if (Array.isArray(errBody)) errBody = errBody[0];
        code = String(errBody?.error?.code || "");
        message = String(errBody?.error?.message || "");
      } catch {
        /* non-JSON error body */
      }
      return { ok: false, status: res.status, errorCode: code, errorMessage: message };
    }

    const data = await res.json();
    return { ok: true, status: 200, content: data?.choices?.[0]?.message?.content || "" };
  } catch (err: any) {
    // Timeout / network failure — report it like any other error so the
    // caller can fall through to the next model or provider.
    return { ok: false, status: 0, errorCode: "network", errorMessage: String(err?.name || err) };
  }
}

// ---------- error classification ----------

interface FailureLike {
  status: number;
  errorCode?: string;
  errorMessage?: string;
}

const failMsg = (o: FailureLike) => o.errorMessage || "";

/**
 * Squashed lowercase message, so quota metric names like
 * "GenerateRequestsPerMinutePerProjectPerModel" match "perminute".
 */
const normMsg = (o: FailureLike) => failMsg(o).replace(/[\s_-]/g, "").toLowerCase();

/** The reply wasn't usable JSON (provider-rejected or unparseable by us). */
const isBadJson = (o: FailureLike) =>
  o.errorCode === "json_validate_failed" ||
  o.errorCode === "unparseable_reply" ||
  (o.status === 400 && /json/i.test(failMsg(o)));

const isModelGone = (o: FailureLike) =>
  o.status === 404 ||
  o.errorCode === "model_decommissioned" ||
  o.errorCode === "model_not_found" ||
  /decommission|does not exist|not found|deprecated/i.test(failMsg(o));

const isTooBig = (o: FailureLike) =>
  o.status === 413 ||
  o.errorCode === "context_length_exceeded" ||
  /too large|request entity|context length|maximum context|reduce/i.test(failMsg(o));

/** Out of quota until tomorrow — only when the message clearly says daily. */
const isDailyLimit = (o: FailureLike) =>
  o.status === 429 && /perday|daily|tpd|rpd/.test(normMsg(o));

/** A per-minute *token* limit — shrinking the payload can actually help. */
const isTokenRate = (o: FailureLike) =>
  o.status === 429 && !isDailyLimit(o) && /token|tpm/.test(normMsg(o));

/** Transient congestion — a different model/provider or a retry will do. */
const isBusy = (o: FailureLike) => o.status === 429 || o.status === 503;

const isAuthFailure = (o: FailureLike) => o.status === 401 || o.status === 403;

// ---------- message assembly ----------

interface TextDoc {
  slot: SlotKey;
  name: string;
  text: string;
}

/**
 * Assembles the user message within `inputTokenBudget` scaled by `squeeze`
 * (1 = full budget, smaller = tighter, used when a first attempt is rejected
 * for being too large). Trims long text and, when very tight, drops trailing
 * images. Returns the message plus notes about what had to be shortened.
 */
function buildUserMessage(
  textDocs: TextDoc[],
  imageDataUrls: string[],
  facts: string[],
  inputTokenBudget: number,
  squeeze: number
) {
  const notes: string[] = [];
  const inputBudget = Math.floor(inputTokenBudget * squeeze);
  let remainingTokens = inputBudget - SYSTEM_TOKENS - estTokens(facts.join("\n"));

  // Fit as many images as the token budget allows, but reserve some room for
  // policy text when text docs are present (so the model can still match
  // clauses). Deriving the cap from the budget means the first attempt fits
  // by construction, instead of wasting a round-trip on a rejection.
  const hasText = textDocs.some((d) => d.text.trim().length > 0);
  const reserveForText = hasText ? 1400 : 0;
  const imageTokenBudget = Math.max(IMAGE_TOKENS, remainingTokens - reserveForText);
  let maxImages = Math.floor(imageTokenBudget / IMAGE_TOKENS);
  maxImages = Math.min(maxImages, MAX_IMAGES_TOTAL, imageDataUrls.length);
  if (imageDataUrls.length > 0) maxImages = Math.max(1, maxImages);

  const usedImages = imageDataUrls.slice(0, maxImages);
  if (usedImages.length < imageDataUrls.length) {
    notes.push(
      `Only ${usedImages.length} of ${imageDataUrls.length} images fit the free AI tier this time. Uploading the pages that show the deductions first gives the best result.`
    );
  }
  remainingTokens -= usedImages.length * IMAGE_TOKENS;

  // Split the remaining text budget across present docs by priority.
  const present = textDocs.filter((d) => d.text.trim().length > 0);
  const weightSum = present.reduce((s, d) => s + DOC_WEIGHT[d.slot], 0) || 1;
  const referenceText = textDocs
    .filter((d) => d.slot !== "policy")
    .map((d) => d.text)
    .join("\n");

  const textBudgetChars = Math.max(0, remainingTokens) * CHARS_PER_TOKEN;
  const parts: string[] = [];

  for (const doc of present) {
    const share = Math.floor((textBudgetChars * DOC_WEIGHT[doc.slot]) / weightSum);
    const sel =
      doc.slot === "policy"
        ? selectPolicyExcerpts(doc.text, referenceText, share)
        : trimHeadTail(doc.text, share);
    if (sel.trimmed) {
      notes.push(
        doc.slot === "policy"
          ? "Your policy wording was long, so ClaimGuard sent the AI only the clauses most relevant to your deductions (exclusions, limits, co-pay, room rent)."
          : `Your ${doc.slot === "bill" ? "bill" : "insurer letter"} was long and was trimmed to fit the free AI tier.`
      );
    }
    parts.push(
      wrapDocument(
        doc.slot === "policy" && sel.trimmed ? `${SLOT_LABELS[doc.slot]} (relevant excerpts)` : SLOT_LABELS[doc.slot],
        doc.name,
        sel.text
      )
    );
  }

  for (let i = 0; i < usedImages.length; i++) {
    parts.push(`[Photo/scan page attached below, #${i + 1}]`);
  }
  if (facts.length) parts.unshift(`USER-PROVIDED FACTS:\n${facts.join("\n")}`);

  const combinedText = parts.join("\n\n");
  const content: any =
    usedImages.length > 0
      ? [{ type: "text", text: combinedText }, ...usedImages.map((url) => ({ type: "image_url", image_url: { url } }))]
      : combinedText;

  return { content, notes, usedImageCount: usedImages.length };
}

// ---------- route ----------

export async function POST(req: NextRequest) {
  const providers = activeProviders();
  if (providers.length === 0) {
    return friendly("Server is missing GEMINI_API_KEY / GROQ_API_KEY. See DEPLOY.md.", 500);
  }

  const origin = req.headers.get("origin");
  if (origin) {
    try {
      if (new URL(origin).host !== req.headers.get("host")) {
        return friendly("Requests from other websites are not allowed.", 403);
      }
    } catch {
      return friendly("Requests from other websites are not allowed.", 403);
    }
  }

  const ip = (req.headers.get("x-forwarded-for") || "unknown").split(",")[0].trim();
  const rate = checkRateLimit(ip);
  if (!rate.allowed) return friendly(rate.message!, 429);

  try {
    const form = await req.formData();

    const textDocs: TextDoc[] = [];
    const imageDataUrls: string[] = [];

    for (const slot of SLOTS) {
      const entries = form.getAll(slot).filter((e): e is File => e instanceof File);
      if (entries.length > MAX_FILES_PER_SLOT) {
        return friendly(`Please upload at most ${MAX_FILES_PER_SLOT} files per document.`, 400);
      }
      const texts: string[] = [];
      let firstName = "";
      for (const file of entries) {
        if (file.size === 0) continue;
        if (file.size > MAX_FILE_BYTES) {
          return friendly(`"${file.name}" is larger than 4 MB. Please compress it and try again.`, 400);
        }
        const extracted = await extractDocument(file);
        if (extracted.kind === "text") {
          texts.push(extracted.text);
          firstName = firstName || file.name;
        } else {
          if (imageDataUrls.length < MAX_IMAGES_TOTAL) imageDataUrls.push(extracted.dataUrl);
        }
      }
      if (texts.length > 0) textDocs.push({ slot, name: firstName, text: texts.join("\n\n") });
    }

    if (textDocs.length === 0 && imageDataUrls.length === 0) {
      return friendly("Please upload at least one document before analyzing.", 400);
    }

    const useVision = imageDataUrls.length > 0;

    const facts: string[] = [];
    const sumInsured = String(form.get("sumInsured") || "").replace(/[^\d]/g, "").slice(0, 12);
    const bonus = String(form.get("bonus") || "").replace(/[^\d]/g, "").slice(0, 12);
    if (sumInsured) facts.push(`Sum insured stated by user: Rs. ${sumInsured}`);
    if (bonus) facts.push(`Accrued/cumulative bonus stated by user: Rs. ${bonus}`);

    // Try each provider in order; within a provider try up to 3 models; for
    // each model, shrink the payload and retry if it's rejected as too big.
    // Everything must finish inside the serverless time limit (60s), so slow
    // attempts are cut short to leave room for the fallbacks.
    const deadline = Date.now() + 52_000;
    const squeezes = [1, 0.65, 0.45];
    interface Failure extends FailureLike {
      provider: string;
    }
    const failures: Failure[] = [];
    let parsed: Omit<AuditResult, "totalUnjustified" | "docNotes"> | null = null;
    let notes: string[] = [];

    providerLoop: for (const provider of providers) {
      const models = await candidateModels(provider, useVision ? "vision" : "text");

      modelLoop: for (const model of models.slice(0, 3)) {
        for (const squeeze of squeezes) {
          if (Date.now() > deadline - 4_000) break providerLoop;

          const built = buildUserMessage(
            textDocs,
            imageDataUrls,
            facts,
            provider.inputTokenBudget,
            squeeze
          );
          notes = built.notes;
          const messages = [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: built.content },
          ];

          let attempt = await callChat(provider, model, messages, true, deadline);

          // The model's own JSON output failed the provider's strict
          // validation (usually a reply cut off at the token cap). Retry once
          // without strict JSON mode — our parser is lenient about fences and
          // stray text around the object.
          if (!attempt.ok && isBadJson(attempt)) {
            attempt = await callChat(provider, model, messages, false, deadline);
          }

          if (attempt.ok) {
            parsed = parseModelJson(attempt.content || "");
            if (parsed) {
              // One line, no document contents — which engine served this.
              console.log(`analyze: ok via ${provider.name}/${model} squeeze=${squeeze}`);
              break providerLoop;
            }
            // 200 with empty or non-JSON content (some thinking models do
            // this under load) — treat like any failure and move on.
            attempt = { ok: false, status: 0, errorCode: "unparseable_reply" };
          }

          failures.push({
            provider: provider.name,
            status: attempt.status,
            errorCode: attempt.errorCode,
            errorMessage: attempt.errorMessage,
          });

          if (isModelGone(attempt)) {
            invalidateModelCache(provider.name);
            continue modelLoop; // next model, restart from full size
          }
          if (isAuthFailure(attempt) || isDailyLimit(attempt)) {
            continue providerLoop; // this provider is out for the day/misconfigured
          }
          if (isTooBig(attempt) || isTokenRate(attempt)) {
            continue; // shrink and retry the same model
          }
          // Unparseable reply, per-minute request limit, 5xx, network — a
          // different model (or the other provider) may well work.
          continue modelLoop;
        }
      }
    }

    if (!parsed) {
      console.error(
        "analyze: all attempts failed — " +
          failures.map((f) => `${f.provider}:${f.status}/${f.errorCode || "?"}`).join(" ")
      );

      // Only claim "models retired" when that is actually what happened
      // everywhere; otherwise report the last (most relevant) failure.
      if (failures.length > 0 && failures.every(isModelGone)) {
        return friendly(
          "The AI models this app relies on appear to have been retired. (Site owner: see MAINTENANCE.md — a two-minute fix.)",
          502
        );
      }

      const last = failures[failures.length - 1];
      if (last && isAuthFailure(last)) {
        return friendly(
          "The server's AI keys are invalid or expired. (Site owner: check GEMINI_API_KEY / GROQ_API_KEY in Vercel — see MAINTENANCE.md.)",
          500
        );
      }
      // "Come back tomorrow" only when EVERY provider is out for the day —
      // a single provider's daily limit just means the other one was tried.
      if (last && isDailyLimit(last) && failures.every((f) => isDailyLimit(f) || isAuthFailure(f))) {
        return friendly(
          "Today's free analysis capacity has been used up. Please come back tomorrow — ClaimGuard has not kept your documents.",
          429
        );
      }
      if (last && isTooBig(last)) {
        return friendly(
          "Even after trimming, your documents are too large for the free AI tier. Try uploading just the policy pages with the relevant clauses and the bill pages showing the deductions.",
          413
        );
      }
      if (last && isBadJson(last)) {
        return friendly(
          "The AI had trouble producing a readable answer for these documents. Please try again — this is usually temporary.",
          502
        );
      }
      // Everything else (rate blips, 503 congestion, timeouts, odd 5xx) is
      // transient: honest advice is simply to retry shortly.
      return friendly(
        "The AI service is busy right now. Please wait a minute and try again — ClaimGuard has not kept your documents.",
        failures.some(isBusy) ? 429 : 502
      );
    }

    const totalUnjustified = parsed.findings
      .filter((f) => f.verdict === "UNJUSTIFIED" && f.amount !== null)
      .reduce((sum, f) => sum + (f.amount as number), 0);

    const result: AuditResult = { totalUnjustified, ...parsed, docNotes: notes };
    return NextResponse.json({ result });
  } catch (err: any) {
    if (err instanceof UserFacingError) return friendly(err.message, 400);
    console.error(`analyze: unexpected ${err?.name || "error"}`);
    return friendly("Something went wrong while analyzing your documents. Please try again.", 500);
  }
}
