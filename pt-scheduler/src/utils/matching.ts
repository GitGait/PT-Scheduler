import { getApiHeaders } from "../api/auth";
import Fuse from "fuse.js";
import { fetchWithTimeout } from "../api/request";

// ---------------------------------------------------------------------------
// Nickname mapping for alias expansion
// ---------------------------------------------------------------------------

const nicknameMap: Record<string, string[]> = {
  robert: ["bob", "bobby", "rob"],
  william: ["bill", "billy", "will"],
  richard: ["rick", "ricky", "dick"],
  margaret: ["maggie", "peggy"],
  elizabeth: ["liz", "lizzy", "beth", "betty"],
  jennifer: ["jen", "jenny"],
  michael: ["mike", "mikey"],
  james: ["jim", "jimmy"],
  joseph: ["joe", "joey"],
  thomas: ["tom", "tommy"],
  christopher: ["chris"],
  daniel: ["dan", "danny"],
  matthew: ["matt"],
  anthony: ["tony"],
  patricia: ["pat", "patty"],
  katherine: ["kate", "kathy", "katie"],
  deborah: ["deb", "debbie"],
  barbara: ["barb", "barbie"],
  susan: ["sue", "susie"],
};

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface MatchCandidate {
  id: string;
  fullName: string;
  nicknames: string[];
}

export type MatchTier = "auto" | "confirm" | "manual";

export interface MatchResult {
  candidate: MatchCandidate | null;
  confidence: number;
  alternatives: { candidate: MatchCandidate; confidence: number }[];
  tier: MatchTier;
}

// ---------------------------------------------------------------------------
// Helper functions
// ---------------------------------------------------------------------------

export function normalizeNameForMatch(value: string): string {
  return value.toLowerCase().replace(/\s+/g, " ").trim();
}

function tokenSet(value: string): Set<string> {
  // Commas and periods aren't part of a name: "SMITH, JOHN" is "John Smith".
  return new Set(normalizeNameForMatch(value.replace(/[.,]/g, " ")).split(" "));
}

function expandAliases(tokens: Set<string>): Set<string> {
  const expanded = new Set(tokens);
  for (const [formal, nicknames] of Object.entries(nicknameMap)) {
    if (tokens.has(formal)) {
      for (const n of nicknames) expanded.add(n);
    }
    if (nicknames.some((n) => tokens.has(n))) {
      expanded.add(formal);
      for (const n of nicknames) expanded.add(n);
    }
  }
  return expanded;
}

// Shown for a good match that still needs the user to confirm it.
const UNSURE_CONFIDENCE = 85;

function getTier(confidence: number): MatchTier {
  if (confidence >= 90) return "auto";
  if (confidence >= 70) return "confirm";
  return "manual";
}

// ---------------------------------------------------------------------------
// Stage 1: Exact + Nickname Token Matching
// ---------------------------------------------------------------------------

export function matchCandidate(
  rawName: string,
  candidates: MatchCandidate[]
): { candidate: MatchCandidate | null; confidence: number } {
  const inputTokens = expandAliases(tokenSet(rawName));
  let best: { candidate: MatchCandidate | null; confidence: number } = {
    candidate: null,
    confidence: 0,
  };

  for (const candidate of candidates) {
    const nameTokens = expandAliases(tokenSet(candidate.fullName));
    for (const nickname of candidate.nicknames) {
      for (const token of tokenSet(nickname)) {
        nameTokens.add(token);
      }
    }

    const overlap = [...inputTokens].filter((token) => nameTokens.has(token))
      .length;
    const confidence = Math.round(
      (overlap / Math.max(inputTokens.size, 1)) * 100
    );

    if (confidence > best.confidence) {
      best = { candidate, confidence };
    }
  }

  return best;
}

// ---------------------------------------------------------------------------
// Stage 2: Fuzzy Matching with Fuse.js
// ---------------------------------------------------------------------------

function fuzzyMatch(
  rawName: string,
  candidates: MatchCandidate[]
): { candidate: MatchCandidate | null; confidence: number; all: { candidate: MatchCandidate; confidence: number }[] } {
  if (candidates.length === 0) {
    return { candidate: null, confidence: 0, all: [] };
  }

  const fuse = new Fuse(candidates, {
    keys: [
      { name: "fullName", weight: 0.7 },
      { name: "nicknames", weight: 0.3 },
    ],
    threshold: 0.4,
    includeScore: true,
  });

  const results = fuse.search(rawName);

  if (results.length === 0) {
    return { candidate: null, confidence: 0, all: [] };
  }

  const all = results.map((r) => ({
    candidate: r.item,
    confidence: Math.round((1 - (r.score ?? 0)) * 100),
  }));

  return {
    candidate: all[0].candidate,
    confidence: all[0].confidence,
    all,
  };
}

/** True when the names differ by one typed, missing or swapped letter at most. */
function isOneTypoApart(nameA: string, nameB: string): boolean {
  const [a, b] = [nameA, nameB].map((name) => [...tokenSet(name)].sort().join(" "));
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const restA = a.slice(start, endA);
  const restB = b.slice(start, endB);
  if (restA.length <= 1 && restB.length <= 1) return true;
  return restA.length === 2 && restB.length === 2 && restA[0] === restB[1] && restA[1] === restB[0];
}

/**
 * Existing patients who may be the same person as a name about to be added:
 * same words in any order, a known nickname, a missing middle name, or a typo.
 */
export function findPossibleDuplicates<T extends MatchCandidate>(fullName: string, patients: T[]): T[] {
  const entered: MatchCandidate = { id: "", fullName, nicknames: [] };
  // One word alone ("Maria") is contained in too many names to mean anything.
  const contains = (name: string, other: MatchCandidate) =>
    tokenSet(name).size > 1 && matchCandidate(name, [other]).confidence >= 90;

  return patients.filter(
    (p) =>
      isOneTypoApart(fullName, p.fullName) || contains(fullName, p) || contains(p.fullName, entered)
  );
}

// ---------------------------------------------------------------------------
// Stage 3: AI Fallback (calls /api/match-patient)
// ---------------------------------------------------------------------------

interface AIMatchResponse {
  matchedName: string | null;
  confidence: number;
}

async function aiMatch(
  rawName: string,
  candidates: MatchCandidate[]
): Promise<{ candidate: MatchCandidate | null; confidence: number }> {
  try {
    const candidateNames = candidates.map((c) => c.fullName);

    const response = await fetchWithTimeout("/api/match-patient", {
      method: "POST",
      headers: await getApiHeaders(),
      body: JSON.stringify({ ocrName: rawName, candidateNames }),
    });

    if (!response.ok) {
      return { candidate: null, confidence: 0 };
    }

    const data: AIMatchResponse = await response.json();

    if (!data.matchedName) {
      return { candidate: null, confidence: data.confidence };
    }

    // Find the candidate that matches the AI response
    const matched = candidates.find(
      (c) => c.fullName.toLowerCase() === data.matchedName!.toLowerCase()
    );

    return {
      candidate: matched ?? null,
      confidence: data.confidence,
    };
  } catch {
    // AI fallback failed - return no match
    return { candidate: null, confidence: 0 };
  }
}

// ---------------------------------------------------------------------------
// Main Entry Point: 3-Stage Matching
// ---------------------------------------------------------------------------

export interface MatchPatientOptions {
  /** Skip AI fallback (useful for testing or offline mode) */
  skipAI?: boolean;
}

export async function matchPatient(
  rawName: string,
  candidates: MatchCandidate[],
  options: MatchPatientOptions = {}
): Promise<MatchResult> {
  if (candidates.length === 0) {
    return {
      candidate: null,
      confidence: 0,
      alternatives: [],
      tier: "manual",
    };
  }

  // Stage 1: Exact + Nickname matching
  const stage1 = matchCandidate(rawName, candidates);

  if (stage1.confidence >= 90) {
    const strong = candidates
      .map((c) => ({ candidate: c, confidence: matchCandidate(rawName, [c]).confidence }))
      .filter((r) => r.confidence >= 90);
    // Several patients can fit ("GARCIA, MARIA" fits both Maria A and Maria L).
    // Only pick one without asking if its name is the only exact match.
    const inputTokens = tokenSet(rawName);
    const exact = strong.filter((r) => {
      const tokens = tokenSet(r.candidate.fullName);
      return tokens.size === inputTokens.size && [...tokens].every((t) => inputTokens.has(t));
    });
    const best = exact[0] ?? strong[0];
    const isCertain =
      inputTokens.size > 1 && (exact.length === 1 || (exact.length === 0 && strong.length === 1));

    return {
      candidate: best.candidate,
      confidence: isCertain ? best.confidence : UNSURE_CONFIDENCE,
      alternatives: strong.filter((r) => r !== best).slice(0, 3),
      tier: isCertain ? "auto" : "confirm",
    };
  }

  // Stage 2: Fuzzy matching with Fuse.js
  const stage2 = fuzzyMatch(rawName, candidates);

  // Use the better result from stage 1 or 2
  let bestConfidence = Math.max(stage1.confidence, stage2.confidence);
  let bestCandidate = stage1.confidence >= stage2.confidence
    ? stage1.candidate
    : stage2.candidate;

  if (bestConfidence >= 70) {
    // Collect alternatives from fuzzy results
    const alternatives = stage2.all
      .filter((r) => r.candidate.id !== bestCandidate?.id)
      .slice(0, 3);

    // A close runner-up (Mario / Maria Garcia) needs the user to choose.
    const hasRival = alternatives.some((r) => bestConfidence - r.confidence <= 10);
    if (hasRival) {
      bestConfidence = Math.min(bestConfidence, UNSURE_CONFIDENCE);
    }

    return {
      candidate: bestCandidate,
      confidence: bestConfidence,
      alternatives,
      tier: getTier(bestConfidence),
    };
  }

  // Stage 3: AI fallback (if enabled)
  if (!options.skipAI) {
    const stage3 = await aiMatch(rawName, candidates);

    if (stage3.confidence > bestConfidence) {
      bestConfidence = stage3.confidence;
      bestCandidate = stage3.candidate;
    }
  }

  // Collect alternatives from fuzzy results
  const alternatives = stage2.all
    .filter((r) => r.candidate.id !== bestCandidate?.id)
    .slice(0, 3);

  return {
    candidate: bestCandidate,
    confidence: bestConfidence,
    alternatives,
    tier: getTier(bestConfidence),
  };
}
