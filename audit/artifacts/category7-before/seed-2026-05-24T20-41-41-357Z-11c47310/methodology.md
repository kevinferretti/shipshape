# Audit Seed Methodology

Command: `pnpm audit:seed`

The script connects to PostgreSQL using `DATABASE_URL` or the local Docker default, then extends the existing development seed data to the audit minimums:

- 500 documents
- 100 issues
- 20 users
- 10 sprints

Rows are tagged with `properties.audit_seed = true` so they can be distinguished from normal seed content. The script does not bypass routes during benchmarks; it only ensures the database volume exists before route-level measurements.
