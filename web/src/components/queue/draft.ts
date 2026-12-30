import { api } from "../../api";

/** Only a post that is still marked as published goes back to draft. Nothing is published by it. */
export const setBackToDraft = (jobId: string) =>
  api.patch(`/api/jobs/${encodeURIComponent(jobId)}`, {
    status: "draft",
    expectedStatus: "published",
    note: "Not found on the platform.",
  });
