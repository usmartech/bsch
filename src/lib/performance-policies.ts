import { num, type AcademicRules } from "./academic-rules";
export interface PerformancePolicies {
  academicMinScore: number;
  attendanceMinPercent: number;
  engagementMaxMissing: number;
  progressMaxDecline: number;
  smallGroupDisclosureLimit: number;
  version: number;
}

/** Deleted thresholds disable that detector; defaults live in Academic Configuration. */
export function getPerformancePolicies(rules: AcademicRules): PerformancePolicies {
  return {
    academicMinScore: num(rules, "performance", "academic-min-score") ?? 0,
    attendanceMinPercent: num(rules, "performance", "attendance-min-percent") ?? 0,
    engagementMaxMissing: num(rules, "performance", "engagement-max-missing") ?? 100,
    progressMaxDecline: num(rules, "performance", "progress-max-decline") ?? 100,
    smallGroupDisclosureLimit: num(rules, "performance", "small-group-disclosure-limit") ?? 1,
    version: rules.version,
  };
}