# Roadmap — Import schdata archive modules

- [x] Inspect archive modules for compliance with project rules (currency, CSV, print, config domains, branding, RLS/grants)
- [x] Copy missing lib/component/test files for the 12 new modules
- [x] Register new modules in the portal module registry
- [x] Build database: apply new tables via Lovable migration tool (GRANTs + RLS, no seed-on-load)
- [x] Run tests + typecheck, fix errors in parallel (198/198 tests, 0 type errors)
- [x] Verify build OK and portal renders new modules (landing page verified in browser)

# Roadmap — Unified school governance

- [x] Audit module dependencies, central settings, authorization and live database policies; record baseline.
- [x] Foundation: school memberships, school-scoped roles, restrictive tenant boundaries, same-school link checks, atomic config saves, membership-based school resolver, profile-role fallback removed.
- [x] Module integration: canonical student/guardian links in assignments, exams, lessons and regrades (replace name/phone/email matching); exam answer/attempt ownership; timetable period bypass.
- [ ] Module integration: library server-side loan/renewal policy, messaging channel/audience checks, publicity retention/banner limits, finance save/activation atomicity and billing idempotency.
- [ ] Signed-in workflow verification (not available: external database blocks preview sign-in).
