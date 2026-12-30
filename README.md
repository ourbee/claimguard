# ClaimGuard

A public tool for Indian health-insurance policyholders: upload your policy wording,
hospital bill, and insurer's letter — ClaimGuard audits every deduction against your
actual policy terms, computes the total that has no policy basis (in real arithmetic,
not AI guesswork), and drafts the escalation email. No accounts, and the app
stores no documents. It does send them to Google Gemini or Groq for analysis; on Gemini's
free plan Google may use them to improve its products and human reviewers may read them
(https://ai.google.dev/gemini-api/terms). A paid Gemini key avoids that use.

- **DEPLOY.md** — put it live for free (GitHub + Vercel + free Gemini and Groq keys).
- **MAINTENANCE.md** — the only upkeep it ever needs (two minutes, no code).

Created by Ritwik Balo.
