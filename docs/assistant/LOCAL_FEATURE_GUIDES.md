# Local knowledge update — getting started and feature walkthroughs

Published locally on **5 November 2026** at the user's request. Production has
not been updated.

## Questions covered

| Ask | Answer behavior |
| --- | --- |
| How can I use this website? | A numbered first-link workflow, where to go next, and relevant limitations. |
| What features are available? | A plain-language feature catalogue, with plan/configuration caveats. |
| How can I use a particular feature? | Ask which feature if unnamed; retrieve its numbered walkthrough when named. |
| Steps to use each feature of this website | A concise checklist covering 15 groups of website features. |

The approved public corpus now contains **27 articles and 101 sections**.
Three new articles cover getting started, the feature catalogue and an overall
walkthrough. Existing articles gained **23 feature-specific numbered guides**.
Guides retain current permission/plan requirements, privacy boundaries, DNS/HTTPS
readiness, payment verification, and the limits of IP/visitor/QR measurement.
They do not embed current prices, remaining quotas, credentials or account data.

## Embedding and publication

The existing Gemini embedding profile is unchanged: `gemini-embedding-001`,
768 dimensions, revision 1. **31 new section embeddings** were generated;
unchanged section embeddings were reused. These explicit operator ingestion and
evaluation calls are separate from the website's runtime daily accounting.

New active local release:
`ce6856cbd078c2600b33222fac6100190091fd8b1745e605a7847f3ca7faa3cf`

Corpus SHA-256:
`9b673298a1aa514398bdfa15f8152cb2dc3bf3b8cbe25b56fb967cb5047cd2a9`

The previous release remains stored:
`9752f016ba145f92ef9d223a74c3bfa9527496bc457554c795171a89229bc30e`.
Rollback requires the matching application corpus as well as the active pointer;
the runtime intentionally rejects a corpus/release mismatch.

All 101 stored sections were checked against their approved text, content hashes
and vector dimensions before activation. Retrieval evaluation covered **54
questions**: expected-article Recall@5 **1.0**, mean reciprocal rank **0.9722**.
These are fixture retrieval measurements, not overall chatbot accuracy or a
production latency/capacity claim. One earlier evaluation attempt stopped on a
provider failure; no incomplete evaluation was used to activate the release.

## Answer quality and checks

The four user question types were exercised through the actual local API.
Getting-started, catalogue and whole-site steps returned grounded cited answers;
the unnamed-feature question asked for clarification. A named QR question was
also verified to return its specific five-step walkthrough and QR limitations.

Named how-to requests now prefer the matching approved walkthrough after that
article is retrieved. This keeps an unrelated general onboarding passage out of
a specific feature answer. If the requested article is not retrieved, the answer
abstains; there is no unchecked fallback or executable user-supplied tool name.

Validation: 45 targeted corpus, retrieval, routing and generation tests pass.
The six new retrieval fixtures are in
`backend/src/assistant/knowledge/evaluation.json`.
Local reports are gitignored under `.artifacts/knowledge-updates/`.

Refresh the local page, start a new conversation, and try:

```text
How can I use this website?
What features are available?
Steps to use each feature of this website
How can I use QR codes?
Steps to use API keys
```

Updating production later requires the reviewed application/content release and
the normal staged embedding, evaluation and activation process against its own
database. The local publication does not deploy automatically.
