/**
 * Smart PostgreSQL-backed search utilities:
 * - Query normalization & multi-keyword tokenization
 * - Domain synonym expansion (course, role, portal concepts)
 * - Bounded SQL typo-candidate generation + trigram-friendly OR filter builder
 * - Deterministic relevance ranking with Levenshtein typo tolerance & matched-term output
 */

const STOP_WORDS = new Set(['the', 'and', 'for', 'with', 'in', 'of', 'on', 'to', 'a', 'an', 'by', 'is', 'at']);

const SYNONYM_GROUPS: string[][] = [
  ['py', 'python', 'python3'],
  ['js', 'javascript', 'ecmascript'],
  ['ts', 'typescript'],
  ['react', 'reactjs', 'frontend', 'web', 'ui'],
  ['node', 'nodejs', 'express', 'backend', 'api'],
  ['ai', 'ml', 'aiml', 'genai', 'machine learning', 'artificial intelligence', 'data science', 'ds'],
  ['aws', 'cloud', 'devops', 'docker', 'kubernetes', 'k8s'],
  ['sql', 'postgres', 'postgresql', 'database', 'db', 'mysql'],
  ['dsa', 'algorithms', 'data structures', 'coding'],
  ['java', 'core java', 'spring', 'springboot'],
  ['fullstack', 'full stack', 'mern', 'mean', 'web development'],
  ['trainer', 'faculty', 'instructor', 'mentor', 'teacher'],
  ['student', 'learner', 'trainee', 'candidate'],
  ['employee', 'staff', 'team'],
  ['admin', 'administrator'],
  ['live', 'scheduled', 'class', 'session', 'lecture'],
  ['holiday', 'cancelled', 'off', 'break', 'leave'],
  ['exam', 'test', 'assessment', 'quiz', 'evaluation'],
  ['notes', 'material', 'pdf', 'slides', 'resource', 'document'],
  ['notice', 'announcement', 'update', 'alert', 'urgent', 'pinned'],
  ['batch', 'cohort', 'group'],
];

const SYNONYM_MAP = new Map<string, string[]>();
for (const group of SYNONYM_GROUPS) {
  const lowerGroup = group.map((g) => g.toLowerCase());
  for (const term of lowerGroup) {
    const existing = SYNONYM_MAP.get(term) ?? [];
    for (const peer of lowerGroup) {
      if (peer !== term && !existing.includes(peer)) {
        existing.push(peer);
      }
    }
    SYNONYM_MAP.set(term, existing);
  }
}

export interface ParsedSearchQuery {
  raw: string;
  normalized: string;
  tokens: string[];
  phrases: string[];
  hasQuery: boolean;
}

export interface SearchField {
  value?: string | null;
  weight?: number;
}

export interface ScoredSearchResult<T> {
  item: T;
  score: number;
  matchedTerms: string[];
}

/**
 * Normalizes user input cleanly: collapses extra whitespace and lowercases.
 */
export function normalizeSearchQuery(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * Parses a raw query string into deduplicated normalized tokens and optional quoted phrases.
 */
export function parseSearchQuery(raw: string): ParsedSearchQuery {
  const normalized = normalizeSearchQuery(raw);
  if (!normalized) {
    return { raw, normalized: '', tokens: [], phrases: [], hasQuery: false };
  }

  const phrases: string[] = [];
  const phraseRegex = /"([^"]+)"/g;
  let match: RegExpExecArray | null;
  while ((match = phraseRegex.exec(normalized)) !== null) {
    const p = normalizeSearchQuery(match[1]);
    if (p) phrases.push(p);
  }

  const withoutQuotes = normalized.replace(/"/g, ' ');
  const rawTokens = withoutQuotes
    .split(/[\s,;]+/)
    .map((t) => t.trim())
    .filter(Boolean);

  const nonStopTokens = rawTokens.filter((t) => !STOP_WORDS.has(t));
  const selected = nonStopTokens.length > 0 ? nonStopTokens : rawTokens;
  const tokens = Array.from(new Set(selected)).slice(0, 8);

  return {
    raw,
    normalized: withoutQuotes.replace(/\s+/g, ' ').trim(),
    tokens,
    phrases,
    hasQuery: tokens.length > 0,
  };
}

/**
 * Generates synonym expansions for a search token.
 */
export function getTokenSynonyms(token: string): string[] {
  const lower = token.toLowerCase();
  const direct = SYNONYM_MAP.get(lower) ?? [];
  const prefixMatches: string[] = [];
  if (lower.length >= 3) {
    for (const [key, peers] of SYNONYM_MAP.entries()) {
      if (key.startsWith(lower) && key !== lower) {
        prefixMatches.push(key, ...peers.slice(0, 2));
      }
    }
  }
  return Array.from(new Set([...direct, ...prefixMatches])).slice(0, 8);
}

export function buildStrictTokenTerms(token: string): string[] {
  const lower = token.toLowerCase();
  const terms = new Set<string>([lower]);
  for (const syn of getTokenSynonyms(lower).slice(0, 4)) {
    terms.add(syn);
  }
  return Array.from(terms);
}

/**
 * Generates compact SQL-safe candidate substrings so 1-2 character typos
 * (insertions, deletions, substitutions, transpositions) still retrieve bounded rows from PostgreSQL.
 */
export function buildSqlCandidateTerms(token: string): string[] {
  const lower = token.toLowerCase();
  const terms = new Set<string>([lower]);

  for (const syn of getTokenSynonyms(lower).slice(0, 3)) {
    terms.add(syn);
  }

  if (lower.length >= 4) {
    terms.add(lower.slice(0, 3));
    terms.add(lower.slice(-3));
    if (lower.length >= 5 && lower.length <= 8) {
      // Middle adjacent swap handles transpositions like "pyhton" -> "python"
      const mid = Math.floor(lower.length / 2) - 1;
      if (lower[mid] !== lower[mid + 1]) {
        terms.add(lower.slice(0, mid) + lower[mid + 1] + lower[mid] + lower.slice(mid + 2));
      }
    }
  }

  return Array.from(terms).slice(0, 6);
}

/**
 * Builds an all-terms SQL candidate OR list across multiple tokens for Prisma `contains` queries.
 */
export function buildAllCandidateTerms(parsed: ParsedSearchQuery): string[] {
  if (!parsed.hasQuery) return [];
  const all = new Set<string>();
  for (const token of parsed.tokens) {
    for (const candidate of buildSqlCandidateTerms(token)) {
      all.add(candidate);
    }
  }
  return Array.from(all).slice(0, 14);
}

/**
 * Builds a compact Prisma `OR` clause matching any candidate term against a single field builder.
 */
export function buildPrismaFieldSearchOr<TWhere>(
  parsed: ParsedSearchQuery,
  makeClauses: (term: string) => TWhere[],
): TWhere[] {
  const terms = buildAllCandidateTerms(parsed);
  const out: TWhere[] = [];
  for (const term of terms) {
    out.push(...makeClauses(term));
  }
  return out;
}

/**
 * Builds a fast PostgreSQL AND-of-ORs filter across semantic token terms in a multi-word query.
 */
export function buildPrismaTokenIntersectionAnd<TWhere>(
  parsed: ParsedSearchQuery,
  makeClauses: (term: string) => TWhere[],
): Array<{ OR: TWhere[] }> {
  if (!parsed.hasQuery) return [];
  return parsed.tokens.map((token) => {
    const terms = buildStrictTokenTerms(token);
    const orClauses: TWhere[] = [];
    for (const term of terms) {
      orClauses.push(...makeClauses(term));
    }
    return { OR: orClauses };
  });
}

/**
 * Bounded Damerau-Levenshtein distance with early exit once > maxDist.
 */
export function boundedLevenshtein(a: string, b: string, maxDist = 2): number {
  const lenA = a.length;
  const lenB = b.length;
  if (Math.abs(lenA - lenB) > maxDist) return maxDist + 1;
  if (a === b) return 0;

  const dp: number[][] = Array.from({ length: lenA + 1 }, () =>
    new Array<number>(lenB + 1).fill(0),
  );
  for (let i = 0; i <= lenA; i++) dp[i][0] = i;
  for (let j = 0; j <= lenB; j++) dp[0][j] = j;

  for (let i = 1; i <= lenA; i++) {
    let rowMin = maxDist + 1;
    for (let j = 1; j <= lenB; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let val = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        val = Math.min(val, dp[i - 2][j - 2] + 1);
      }
      dp[i][j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
  }

  return dp[lenA][lenB];
}

function splitWords(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9+@._-]+/)
    .filter(Boolean);
}

/**
 * Scores a single record against a parsed search query.
 * Higher score = more relevant. Score <= 0 means the candidate does not genuinely match.
 */
export function scoreSearchRecord(
  parsed: ParsedSearchQuery,
  fields: SearchField[],
): { score: number; matchedTerms: string[] } {
  if (!parsed.hasQuery) {
    return { score: 1, matchedTerms: [] };
  }

  const normalizedFields = fields
    .map((f) => ({
      text: (f.value ?? '').trim().toLowerCase(),
      weight: f.weight ?? 1,
    }))
    .filter((f) => f.text.length > 0);

  if (normalizedFields.length === 0) {
    return { score: 0, matchedTerms: [] };
  }

  let totalScore = 0;
  const matchedQueryTokens = new Set<string>();
  const matchedDisplayTerms = new Set<string>();

  // 1. Full query & phrase match boosts
  for (const field of normalizedFields) {
    if (field.text === parsed.normalized) {
      totalScore += 220 * field.weight;
      parsed.tokens.forEach((t) => {
        matchedQueryTokens.add(t);
        matchedDisplayTerms.add(t);
      });
    } else if (field.text.startsWith(parsed.normalized)) {
      totalScore += 130 * field.weight;
      parsed.tokens.forEach((t) => {
        matchedQueryTokens.add(t);
        matchedDisplayTerms.add(t);
      });
    } else if (parsed.tokens.length > 1 && field.text.includes(parsed.normalized)) {
      totalScore += 95 * field.weight;
      parsed.tokens.forEach((t) => {
        matchedQueryTokens.add(t);
        matchedDisplayTerms.add(t);
      });
    }

    for (const phrase of parsed.phrases) {
      if (field.text.includes(phrase)) {
        totalScore += 110 * field.weight;
        matchedDisplayTerms.add(phrase);
      }
    }
  }

  // 2. Per-token exact / prefix / substring / synonym / fuzzy typo scoring
  const fieldWordsCache = normalizedFields.map((f) => splitWords(f.text));

  for (const token of parsed.tokens) {
    let bestTokenScore = 0;
    const synonyms = getTokenSynonyms(token);

    for (let idx = 0; idx < normalizedFields.length; idx++) {
      const field = normalizedFields[idx];
      const words = fieldWordsCache[idx];
      let fieldTokenScore = 0;

      if (words.includes(token)) {
        fieldTokenScore = 65 * field.weight;
      } else if (words.some((w) => w.startsWith(token))) {
        fieldTokenScore = 48 * field.weight;
      } else if (field.text.includes(token)) {
        fieldTokenScore = 34 * field.weight;
      }

      if (fieldTokenScore === 0 && synonyms.length > 0) {
        for (const syn of synonyms) {
          if (words.includes(syn) || (syn.includes(' ') && field.text.includes(syn))) {
            fieldTokenScore = 24 * field.weight;
            matchedDisplayTerms.add(syn);
            break;
          }
          if (words.some((w) => w.startsWith(syn)) || field.text.includes(syn)) {
            fieldTokenScore = 18 * field.weight;
            matchedDisplayTerms.add(syn);
            break;
          }
        }
      }

      // Typo tolerance on tokens >= 4 chars
      if (fieldTokenScore === 0 && token.length >= 4) {
        const maxDist = token.length >= 7 ? 2 : 1;
        let bestDist = maxDist + 1;
        let matchedWord = '';
        for (const w of words) {
          if (w.length < 3) continue;
          const dist = boundedLevenshtein(token, w, maxDist);
          if (dist < bestDist) {
            bestDist = dist;
            matchedWord = w;
          }
          // Also check prefix typo against long compound words/emails
          if (bestDist > 1 && w.length > token.length + 2) {
            const prefixSlice = w.slice(0, token.length);
            const prefixDist = boundedLevenshtein(token, prefixSlice, 1);
            if (prefixDist <= 1 && prefixDist < bestDist) {
              bestDist = prefixDist;
              matchedWord = prefixSlice;
            }
          }
        }
        if (bestDist <= maxDist) {
          fieldTokenScore = (bestDist === 1 ? 16 : 10) * field.weight;
          if (matchedWord) matchedDisplayTerms.add(matchedWord);
        }
      }

      if (fieldTokenScore > bestTokenScore) {
        bestTokenScore = fieldTokenScore;
      }
    }

    if (bestTokenScore > 0) {
      totalScore += bestTokenScore;
      matchedQueryTokens.add(token);
      matchedDisplayTerms.add(token);
    }
  }

  // Enforce meaningful match: reject incidental SQL pre-filter hits
  const tokenCount = parsed.tokens.length;
  const matchedCount = matchedQueryTokens.size;
  if (matchedCount === 0) {
    return { score: 0, matchedTerms: [] };
  }
  if (tokenCount >= 2 && matchedCount === tokenCount) {
    totalScore += 150;
  } else if (tokenCount >= 2) {
    // Allow partial multi-keyword match while heavily prioritizing full-combination matches
    totalScore += Math.round((matchedCount / tokenCount) * 40);
  }

  return {
    score: Math.round(totalScore),
    matchedTerms: Array.from(matchedDisplayTerms),
  };
}

/**
 * Filters and ranks an array of items by search relevance, preserving optional secondary sort on ties.
 */
export function rankSearchResults<T>(
  items: T[],
  parsed: ParsedSearchQuery,
  getFields: (item: T) => SearchField[],
): ScoredSearchResult<T>[] {
  if (!parsed.hasQuery) {
    return items.map((item) => ({ item, score: 1, matchedTerms: [] }));
  }

  const scored: ScoredSearchResult<T>[] = [];
  for (const item of items) {
    const { score, matchedTerms } = scoreSearchRecord(parsed, getFields(item));
    if (score > 0) {
      scored.push({ item, score, matchedTerms });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored;
}
