# Safari Translator

A lightweight, self-use Safari web extension that translates full web pages in place with minimal DOM disruption and zero commercial bloat.

## Language

### Page Lifecycle & Scope

**Page Session**:
A single active translation lifecycle attached to one document frame, holding its current Display Mode, Engine selection, and revert state.
_Avoid_: Task, job, run, instance

**Display Mode**:
The presentation style applied to a Page Session: either `Bilingual` (source and translation shown together) or `TranslationOnly` (source text replaced in place).
_Avoid_: View mode, theme, layout mode

**Skip Gate**:
The combined set of URL blocklists, login/challenge guards, noise regexes, and structural repetition rules that decide before Engine calls whether a page or element must remain untouched.
_Avoid_: Blacklist, ignore list, filter rules

### Extraction & Rendering

**Translation Unit**:
The smallest contiguous inline text run or semantic paragraph extracted from live DOM nodes and sent as one request item.
_Avoid_: Chunk, segment, item, block

**Inline Atom**:
A non-translatable inline element (such as `code`, `kbd`, math formulas, or `@handle` tokens) swapped for an out-of-band token during Engine calls and restored verbatim afterward.
_Avoid_: Variable, placeholder, mask, entity

**Stable Window**:
The quiet interval that rapidly growing or streaming text in a container must pass before becoming eligible for translation, preventing repeated partial translations.
_Avoid_: Debounce, cooldown, throttle

**Clamp Snapshot**:
The recorded pre-translation overflow and line-clamping styles of ancestor elements relaxed to reveal bilingual output and restored verbatim when translation turns off.
_Avoid_: Style backup, layout cache

**Swap Plan**:
A verified positional mapping between original leaf text nodes and translated text segments that rejects mismatched or reordered outputs before mutating the DOM.
_Avoid_: Diff, text map, patch

### Execution & Engines

**Engine**:
A translation provider adapter invoked exclusively by the extension background context to translate structured payloads (`GoogleFree` or `OpenAICompatible`).
_Avoid_: Service, driver, model, channel

**Translation Cache**:
The host-scoped persistent store keying completed translations by source hash, Engine identifier, target language, and Display Mode.
_Avoid_: Storage, history, database
