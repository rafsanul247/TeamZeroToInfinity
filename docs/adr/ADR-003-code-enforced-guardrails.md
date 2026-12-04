# ADR-003: Code-Enforced Guardrails Outside the Model

- **Status**: Accepted
- **Decision**: Prompts are never treated as security or policy boundaries. Untrusted log and commit text passes `detectPromptInjection` (`input` layer). Model output from `LlmReasoningAdapter` (`gemini-3.8-flash` via `@google/genai`) is parsed against `ModelReasoningJsonSchema` and verified by `validateModelOutput` (`tool` allowlist, `output` JSON schema + DB evidence ID existence + no invented probability claims, `policy` no autonomy escalation, `budget` step and loop limits). Verified deterministic attribution facts (`objectKind`, `objectName`, `fieldPath`, `commitSha`, `evidenceLinks`) can never be overwritten by the model.
- **Consequences**: Prompt injections (Scenario Q) and faulty/hallucinated LLM outputs (Scenario R) are deterministically flagged or rejected in code and logged in `agent_trajectories`.
