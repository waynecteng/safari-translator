# ADR-0002: Background Proxy-Fetch & Dropping the Microsoft Edge Free Channel

Status: accepted

## Context
Content-script `fetch()` calls inherit page CSP and CORS rules, while Safari lacks full Chrome `declarativeNetRequest` header modification parity. Meanwhile, direct benchmarking (`bench_results.json`) showed Microsoft's free `edge` channel corrupts HTML attributes into full-width Chinese quotes (`<code id=“0”>`), whereas Google's `translate-pa` (`wt_lib`) endpoint (~1.4s) and non-thinking `qwen3.5:9b` (1.0–2.7s) preserve inline tags intact (`think` mode timed out at 120.02s).

## Decision
Route all translation HTTP requests through a single Background `proxy-fetch` module backed by explicit `AbortController` timeouts, drop the Microsoft free channel entirely, and ship only **GoogleFree** (`translate-pa`) and **OpenAICompatible** (with explicit thinking-suppression payload fields) behind unified queuing and IndexedDB caching.

## Consequences
- Eliminates DNR rule maintenance and CSP/CORS failures inside content scripts.
- Guarantees local/cloud reasoning LLMs used for translation never stall for minutes emitting hidden reasoning tokens.
