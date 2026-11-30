import { render, screen } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import { WorkflowStatusBadge } from "../components/candidate/WorkflowStatusBadge";
import { WORKFLOW_STATUS_CHOICES, cleanFilters } from "../api/candidateFilters";

describe("WorkflowStatusBadge", () => {
    test("step 4 partial shows the group with its sub-status", () => {
        render(<WorkflowStatusBadge status={{
            code: "FORM_SUBMITTED", label: "Form Submitted",
            group: { code: "CANDIDATE_DETAILS_VERIFIED", label: "Candidate Details Verified" },
            subStatus: { code: "FORM_SUBMITTED", label: "Form Submitted" },
        }} />);
        expect(screen.getByText("Candidate Details Verified", { exact: false }).textContent).toBe("Candidate Details Verified· Form Submitted");
    });

    test("Documents Verified with the form progress shows the Documents Verified group with its sub-status", () => {
        render(<WorkflowStatusBadge status={{
            code: "ADDITIONAL_DETAILS_COLLECTED", label: "Additional Details Collected",
            group: { code: "DOCUMENTS_VERIFIED", label: "Documents Verified" },
            subStatus: { code: "ADDITIONAL_DETAILS_COLLECTED", label: "Additional Details Collected" },
        }} />);
        expect(screen.getByText("Documents Verified", { exact: false }).textContent).toBe("Documents Verified· Additional Details Collected");
    });

    test("step 4 complete shows the plain label", () => {
        render(<WorkflowStatusBadge status={{ code: "CANDIDATE_DETAILS_VERIFIED", label: "Candidate Details Verified" }} />);
        expect(screen.getByText("Candidate Details Verified").textContent).toBe("Candidate Details Verified");
    });

    test("Additional Details Verified renders its label", () => {
        render(<WorkflowStatusBadge status={{ code: "ADDITIONAL_DETAILS_VERIFIED", label: "Additional Details Verified" }} />);
        expect(screen.getByText("Additional Details Verified").textContent).toBe("Additional Details Verified");
    });

    test("filter choices include the new codes in order, and accept the new filter", () => {
        const values = WORKFLOW_STATUS_CHOICES.map((c) => c.value);
        expect(values).toContain("CANDIDATE_DETAILS_COLLECTED");
        expect(values).toContain("CANDIDATE_DETAILS_VERIFIED");
        expect(values).toContain("ADDITIONAL_DETAILS_COLLECTED");
        expect(values.slice(values.indexOf("FORM_SUBMITTED"))).toEqual(expect.arrayContaining(["ADDITIONAL_DETAILS_COLLECTED", "ADDITIONAL_DETAILS_VERIFIED", "DOCUMENTS_VERIFIED", "VISA_DOCUMENT_READY"]));
        expect(values.indexOf("ADDITIONAL_DETAILS_VERIFIED")).toBe(values.indexOf("ADDITIONAL_DETAILS_COLLECTED") + 1);
        expect(values.indexOf("DOCUMENTS_VERIFIED")).toBe(values.indexOf("ADDITIONAL_DETAILS_VERIFIED") + 1);
        expect(cleanFilters({ workflowStatus: "ADDITIONAL_DETAILS_VERIFIED" })).toEqual({ workflowStatus: "ADDITIONAL_DETAILS_VERIFIED" });
        expect(values).not.toContain("DETAILS_VERIFIED");
        expect(cleanFilters({ workflowStatus: "CANDIDATE_DETAILS_VERIFIED" })).toEqual({ workflowStatus: "CANDIDATE_DETAILS_VERIFIED" });
    });
});
