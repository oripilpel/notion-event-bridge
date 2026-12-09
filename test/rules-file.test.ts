import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

const files = ["rules.yaml", "rules.example.yaml"];

const databases = {
  employers: "42ede16f-b762-8141-9377-e51096f54228",
  leads: "42ede16f-b762-811e-8a0a-fb0bf80690e1",
  tasks: "42ede16f-b762-81ab-9b0c-cc91afbc962d",
  handoffs: "42dde16f-b762-81d5-8e63-e003a8391f79",
};

describe("shipped rules", () => {
  it.each(files)("%s uses the live database ids and bot targets", (file) => {
    const config = loadConfig(file);
    expect(config.pollIntervalSeconds).toBe(60);
    expect(config.stateDir).toBe("./state");
    expect(config.sources[0]?.databases.map((database) => database.id)).toEqual([
      databases.employers,
      databases.leads,
      databases.tasks,
      databases.handoffs,
    ]);

    const byId = new Map(config.rules.map((rule) => [rule.id, rule]));
    expect(byId.get("verified-employer-created")?.target).toEqual({
      kind: "bot",
      name: "Job Finder Scout",
      id: "c2bcff39-b680-4e1d-869c-eeddd89d003f",
    });
    expect(byId.get("job-tasks-ready-reviewers")?.where?.[0]).toEqual({
      property: "Owner",
      in: ["Grok backend reviewer", "Grok full-stack reviewer"],
    });
    expect(byId.get("job-tasks-owner-reconciler")?.to).toBe("Grok reconciler");
    expect(byId.get("job-tasks-status-waiting-for-ori")?.target).toEqual({ kind: "owner" });
    expect(byId.get("job-leads-stage-cv-preparation")?.to).toBe("CV preparation");
    expect(byId.get("job-leads-stage-cv-preparation")?.target).toMatchObject({
      name: "Claude CV Tailor",
      id: "aba6eb39-8449-4169-8f69-227471aa4a36",
    });
    expect(byId.has("job-leads-stage-ready-for-cv")).toBe(false);
    expect(byId.has("job-leads-ready-for-cv-tailor")).toBe(false);
    expect(byId.get("job-leads-fit-changed")?.kind).toBe("changed");
    expect(byId.get("job-leads-stage-sent")?.target).toMatchObject({
      name: "Job Finder Ranker",
      id: "02d23bad-b1d1-4762-aeec-7dc4fe548648",
    });
    expect(byId.has("job-leads-selected-for-cv")).toBe(false);
    expect(byId.get("handoff-ready-product-lessons")?.target).toMatchObject({
      name: "Product & Lessons",
      id: "be6588e8-5877-462b-8788-dd49cd21ffc5",
    });
    expect(byId.get("handoff-ready-music-research")?.target).toMatchObject({
      id: "96c159f5-e320-4961-b470-c4791ffa7a55",
    });
    expect(byId.get("handoff-ready-musician-ux")?.target).toMatchObject({
      id: "3d710d5e-fbf0-4935-b151-3fa37abdf0e4",
    });
    expect(byId.get("handoff-ready-functional-review")?.target).toMatchObject({
      id: "6828acb7-9fa9-4f74-a60a-9a8f5ca75b67",
    });
    expect(byId.get("handoff-ready-release-review")?.target).toMatchObject({
      id: "5dbffd36-f89f-49cf-b382-def1e2d253c9",
    });
    expect(byId.get("handoff-ready-development")?.target).toEqual({ kind: "owner" });
    expect(byId.get("handoff-ready-orchestration")?.target).toEqual({ kind: "owner" });
    expect(byId.get("handoff-status-proposed")?.to).toBe("Proposed");
    expect(byId.get("handoff-status-awaiting-approval")?.to).toBe("Awaiting approval");
  });
});
