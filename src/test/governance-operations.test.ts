import { describe, expect, it } from "vitest";
import { defaultOpsRules } from "@/lib/operations-rules";
import { defaultRules, parseRules } from "@/lib/academic-rules";
import { getLibraryPolicies, checkBorrowerEligibility, checkRenewalEligibility, resolveLoanDueDate } from "@/lib/library";
import { assertAnnouncementPolicy, extractMessagingPolicies } from "@/lib/messaging";
import { assertBannerPolicy, isNoticeWithinRetention } from "@/lib/publicity";
import { getPerformancePolicies } from "@/lib/performance-policies";
import { saveSectionSchema, sectionStatusSchema } from "@/lib/finance-config.schemas";
import { assertBillingCalendar } from "@/lib/billing-contract";
import { defaultCalendar } from "@/lib/academic-calendar";

describe("centrally governed operations", () => {
  it("enforces a configured zero-day loan period instead of treating it as deleted", () => {
    const rules = defaultOpsRules();
    rules.library = [{ key: "loan-days", label: "Period", value: 0 }];
    expect(() => resolveLoanDueDate("2026-12-01", "2026-12-02", getLibraryPolicies(rules))).toThrow("configured loan period");
    expect(resolveLoanDueDate("2026-12-01", "2026-12-01", getLibraryPolicies(rules))).toBe("2026-12-01");
  });
  it("applies a changed school loan limit instead of the old default", () => {
    const rules = defaultOpsRules();
    rules.library = [{ key: "max-loans", label: "Limit", value: 2 }];
    expect(checkBorrowerEligibility(2, getLibraryPolicies(rules).maxLoans).eligible).toBe(false);
    expect(checkBorrowerEligibility(1, getLibraryPolicies(rules).maxLoans).eligible).toBe(true);
  });
  it("does not reintroduce deleted loan or renewal restrictions", () => {
    const rules = defaultOpsRules();
    rules.library = [];
    const policy = getLibraryPolicies(rules);
    expect(checkBorrowerEligibility(4, policy.maxLoans).eligible).toBe(true);
    expect(checkRenewalEligibility(2, policy.renewals).eligible).toBe(true);
    expect(policy.finePerDay).toBe(0);
  });
  it("rejects a messaging channel removed from school configuration", () => {
    const rules = defaultOpsRules();
    rules.messagingChannels = ["In-app"];
    expect(() => assertAnnouncementPolicy({ channels: ["Email"], audience: "Everyone", content: "School notice" }, extractMessagingPolicies(rules))).toThrow("configured messaging channels");
  });
  it("rejects an audience removed from school configuration", () => {
    const rules = defaultOpsRules();
    rules.audiences = ["Staff"];
    expect(() => assertAnnouncementPolicy({ channels: ["In-app"], audience: "Students", content: "School notice" }, extractMessagingPolicies(rules))).toThrow("audience is not configured");
  });
  it("uses the configured announcement length including a zero limit", () => {
    const rules = defaultOpsRules();
    rules.messaging = [{ key: "max-length", label: "Length", value: 0 }];
    expect(() => assertAnnouncementPolicy({ channels: ["In-app"], audience: "Everyone", content: "Notice" }, extractMessagingPolicies(rules))).toThrow("maximum length of 0");
  });
  it("enforces changed banner slide limits", () => {
    const rules = defaultOpsRules();
    rules.publicity = [{ key: "max-banner-slides", label: "Limit", value: 2 }];
    expect(() => assertBannerPolicy([{}, {}, {}], rules)).toThrow("at most 2");
    expect(() => assertBannerPolicy([{}, {}], rules)).not.toThrow();
  });
  it("removes expired notices using school retention without deleting records", () => {
    const rules = defaultOpsRules();
    rules.publicity = [{ key: "notice-retention-days", label: "Retention", value: 2 }];
    const now = new Date("2026-12-03T00:00:00Z");
    expect(isNoticeWithinRetention("2026-12-01T00:00:00Z", rules, now)).toBe(false);
    rules.publicity = [];
    expect(isNoticeWithinRetention("2026-12-01T00:00:00Z", rules, now)).toBe(true);
  });
});

describe("central academic support and finance contracts", () => {
  it("rejects a billing run with an independently invented academic year", () => {
    const calendar = defaultCalendar();
    expect(() => assertBillingCalendar(calendar, { academicYear: "invented-year", period: calendar.periods[0]?.name ?? "Term 1" })).toThrow("configured for this school");
  });
  it("rejects a billing run for a period outside the school calendar", () => {
    const calendar = defaultCalendar();
    expect(() => assertBillingCalendar(calendar, { academicYear: calendar.academicYear, period: "invented-period" })).toThrow("configured for this school");
  });
  it("reads risk thresholds from Academic Configuration", () => {
    const rules = defaultRules();
    rules.performance = [{ key: "academic-min-score", label: "Minimum", value: 62 }];
    expect(getPerformancePolicies(rules).academicMinScore).toBe(62);
  });
  it("does not restore deleted risk detectors", () => {
    const rules = defaultRules();
    rules.performance = [];
    expect(getPerformancePolicies(rules).academicMinScore).toBe(0);
    expect(getPerformancePolicies(rules).attendanceMinPercent).toBe(0);
  });
  it("older academic payloads remain parseable", () => {
    const { performance, interventionStrategies, ...old } = defaultRules();
    expect(parseRules(old).gradeBands).toEqual(old.gradeBands);
    expect(parseRules(old).performance).toEqual([]);
  });
  it("requires the last observed finance version for stale-write detection", () => {
    const input = { schoolId: "00000000-0000-4000-8000-000000000001", sectionKey: "currency", payload: {} };
    expect(saveSectionSchema.safeParse(input).success).toBe(false);
    expect(saveSectionSchema.safeParse({ ...input, expectedVersion: 0 }).success).toBe(true);
  });
  it("requires the observed lifecycle status before finance activation", () => {
    const input = { id: "00000000-0000-4000-8000-000000000001", status: "active" };
    expect(sectionStatusSchema.safeParse(input).success).toBe(false);
    expect(sectionStatusSchema.safeParse({ ...input, expectedStatus: "approved" }).success).toBe(true);
  });
});