# Local knowledge release — validated and activated

Completed on **5 November 2026**, against the actual local PostgreSQL/pgvector
database on port 5435. Production and assistant rollout switches were not changed.

## Result

- Approved corpus: **24 articles / 70 sections**.
- Model/profile: **Gemini `gemini-embedding-001`, 768 dimensions, revision 1**.
- Active release:
  `9752f016ba145f92ef9d223a74c3bfa9527496bc457554c795171a89229bc30e`.
- Previously active release: none.
- All 70 stored section bodies, titles, headings, content hashes and public-audience
  labels were checked against the approved packaged corpus.
- All vectors have 768 dimensions and approximately unit norm.

At the beginning of this run, the matching 70-section release was already staged
in the local database. The idempotent ingestion command reused it and reported
`created: false`, `newEmbeddings: 0`. This run did not claim to generate those
document embeddings again. It validated the supplied key against Google and made
real query-embedding calls for retrieval evaluation and evidence/smoke checks.

## Retrieval measurements

| Measurement | Observed result |
| --- | --- |
| Fixed evaluation questions | 48 |
| Mean Recall@5 for expected articles | 1.000 |
| Mean reciprocal rank | 0.9792 |
| Retrieval p50 | 604.65 ms |
| Retrieval p95 | 720.19 ms |
| Retrieval p99 | 819.09 ms |

All expected articles were found within the first five sections returned. Two
questions ranked the expected article second; their evidence was reviewed. The
other first-ranked articles were relevant related guidance, rather than a reason
to fabricate a better score or tune blindly against this fixture.

These are **one sequential run of 48 known positive examples**, including query
embedding network time and PostgreSQL retrieval. They are not answer-generation
latency, load capacity, held-out accuracy, no-answer performance or a production
SLA. The small p99 sample is particularly limited. No Gemini generation call or
end-to-end chatbot-answer quality benchmark was performed here.

Three evidence cases were reviewed: destination-website tracking limits, deletion
versus retained analytics, and asynchronous analytics delay. A final live query
against the active pointer returned QR-related evidence.

## Routing issue found and fixed

The fixture's “How many clicks does my link have today?” question initially fell
through to product knowledge. A narrow link-count rule now selects the authorized
analytics-tool path and clarifies the missing link and unsupported calendar-day
period. It does not invent an answer from documentation.

A regression test checks all four fixture live-data questions against their
expected tools, plus the click-count clarification and a documentation question.
All 14 routing test groups passed. The approved corpus/source check also passed.

## Evidence files

Local public-content evaluation artifacts are under:

```text
.artifacts/knowledge-evaluations/
  local-gemini-2026-11-05.json
  local-evidence-review-2026-11-05.json
  local-active-smoke-2026-11-05.json
```

The API key is stored only in the private, Git-ignored operator file
`.env.development`; it is not embedded in these reports, documentation,
images or source code. The operator file is not automatically loaded by the
backend/worker. No key value belongs in a frontend variable.

## What is still separate

**Later update:** [Local Stage 1 database readiness](LOCAL_STAGE_1_DATABASE.md)
completed the required assistant application migrations with a verified backup
and restore rehearsal. Runtime settings and switches remain unchanged.

Knowledge is now populated and active locally. To serve real v2 chat requests,
finish the Step 7 runtime key/rate/budget configuration and required application
migrations, then enable the appropriate switches in a controlled local test.
The legacy chat remains selected while v2 is disabled. Production database
migration, production knowledge ingestion/activation and assistant-specific
observability/quality/load work remain separate tasks.
