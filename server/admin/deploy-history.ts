import type { DeployHistory } from "../../shared/admin";

const actions = "https://api.github.com/repos/sonosphere-fm/sonosphere/actions";

type Run = {
  id: number;
  head_sha: string;
  head_commit?: { author?: { name?: string | null } | null } | null;
  display_title: string;
  created_at: string;
  status: string;
  conclusion: string | null;
};
type Job = {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  steps?: { name: string; conclusion: string }[];
};

async function github<T>(path: string): Promise<T> {
  const response = await fetch(`${actions}/${path}`, {
    headers: { Accept: "application/vnd.github+json" },
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`GitHub Actions returned ${response.status}`);
  return response.json();
}

async function loadRuns(): Promise<DeployHistory["runs"]> {
  const { workflow_runs } = await github<{ workflow_runs: Run[] }>("workflows/publish.yml/runs?branch=main&per_page=5");
  return Promise.all(
    workflow_runs.map(async (run) => {
      const detail = await github<{ jobs: Job[] }>(`runs/${run.id}/jobs?per_page=100`).catch(() => null);
      return {
        id: run.id,
        sha: run.head_sha,
        author: run.head_commit?.author?.name?.trim() || null,
        title: run.display_title,
        started: run.created_at,
        status: run.conclusion ?? run.status,
        jobs:
          detail?.jobs.map((job) => ({
            id: job.id,
            name: job.name,
            status: job.conclusion ?? job.status,
            failedSteps: job.steps?.filter((step) => step.conclusion === "failure").map((step) => step.name) ?? [],
          })) ?? null,
      };
    })
  );
}

let cached: { until: number; runs: ReturnType<typeof loadRuns> } | undefined;

export async function deployHistory(): Promise<DeployHistory> {
  if (!cached || cached.until <= Date.now()) {
    cached = { until: Date.now() + 600_000, runs: loadRuns().catch(() => null) };
  }
  return {
    runs: await cached.runs,
  };
}
