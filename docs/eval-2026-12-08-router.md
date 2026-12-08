# Eval — model router (Dec 8 2026)

Setup: production (Vercel) bot `/hashvapah`, knowledge base in Supabase, 32 questions from `data/eval.csv`,
sent through `/api/chat` from a browser. Fast model `gemini-3.5-flash-lite` (reasoning_effort low),
main model `gemma-4-31b-it` as fallback, embeddings `gemini-embedding-001` (768).

| Group | Result | Time |
|---|---|---|
| Answerable questions (facts, prices; hy / hy-latn / ru) | **20/20 correct**, 0 wrong | 1.6–6 s (19 by Flash-Lite, 1 escalated to Gemma ~18 s) |
| Must hand off (7) | **7/7 handed off**, 0 answered by mistake | ~2 s; one question with a strong-looking match waits for Gemma, capped at ~27 s |
| Bot-only (greetings, "who are you", vague "how much?") | **5/5** (4 small talk, 1 clarifying question) | instant – 3 s |

Before (Gemma 4 31B only, Dec 8 morning): 25/25 + 7/7, ~16 s per answer.

Notes
- Flash-Lite sometimes writes ":" instead of the Armenian full stop "։" — cosmetic.
- An English question is answered in Armenian (English is detected as Latin-script Armenian) — existing behaviour.
- Instant paths: small talk, "talk to a person" (instant hand-off), clear KB match (cosine ≥ 0.9), cache.
