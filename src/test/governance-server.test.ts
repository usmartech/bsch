import { beforeEach, describe, expect, it, vi } from "vitest";
import { defaultOpsRules } from "@/lib/operations-rules";

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  isStaff: vi.fn(),
  assertStaff: vi.fn(),
  assertSuper: vi.fn(),
  period: vi.fn(),
}));
vi.mock("@tanstack/react-start", () => ({ createServerFn: () => {
  let parse = (input: unknown) => input;
  const builder = {
    middleware: () => builder,
    inputValidator: (validator: typeof parse) => { parse = validator; return builder; },
    validator: (validator: typeof parse) => { parse = validator; return builder; },
    handler: (handler: (args: any) => unknown) => (args: any) => handler({ ...args, data: parse(args?.data) }),
  };
  return builder;
} }));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));
vi.mock("@/integrations/supabase/client.server", () => ({ supabaseAdmin: { rpc: mocks.rpc } }));
vi.mock("@/lib/admin.server", () => ({
  assertStaffOrAdmin: mocks.assertStaff, isStaffOrAdmin: mocks.isStaff,
  assertSuperAdmin: mocks.assertSuper, assertAdmin: vi.fn(), getRoles: vi.fn().mockResolvedValue(["staff"]), logAudit: vi.fn(),
}));
vi.mock("@/lib/school.server", () => ({ resolveProvisionedSchool: vi.fn().mockResolvedValue({ id: "school-a" }), readSchoolSettings: vi.fn() }));
vi.mock("@/lib/operations-rules.server", () => ({ loadOpsRules: vi.fn().mockImplementation(async () => defaultOpsRules()) }));
vi.mock("@/lib/academic-calendar.server", () => ({ assertPeriodOpen: mocks.period }));
import { issueLibraryLoan, renewLibraryLoan } from "@/lib/library.functions";
import { saveFinanceSection } from "@/lib/finance-config.functions";
import { sendDirectMessage } from "@/lib/messaging.functions";

const id = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";
function client(records: Record<string, unknown>) {
  return { from: (table: string) => {
    const query = { select: () => query, eq: () => query, single: async () => ({ data: records[table], error: null }), maybeSingle: async () => ({ data: records[table], error: null }) };
    return query;
  } };
}
async function invoke(fn: unknown, data: unknown, supabase: unknown) {
  return (fn as (args: any) => Promise<any>)({ data, context: { userId: id, supabase } });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.assertStaff.mockResolvedValue(undefined);
  mocks.assertSuper.mockResolvedValue(undefined);
  mocks.isStaff.mockResolvedValue(false);
  mocks.rpc.mockResolvedValue({ data: { id, success: true, version: 1 }, error: null });
});

describe("checked server save paths", () => {
  it("uses the saved student identity rather than submitted borrower details", async () => {
    const supabase = client({ library_books: { id, title: "Book", available_copies: 1, status: "available" }, admissions: { id: other, student_profile_id: null, student_name: "Saved learner", admission_number: "SAVED-1", class_admitted: "Class A" } });
    await invoke(issueLibraryLoan, { bookId: id, borrowerType: "student", borrowerAdmissionId: other, borrowerName: "Invented name", issueDate: "2026-12-01", dueDate: "2026-12-15" }, supabase);
    expect(mocks.rpc).toHaveBeenCalledWith("persist_library_loan", expect.objectContaining({ _school_id: "school-a", _payload: expect.objectContaining({ borrower_name: "Saved learner", borrower_identifier: "SAVED-1" }) }));
  });
  it("refuses renewal of another user's loan", async () => {
    await expect(invoke(renewLibraryLoan, { loanId: id, extendedDueDate: "2026-12-15" }, client({ library_loans: { id, borrower_profile_id: other, status: "issued", renewal_count: 0 } }))).rejects.toThrow("Only the borrower");
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
  it("refuses renewal of returned loans", async () => {
    await expect(invoke(renewLibraryLoan, { loanId: id, extendedDueDate: "2026-12-15" }, client({ library_loans: { id, borrower_profile_id: id, status: "returned", renewal_count: 0 } }))).rejects.toThrow("Only active loans");
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
  it("does not save finance configuration when protected authorization fails", async () => {
    mocks.assertSuper.mockRejectedValueOnce(new Error("Forbidden"));
    await expect(invoke(saveFinanceSection, { schoolId: id, sectionKey: "currency", payload: {}, expectedVersion: 0 }, client({}))).rejects.toThrow("Forbidden");
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
  it("refuses sending a message to a thread the caller has not joined", async () => {
    await expect(invoke(sendDirectMessage, { conversationId: id, content: "School message" }, client({ profiles: { id, full_name: "Caller" }, messaging_conversation_participants: null }))).rejects.toThrow("Only conversation participants");
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
});