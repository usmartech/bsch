import { num, type AcademicRules } from "./academic-rules";
import type { PerformanceRiskRules } from "./performance-tracker.schemas";

/** Deleted thresholds disable that detector; defaults live in Academic Configuration. */
export function getPerformancePolicies(rules: AcademicRules): PerformanceRiskRules {
  return {
    academicMinScore: num(rules, "performance", "academic-min-score") ?? 0,
    attendanceMinPercent: num(rules, "performance", "attendance-min-percent") ?? 0,
    engagementMaxMissing: num(rules, "performance", "engagement-max-missing") ?? 100,
    progressMaxDecline: num(rules, "performance", "progress-max-decline") ?? 100,
    smallGroupDisclosureLimit: num(rules, "performance", "small-group-disclosure-limit") ?? 1,
    version: rules.version,
  };
}