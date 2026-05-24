# Static Audit Methodology

Command: `node audit/scripts/run-static-audit.mjs --phase type-safety-auth-context`

Scope:

- Runtime source: `web/src`, `api/src`, and `shared/src`, excluding tests and test helpers.
- Test source: `*.test.ts(x)`, `*.spec.ts(x)`, and `__tests__` folders.
- Test support source: `api/src/test`, `web/src/test`, and `shared/src/test`.

Generated files, build output, coverage output, dependencies, and prior audit artifacts are excluded.

The type-safety suite loads each TypeScript project with the compiler API so inherited `tsconfig` settings and compiler defaults are resolved the same way `tsc` resolves them. It walks TypeScript AST nodes for explicit `any`, type assertions, non-null assertions, TypeScript suppression comments, and untyped parameters; collects compiler diagnostics with `noImplicitAny` enabled for implicit `any` findings; and asks the TypeScript checker for source-origin resolved `any` values from omitted generic defaults, external library APIs, and unannotated declarations. It reports aggregate totals plus runtime, test, and test-support subtotals so production risk can be separated from test debt.

Route, runtime, accessibility, security, and test evidence are owned by their dedicated audit suites.
