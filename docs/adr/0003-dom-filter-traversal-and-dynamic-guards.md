# ADR-0003: Single-Style Traversal Filter & Selective Dynamic Guards Without Whole-Page Cloning

Status: accepted

## Context
Immersive Translate clones the entire `document` for Readability and calls `getBoundingClientRect()` per element during DOM traversal, causing high memory spikes and layout thrashing on large pages. Conversely, naive open-source walkers omit line-clamp unlocking, streaming mutation stabilization, hidden-tab reactivation, and positional swap verification, causing visual clipping or repeated API calls on modern SPAs.

## Decision
Adopt ReadFrog's traversal discipline (cheap syntactic/attribute checks first, at most **one `getComputedStyle` call per element** cached in a `WeakMap`, `\uFFFC` out-of-band `InlineAtom` extraction, `documentElement` exclusion) and port only IMT's high-leverage runtime safeguards (`StableWindow` length-delta guard, ancestor `ClampSnapshot` relaxation, hidden container `ResizeObserver` reactivation, and `SwapPlan` positional inversion rejection) without `document.cloneNode(true)` or per-node layout reads during tree walks.

## Consequences
- Preserves fast first-pass page scanning on large Safari tabs while keeping compatibility with truncated cards, AI chat streams, and accordion tabs.
- Requires keeping DOM writes deferred via `requestAnimationFrame` (`DOMBatcher`) and offscreen `IntersectionObserver` reveal so read and write phases never interleave.
