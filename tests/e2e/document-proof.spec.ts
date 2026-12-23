import { expect, test } from "@playwright/test";
import { makeSamplePdf } from "../../src/core/checks/sample-documents";
import { as } from "./helpers";

// S07 through the production build: the PDF reader is bundled there, which unit tests cannot check.
test("a worker uploads a finished PDF; its sections are checked and the payer can download it", async ({ page }) => {
  await page.goto("/");
  await as(page, "Payer");
  const spec = {
    title: "Write a market report",
    category: "digital_deliverable",
    summary: "A short PDF report.",
    currency: "USD",
    totalAmountMinor: 4000,
    milestones: [
      {
        seq: 1,
        title: "Report",
        description: "Upload the finished PDF.",
        amountMinor: 4000,
        dueAt: new Date(Date.now() + 48 * 3600_000).toISOString(),
        acceptanceCriteria: [
          { id: "c1", text: "File is a PDF", evidenceType: "file", check: "deterministic", params: { mimeTypes: ["application/pdf"] } },
          { id: "c2", text: "Has Summary and Pricing sections", evidenceType: "file", check: "deterministic", params: { requiredSections: ["Summary", "Pricing"] } },
        ],
      },
    ],
    clarifyingQuestions: [],
    riskNotes: [],
    confidence: 0.9,
  };
  const res = await page.request.post("/api/jobs", { data: { spec }, headers: { origin: new URL(page.url()).origin } });
  expect(res.ok(), await res.text()).toBe(true);
  const jobId = (await res.json()).job.id;
  await page.goto(`/jobs/${jobId}`);
  await page.getByRole("button", { name: "Fund with PayPal" }).click();
  await page.getByRole("button", { name: /^Pay \$/ }).click();
  await expect(page.getByText("Funded, open to workers")).toBeVisible();
  await as(page, "Worker");
  await page.goto(`/jobs/${jobId}`);
  await page.getByRole("button", { name: "Accept job" }).click();
  await page.getByRole("link", { name: "Submit proof" }).click();
  await page.getByLabel(/Finished document/).setInputFiles({ name: "report.pdf", mimeType: "application/pdf", buffer: Buffer.from(makeSamplePdf(["1. Summary", "Demand is up.", "2. Pricing", "Four dollars."])) });
  await expect(page.getByText("1 added.")).toBeVisible();
  await page.getByRole("button", { name: "Submit for verification" }).click();
  await expect(page).toHaveURL(new RegExp(`/jobs/${jobId}$`));
  await expect(page.getByText("All 2 required sections are present", { exact: true })).toBeVisible();

  await as(page, "Payer");
  await page.goto(`/jobs/${jobId}`);
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("link", { name: "Download the submitted document (PDF)" }).click()]);
  expect(download.suggestedFilename()).toMatch(/\.pdf$/);
});
