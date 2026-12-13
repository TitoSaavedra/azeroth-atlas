# Issue Specification Format & Guidelines

Canonical structure, separation of concerns, and worked reference for feature issues, based on the Universidad Católica story model.

---

## 1. Core Principle: Functional vs. Technical Separation

An issue serves both product/QA stakeholders and implementers. To maintain clarity:
- **Functional content** (`Goal`, `Acceptance criteria`, and `Examples`) describes strictly what the user/operator experiences and observes. It contains **no code package names, no DB table/migration names, no internal struct/symbol references**.
- **Technical detail** (`Technical Implementation Notes`) is placed inside an expandable `<details>` section at the bottom, defining architecture, packages, database schemas, gateway plumbing, and verification strategy.

---

## 2. Standard Issue Structure

```markdown
### Goal

<Concise, 1-3 sentence summary of the feature, user capability, or business value.>

### Acceptance criteria

- [ ] **<Criterion 1 Title>:** <Observable behavioral condition. Inputs, triggers, outputs, or error states visible to users or operators.>
- [ ] **<Criterion 2 Title>:** <Rules, calculations, constraints, or SLA requirements without citing internal code symbols.>
- [ ] **<Criterion 3 Title>:** <Command interactions, parameters, permissions, or notifications.>

### Notes

- Operational parameter names registered in settings or guild/tenant configuration.
- External dependencies or portal permissions (e.g. Gateway intents, cloud IAM).
- Test constraints: hermetic fakes, zero live external API calls, native fuzzing, synthetic test data only.

<details>
<summary><b>📋 Examples per Acceptance Criterion (Click to expand)</b></summary>

**AC 1: <Scenario Title>**
- <Input / Trigger>: `<command or message>`
- <Bot Response / Visual Output>:
  > <Quoted markdown mockup of actual UI, Discord reply, embed, or alert>

**AC 2: <Scenario Title>**
...

</details>

<details>
<summary><b>⚙️ Technical Implementation Notes (Click to expand)</b></summary>

- **Zero-New-Dependency Stack:** Packages used from stdlib and existing dependencies.
- **Module & Schema Isolation (`internal/<name>/`):**
  - Public API in `internal/<name>/` (`Service`, domain types, errors).
  - Internal storage under `internal/<name>/internal/store/` with migrations and queries in dedicated schema `<name>`.
- **Client / Gateway Adapters:**
  - Permissions, event listeners, CLI/slash command trees.
- **Algorithms, State & Caching:**
  - In-memory TTL caches, background routines, debounce/mutex locks, or heuristics.
- **LLM Client Integration (when applicable):**
  - Prompt configuration in database settings, output bounds, and deterministic local template fallbacks.
- **Verification & Test Strategy:**
  - Fuzz tests, fake Gateway/HTTP event mocks, and hermetic E2E tests.

</details>
```

---

## 3. Checklist for Issue Authors

1. **Acceptance criteria test**: could a non-engineer verify every bullet point in `Acceptance criteria` using only the client/UI without reading source code or inspecting database tables? If a bullet requires reading internal code or inspecting SQL schemas, move that detail to `Technical Implementation Notes`.
2. **Visual mockups**: provide concrete UI/chat mockups in `Examples per Acceptance Criterion` to lock down formatting, layout, and timestamps.
3. **Synthetic data only**: use invented IDs and names; never paste real user IDs, email addresses, or credentials.
