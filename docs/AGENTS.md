# Documentation agent instructions

## 1. Project overview

This React 19, TypeScript, and TanStack Start application uses Vite. `docs/` is its Mintlify site and documents the implemented application, architecture, features, workflows, and technical details.

| Path              | Responsibility                                                      |
| ----------------- | ------------------------------------------------------------------- |
| `src/routes/`     | Pages, layouts, and API routes                                      |
| `src/components/` | Reusable UI                                                         |
| `src/lib/`        | Shared utilities, business logic, and client functionality          |
| `src/server/`     | Server operations                                                   |
| `src/test/`       | Unit and integration tests                                          |
| `scripts/`        | Database utilities, attendance sync, and Google Apps Script tooling |
| `public/`         | Static assets                                                       |
| `docs/`           | Mintlify documentation                                              |

## 2. Documentation principles

- Document the current implementation, not assumptions or proposals. Never invent features, APIs, endpoints, tables, or behavior.
- Keep explanations accurate, concise, structured, and consistent in terminology. Prefer practical examples when useful; avoid repetition and generic descriptions.
- Check relevant source and tests before describing technical functionality.

## 3. Writing style

- Write for developers, system administrators, and authorized technical personnel in a professional, straightforward voice. Use active voice and second person where natural.
- Use descriptive, sentence-case headings, short paragraphs, and plain language. Use bullets for procedures and feature lists, numbered lists for ordered workflows, and tables for comparisons or field descriptions.
- Use fenced code blocks for commands, configuration, and examples. Bold UI labels (for example, **Settings**); format paths, filenames, commands, and symbols as code.
- Avoid marketing language, exaggerated claims, generic introductions, and repetitive conclusions.

## 4. Technical accuracy

1. Locate and inspect relevant source files; verify names, routes, types, dependencies, and behavior. Check tests when they clarify expected behavior.
2. For APIs, verify HTTP method, endpoint, parameters, body, authentication, response, and errors against the implementation.
3. Document only supported facts; identify any detail you cannot verify rather than guessing.

## 5. Mintlify documentation standards

- Follow existing `docs/` structure, YAML frontmatter, valid MDX, supported components, and `docs.json` navigation. Keep titles, filenames, internal links, and subject grouping consistent; avoid duplicate pages and other documentation frameworks.
- Preserve `docs.json` unless a configuration change is explicitly requested.
- Before Mintlify work, run `mint instructions` and the relevant topic. If `mint` is unavailable, use `npx mint@latest instructions` (and its relevant topic). In particular, check current guidance before automations, CI, access, publishing, domains, or AI/agent features.
- From `docs/`, use `mint dev` to preview, `mint validate` to check MDX, and `mint broken-links` to check links when applicable.

## 6. Content boundaries

- Clearly distinguish implemented, partial, planned, and deprecated functionality; never present a plan as operational.
- Do not disclose passwords, secrets, API keys, tokens, database credentials, private employee information, sensitive production configuration, or personal information from actual records. Use sanitized examples and placeholders.

## 7. Change management

- Read each page before editing; preserve useful content, update related pages only when necessary, and avoid unrelated rewrites or deletions without authorization.
- Do not change application code, database structures, or production configuration for documentation tasks unless explicitly requested.
- For code changes, describe the final implementation, not the original proposal.

## 8. Token and context efficiency

- Search for relevant files first; avoid whole-repository scans for isolated tasks and repeated reads of unchanged files.
- Reuse verified documentation, keep tool output focused, and summarize findings rather than pasting large source files.
- Never sacrifice accuracy or important details solely to save tokens.

## 9. Expected output

1. Identify affected documentation pages and make only necessary changes.
2. Verify MDX formatting and internal links where possible.
3. Report files created or modified and any implementation details that could not be verified.
