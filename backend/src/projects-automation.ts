/**
 * SB Git — Projects automation (Tim SB Git Parity, J-4).
 *
 * Aturan otomatis per proyek, ala GitHub Projects (beta) yang
 * disederhanakan. Empat tipe aturan (lihat migrasi 011):
 *   label_to_status      — issue berlabel X dipindah ke status Y
 *   issue_closed_to_done — issue yang sudah closed dipindah ke Done
 *   pr_merged_to_done    — PR yang sudah merged dipindah ke Done
 *   auto_add             — issue/PR baru di satu repo otomatis masuk proyek
 *
 * BATAS KONFLIK FILE (tugas J-4): modul ini TIDAK menyentuh
 * routes/prs.ts, routes/issues.ts, atau git-hook.ts, dan TIDAK ada event
 * bus di backend (collab-shared.ts hanya punya notify() untuk notifikasi,
 * yang dipanggil dari dalam handler prs/issues — tidak bisa dipakai tanpa
 * mengedit file itu). Maka aturan dijalankan dari tiga titik yang tidak
 * bentrok:
 *   (a) saat board proyek dimuat — projectDetail() di routes/projects.ts
 *       memanggil applyRulesOnLoad() sebelum mengembalikan item;
 *   (b) tombol manual "Run rules now" — POST /api/v1/projects/:id/rules/run;
 *   (c) saat item ditambahkan ke proyek — applyRulesToItem() untuk aturan
 *       label/closed/merged pada item itu saja.
 * Ini BUKAN event-driven penuh: issue yang ditutup/di-merge TIDAK langsung
 * memindahkan kartu detik itu juga — kartu pindah saat board berikutnya
 * dibuka, atau saat pemilik menekan Run. Dokumentasi jujur ada di
 * docs/projects-user-and-automation.md.
 */
import { pool } from "./collab-shared";
import { badRequest, notFound, resolveRepo, roleFor, type RepoRow } from "./collab-shared";

export const RULE_TYPES = ["label_to_status", "issue_closed_to_done", "pr_merged_to_done", "auto_add"] as const;
export type RuleType = (typeof RULE_TYPES)[number];

export const DEFAULT_STATUSES = ["Todo", "In Progress", "Done"];

export interface ProjectRule {
  id: string;
  project_id: string;
  type: RuleType;
  config: Record<string, unknown>;
  enabled: boolean;
  created_at: string;
  updated_at: string;
}

export interface RuleRunResult {
  applied: number;
  actions: string[];
}

/** Opsi status yang sah untuk proyek ini (kolom Status-nya bila ada). */
export async function projectStatusOptions(projectId: string): Promise<string[]> {
  const { rows } = await pool.query(
    "SELECT options FROM project_fields WHERE project_id=$1 AND name='Status' AND type='single_select' ORDER BY created_at LIMIT 1",
    [projectId],
  );
  if (rows.length && Array.isArray(rows[0].options) && rows[0].options.length) {
    return (rows[0].options as unknown[]).map(String);
  }
  return [...DEFAULT_STATUSES];
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}

/** Validasi config per tipe; melempar badRequest bila tidak sah. */
export function validateRuleConfig(type: string, config: Record<string, unknown>): void {
  if (!RULE_TYPES.includes(type as RuleType)) {
    throw badRequest(`type must be one of: ${RULE_TYPES.join(", ")}`);
  }
  if (type === "label_to_status") {
    if (!isNonEmptyString(config.label)) throw badRequest("config.label is required for label_to_status");
    if (!isNonEmptyString(config.status)) throw badRequest("config.status is required for label_to_status");
  }
  if (type === "issue_closed_to_done" || type === "pr_merged_to_done") {
    if (config.status !== undefined && !isNonEmptyString(config.status)) {
      throw badRequest("config.status must be a non-empty string");
    }
  }
  if (type === "auto_add") {
    if (!isNonEmptyString(config.repo) || !(config.repo as string).includes("/")) {
      throw badRequest('config.repo is required for auto_add (format "owner/name")');
    }
    if (config.labels !== undefined && (!Array.isArray(config.labels) || config.labels.some((l) => !isNonEmptyString(l)))) {
      throw badRequest("config.labels must be an array of label names");
    }
    if (config.include_prs !== undefined && typeof config.include_prs !== "boolean") {
      throw badRequest("config.include_prs must be a boolean");
    }
    if (config.status !== undefined && !isNonEmptyString(config.status)) {
      throw badRequest("config.status must be a non-empty string");
    }
  }
}

export async function listProjectRules(projectId: string, enabledOnly = false): Promise<ProjectRule[]> {
  const { rows } = await pool.query(
    `SELECT * FROM project_rules WHERE project_id=$1 ${enabledOnly ? "AND enabled=true" : ""} ORDER BY created_at`,
    [projectId],
  );
  return rows as ProjectRule[];
}

export async function createProjectRule(
  projectId: string,
  type: RuleType,
  config: Record<string, unknown>,
): Promise<ProjectRule> {
  validateRuleConfig(type, config);
  const { rows } = await pool.query(
    "INSERT INTO project_rules (project_id, type, config) VALUES ($1,$2,$3) RETURNING *",
    [projectId, type, JSON.stringify(config)],
  );
  return rows[0] as ProjectRule;
}

export async function updateProjectRule(
  projectId: string,
  ruleId: string,
  patch: { enabled?: boolean },
): Promise<ProjectRule> {
  const { rows } = await pool.query(
    "UPDATE project_rules SET enabled=COALESCE($3,enabled), updated_at=now() WHERE id=$1 AND project_id=$2 RETURNING *",
    [ruleId, projectId, patch.enabled ?? null],
  );
  if (!rows.length) throw notFound("project rule not found");
  return rows[0] as ProjectRule;
}

export async function deleteProjectRule(projectId: string, ruleId: string): Promise<void> {
  const { rowCount } = await pool.query("DELETE FROM project_rules WHERE id=$1 AND project_id=$2", [ruleId, projectId]);
  if (!rowCount) throw notFound("project rule not found");
}

/**
 * Apakah repo `owner/name` berada dalam jangkauan proyek ini untuk
 * aturan auto_add — repo proyek itu sendiri, repo di org proyek, atau
 * repo yang bisa dibaca pemilik proyek user. Dipakai saat aturan dibuat
 * supaya auto_add tidak pernah menarik issue dari repo yang tidak bisa
 * dilihat pemilik proyek.
 */
export async function autoAddRepoInScope(
  project: { repo_id: string | null; org_id: string | null; owner_id: string | null },
  repo: RepoRow,
): Promise<boolean> {
  if (project.repo_id && repo.id === project.repo_id) return true;
  if (project.org_id && repo.org_id === project.org_id) return true;
  if (!project.repo_id && !project.org_id && project.owner_id) {
    if (repo.visibility === "public") return true;
    return (await roleFor(project.owner_id, repo)) !== null;
  }
  return false;
}

/** Selesaikan "owner/name" menjadi baris repo (404 bila tidak ada). */
export async function resolveAutoAddRepo(ref: unknown): Promise<RepoRow> {
  if (!isNonEmptyString(ref) || !ref.includes("/")) {
    throw badRequest('config.repo is required for auto_add (format "owner/name")');
  }
  const [owner, name] = ref.split("/", 2);
  return resolveRepo(owner, name);
}

async function runLabelToStatus(projectId: string, rule: ProjectRule): Promise<{ n: number; text: string }> {
  const label = String(rule.config.label);
  const status = String(rule.config.status);
  const options = await projectStatusOptions(projectId);
  if (!options.includes(status)) {
    return { n: 0, text: `label_to_status skipped: status "${status}" is not a Status option of this project` };
  }
  const { rowCount } = await pool.query(
    `UPDATE project_items i SET status=$2
        FROM issues iss
        JOIN issue_labels il ON il.issue_id = iss.id
        JOIN labels l ON l.id = il.label_id AND lower(l.name) = lower($3)
       WHERE i.project_id=$1 AND i.issue_id = iss.id AND i.status IS DISTINCT FROM $2`,
    [projectId, status, label],
  );
  return { n: rowCount ?? 0, text: `label_to_status: moved ${rowCount ?? 0} item(s) with label "${label}" to "${status}"` };
}

async function runIssueClosedToDone(projectId: string, rule: ProjectRule): Promise<{ n: number; text: string }> {
  const status = isNonEmptyString(rule.config.status) ? String(rule.config.status) : "Done";
  const { rowCount } = await pool.query(
    `UPDATE project_items i SET status=$2
        FROM issues iss
       WHERE i.project_id=$1 AND i.issue_id = iss.id AND iss.state='closed' AND i.status IS DISTINCT FROM $2`,
    [projectId, status],
  );
  return { n: rowCount ?? 0, text: `issue_closed_to_done: moved ${rowCount ?? 0} closed issue(s) to "${status}"` };
}

async function runPrMergedToDone(projectId: string, rule: ProjectRule): Promise<{ n: number; text: string }> {
  const status = isNonEmptyString(rule.config.status) ? String(rule.config.status) : "Done";
  const { rowCount } = await pool.query(
    `UPDATE project_items i SET status=$2
        FROM prs pr
       WHERE i.project_id=$1 AND i.pr_id = pr.id AND pr.state='merged' AND i.status IS DISTINCT FROM $2`,
    [projectId, status],
  );
  return { n: rowCount ?? 0, text: `pr_merged_to_done: moved ${rowCount ?? 0} merged PR(s) to "${status}"` };
}

async function runAutoAdd(projectId: string, rule: ProjectRule): Promise<{ n: number; text: string }> {
  const repo = await resolveAutoAddRepo(rule.config.repo);
  const labels = Array.isArray(rule.config.labels) ? (rule.config.labels as string[]) : [];
  const includePrs = rule.config.include_prs !== false;
  const status = isNonEmptyString(rule.config.status) ? String(rule.config.status) : "Todo";
  const options = await projectStatusOptions(projectId);
  const targetStatus = options.includes(status) ? status : "Todo";
  let added = 0;

  const labelFilter = labels.length
    ? `AND EXISTS (SELECT 1 FROM issue_labels il JOIN labels l ON l.id=il.label_id WHERE il.issue_id=iss.id AND lower(l.name) = ANY($3::text[]))`
    : "";
  const issueParams: unknown[] = [repo.id, projectId];
  if (labels.length) issueParams.push(labels.map((l) => l.toLowerCase()));
  const newIssues = await pool.query(
    `SELECT iss.id, iss.title FROM issues iss
      WHERE iss.repo_id=$1 AND iss.state='open' ${labelFilter}
        AND NOT EXISTS (SELECT 1 FROM project_items i WHERE i.project_id=$2 AND i.issue_id=iss.id)
      ORDER BY iss.number`,
    issueParams,
  );
  for (const iss of newIssues.rows) {
    const pos = await pool.query("SELECT COALESCE(MAX(position), -1) + 1 AS n FROM project_items WHERE project_id=$1", [projectId]);
    await pool.query(
      "INSERT INTO project_items (project_id, item_type, issue_id, title, status, position) VALUES ($1,'issue',$2,$3,$4,$5)",
      [projectId, iss.id, iss.title, targetStatus, Number(pos.rows[0].n)],
    );
    added++;
  }
  if (includePrs) {
    const newPrs = await pool.query(
      `SELECT pr.id, pr.title FROM prs pr
        WHERE pr.repo_id=$1 AND pr.state='open'
          AND NOT EXISTS (SELECT 1 FROM project_items i WHERE i.project_id=$2 AND i.pr_id=pr.id)
        ORDER BY pr.number`,
      [repo.id, projectId],
    );
    for (const pr of newPrs.rows) {
      const pos = await pool.query("SELECT COALESCE(MAX(position), -1) + 1 AS n FROM project_items WHERE project_id=$1", [projectId]);
      await pool.query(
        "INSERT INTO project_items (project_id, item_type, pr_id, title, status, position) VALUES ($1,'pr',$2,$3,$4,$5)",
        [projectId, pr.id, pr.title, targetStatus, Number(pos.rows[0].n)],
      );
      added++;
    }
  }
  const repoRef = String(rule.config.repo);
  return { n: added, text: `auto_add: added ${added} new open issue(s)/PR(s) from ${repoRef}` };
}

/**
 * Jalankan semua aturan aktif sebuah proyek, idempotent (hanya item yang
 * berubah yang ditulis). Urutan: auto_add dulu supaya item yang baru
 * masuk langsung ikut diproses aturan label/status di bawahnya.
 */
export async function runProjectRules(projectId: string): Promise<RuleRunResult> {
  const rules = await listProjectRules(projectId, true);
  let applied = 0;
  const actions: string[] = [];
  const ordered = [...rules].sort((a, b) => (a.type === "auto_add" ? -1 : 0) - (b.type === "auto_add" ? -1 : 0));
  for (const rule of ordered) {
    let r: { n: number; text: string };
    if (rule.type === "auto_add") r = await runAutoAdd(projectId, rule);
    else if (rule.type === "label_to_status") r = await runLabelToStatus(projectId, rule);
    else if (rule.type === "issue_closed_to_done") r = await runIssueClosedToDone(projectId, rule);
    else r = await runPrMergedToDone(projectId, rule);
    applied += r.n;
    actions.push(r.text);
  }
  return { applied, actions };
}

/**
 * Jalur (a): dipanggil saat board proyek dimuat. Best-effort — bila
 * tidak ada aturan aktif, tidak ada query tulis sama sekali; bila aturan
 * gagal, GET tidak boleh ikut gagal, jadi error dicatat dan ditelan.
 */
export async function applyRulesOnLoad(projectId: string): Promise<void> {
  try {
    const { rows } = await pool.query("SELECT 1 FROM project_rules WHERE project_id=$1 AND enabled=true LIMIT 1", [projectId]);
    if (!rows.length) return;
    await runProjectRules(projectId);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(`[projects-automation] rules on load failed for project ${projectId}:`, (err as Error).message);
  }
}

/**
 * Jalur (c): terapkan aturan label/closed/merged pada SATU item yang
 * baru ditambahkan. Best-effort seperti applyRulesOnLoad.
 */
export async function applyRulesToItem(projectId: string, itemId: string): Promise<void> {
  try {
    const { rows } = await pool.query(
      "SELECT * FROM project_items WHERE id=$1 AND project_id=$2",
      [itemId, projectId],
    );
    if (!rows.length) return;
    const item = rows[0] as { issue_id: string | null; pr_id: string | null; status: string };
    const rules = await listProjectRules(projectId, true);
    for (const rule of rules) {
      if (rule.type === "label_to_status" && item.issue_id) {
        const status = String(rule.config.status);
        const options = await projectStatusOptions(projectId);
        if (!options.includes(status)) continue;
        const { rowCount } = await pool.query(
          `UPDATE project_items i SET status=$3
              FROM issue_labels il JOIN labels l ON l.id=il.label_id AND lower(l.name)=lower($4)
             WHERE i.id=$1 AND i.project_id=$2 AND il.issue_id=i.issue_id AND i.issue_id=$5 AND i.status IS DISTINCT FROM $3`,
          [itemId, projectId, status, String(rule.config.label), item.issue_id],
        );
        if (rowCount) item.status = status;
      } else if (rule.type === "issue_closed_to_done" && item.issue_id) {
        const status = isNonEmptyString(rule.config.status) ? String(rule.config.status) : "Done";
        await pool.query(
          `UPDATE project_items i SET status=$3 FROM issues iss
            WHERE i.id=$1 AND i.project_id=$2 AND i.issue_id=iss.id AND iss.state='closed' AND i.status IS DISTINCT FROM $3`,
          [itemId, projectId, status],
        );
      } else if (rule.type === "pr_merged_to_done" && item.pr_id) {
        const status = isNonEmptyString(rule.config.status) ? String(rule.config.status) : "Done";
        await pool.query(
          `UPDATE project_items i SET status=$3 FROM prs pr
            WHERE i.id=$1 AND i.project_id=$2 AND i.pr_id=pr.id AND pr.state='merged' AND i.status IS DISTINCT FROM $3`,
          [itemId, projectId, status],
        );
      }
    }
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(`[projects-automation] rules on add failed for item ${itemId}:`, (err as Error).message);
  }
}
