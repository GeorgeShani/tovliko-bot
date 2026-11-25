# AGENTS.md

Read [PLAN.md](PLAN.md) before making architectural decisions. Section 55 lists the
development rules; the essentials:

- Implement one milestone at a time; keep business logic independent of Telegram and AI.
- Strict TypeScript, ESM (NodeNext). Import internal code via the `@/` alias (= `src/`) with a `.js` suffix, e.g. `@/shared/errors.js`; never use relative `../` paths. Validate all external input with Zod.
- Authorization lives in application services, never in prompts or AI tool availability.
- Never log or expose assignments, anonymous message content, tokens or API keys.
- Use pnpm. Before finishing work run: `pnpm lint`, `pnpm format:check`, `pnpm typecheck`, `pnpm test`.
- TypeScript is pinned to 6.x because typescript-eslint does not yet support TS 7.
- Do not deploy infrastructure or add paid services without explicit approval.
