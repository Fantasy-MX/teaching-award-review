-- =============================================================
-- 教学成果奖网络评审系统 · 数据库结构（生产 MySQL 8.0 方言 / 腾讯云 CloudBase 云数据库 MySQL）
-- 与 db/schema.sqlite.sql 语义等价，差异见 docs/数据库设计.md 第 7 节
-- 字符集 utf8mb4 / 引擎 InnoDB / 时间列沿用 'YYYY-MM-DD HH:MM:SS' 字符串以保证双方言行为一致
-- =============================================================
SET NAMES utf8mb4;

-- 1. 账号与角色 ------------------------------------------------
CREATE TABLE IF NOT EXISTS account (
  id             VARCHAR(32) PRIMARY KEY,
  login_name     VARCHAR(64) NOT NULL UNIQUE,
  name           VARCHAR(64) NOT NULL,
  role           VARCHAR(16) NOT NULL,
  password_hash  VARCHAR(255) NOT NULL,
  password_salt  VARCHAR(64) NOT NULL,
  pwd_enc        TEXT NULL,
  pwd_updated_at VARCHAR(32) NULL,
  must_change_pwd TINYINT NOT NULL DEFAULT 1,
  status         VARCHAR(16) NOT NULL DEFAULT 'active',
  failed_count   INT NOT NULL DEFAULT 0,
  locked_until   VARCHAR(32) NULL,
  last_login_at  VARCHAR(32) NULL,
  created_at     VARCHAR(32) NOT NULL,
  updated_at     VARCHAR(32) NULL,
  CONSTRAINT ck_account_role CHECK (role IN ('admin','expert')),
  CONSTRAINT ck_account_status CHECK (status IN ('active','disabled'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS expert_profile (
  id            VARCHAR(32) PRIMARY KEY,
  account_id    VARCHAR(32) NOT NULL UNIQUE,
  org_name      VARCHAR(200) NULL,
  discipline    VARCHAR(100) NULL,
  title         VARCHAR(100) NULL,
  phone         VARCHAR(32) NULL,
  email         VARCHAR(128) NULL,
  avoid_orgs    TEXT NOT NULL,
  avoid_projects TEXT NOT NULL,
  remark        VARCHAR(500) NULL,
  created_at    VARCHAR(32) NOT NULL,
  updated_at    VARCHAR(32) NULL,
  CONSTRAINT fk_ep_account FOREIGN KEY (account_id) REFERENCES account(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_expert_discipline ON expert_profile(discipline);

-- 2. 届次与参数 ------------------------------------------------
CREATE TABLE IF NOT EXISTS batch (
  id           VARCHAR(32) PRIMARY KEY,
  year         INT NOT NULL,
  code         VARCHAR(64) NOT NULL UNIQUE,
  name         VARCHAR(200) NOT NULL,
  level        VARCHAR(32) NOT NULL DEFAULT '校级',
  status       VARCHAR(16) NOT NULL DEFAULT 'draft',
  auto_hold    INT NOT NULL DEFAULT 0,
  review_start VARCHAR(32) NULL,
  review_end   VARCHAR(32) NULL,
  created_by   VARCHAR(32) NULL,
  created_at   VARCHAR(32) NOT NULL,
  updated_at   VARCHAR(32) NULL,
  CONSTRAINT fk_batch_creator FOREIGN KEY (created_by) REFERENCES account(id),
  CONSTRAINT ck_batch_status CHECK (status IN ('draft','importing','reviewing','summarized','archived'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS batch_param (
  id         VARCHAR(32) PRIMARY KEY,
  batch_id   VARCHAR(32) NOT NULL,
  param_key  VARCHAR(64) NOT NULL,
  param_value TEXT NOT NULL,
  value_type VARCHAR(16) NOT NULL DEFAULT 'int',
  remark     VARCHAR(500) NULL,
  UNIQUE KEY uk_param (batch_id, param_key),
  CONSTRAINT fk_param_batch FOREIGN KEY (batch_id) REFERENCES batch(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 3. 评分表模板 ------------------------------------------------
CREATE TABLE IF NOT EXISTS score_template (
  id          VARCHAR(32) PRIMARY KEY,
  batch_id    VARCHAR(32) NOT NULL,
  name        VARCHAR(200) NOT NULL,
  total_score DECIMAL(10,2) NOT NULL DEFAULT 100,
  status      VARCHAR(16) NOT NULL DEFAULT 'draft',
  created_at  VARCHAR(32) NOT NULL,
  updated_at  VARCHAR(32) NULL,
  CONSTRAINT fk_tpl_batch FOREIGN KEY (batch_id) REFERENCES batch(id) ON DELETE CASCADE,
  CONSTRAINT ck_tpl_status CHECK (status IN ('draft','active','archived'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS score_indicator (
  id          VARCHAR(32) PRIMARY KEY,
  template_id VARCHAR(32) NOT NULL,
  code        VARCHAR(32) NOT NULL,
  name        VARCHAR(100) NOT NULL,
  max_score   DECIMAL(10,2) NOT NULL,
  weight      DECIMAL(6,4) NOT NULL,
  min_score   DECIMAL(10,2) NOT NULL DEFAULT 0,
  guide       TEXT NULL,
  sort        INT NOT NULL DEFAULT 0,
  UNIQUE KEY uk_ind (template_id, code),
  CONSTRAINT fk_ind_tpl FOREIGN KEY (template_id) REFERENCES score_template(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS grade_band (
  id          VARCHAR(32) PRIMARY KEY,
  template_id VARCHAR(32) NOT NULL,
  name        VARCHAR(50) NOT NULL,
  min_total   DECIMAL(10,2) NOT NULL,
  max_total   DECIMAL(10,2) NOT NULL,
  sort        INT NOT NULL DEFAULT 0,
  UNIQUE KEY uk_band (template_id, name),
  CONSTRAINT fk_band_tpl FOREIGN KEY (template_id) REFERENCES score_template(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS score_rule (
  id          VARCHAR(32) PRIMARY KEY,
  template_id VARCHAR(32) NOT NULL,
  rule_key    VARCHAR(32) NOT NULL,
  threshold   DECIMAL(10,4) NOT NULL,
  action      VARCHAR(8) NOT NULL DEFAULT 'warn',
  message     VARCHAR(500) NULL,
  enabled     TINYINT NOT NULL DEFAULT 1,
  UNIQUE KEY uk_rule (template_id, rule_key),
  CONSTRAINT fk_rule_tpl FOREIGN KEY (template_id) REFERENCES score_template(id) ON DELETE CASCADE,
  CONSTRAINT ck_rule_action CHECK (action IN ('warn','block'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 4. 成果项目 --------------------------------------------------
-- 「成果的基本信息」只有七项（成果名称/单位推荐序号/第一完成人姓名/成果完成人/类别代码/
-- 实践检验期（年）/是否为教改项目转化成果）；关键词、曾获奖励、分类名称、起止与申请时间、
-- 申报书四章节正文已全部移除。recommend_unit 与 member_units 不属于基本信息但必须保留：
-- 材料包按「推荐单位-第一完成人」文件夹名自动挂接，回避校验按这两列比对专家所在单位。
CREATE TABLE IF NOT EXISTS project (
  id              VARCHAR(32) PRIMARY KEY,
  batch_id        VARCHAR(32) NOT NULL,
  recommend_seq   INT NULL,                         -- 单位推荐序号（单位内部相对排序，不同成果允许重复）
  title           VARCHAR(120) NOT NULL,
  category_code   VARCHAR(8) NULL,
  members_text    TEXT NOT NULL,
  first_member_name VARCHAR(64) NULL,
  recommend_unit  VARCHAR(200) NULL,
  member_units    VARCHAR(1000) NULL,
  practice_years  DECIMAL(6,2) NULL,
  is_reform_outcome TINYINT NOT NULL DEFAULT 0,
  status          VARCHAR(16) NOT NULL DEFAULT 'imported',
  source          VARCHAR(16) NOT NULL DEFAULT 'import',
  created_at      VARCHAR(32) NOT NULL,
  updated_at      VARCHAR(32) NULL,
  /* 推荐序号是"单位内部"的相对排序，不同成果之间允许重复，故不再设 (batch_id, recommend_seq) 唯一键 */
  CONSTRAINT fk_proj_batch FOREIGN KEY (batch_id) REFERENCES batch(id) ON DELETE CASCADE,
  CONSTRAINT ck_proj_status CHECK (status IN ('imported','grouped','reviewing','done','summarized','locked'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_project_batch ON project(batch_id, status);
CREATE INDEX idx_project_cat ON project(category_code);

-- 申报书四章节表（project_section）已删除：正文只在申报书 PDF 里读，不再录入系统。

CREATE TABLE IF NOT EXISTS project_member (
  id         VARCHAR(32) PRIMARY KEY,
  project_id VARCHAR(32) NOT NULL,
  ordinal    INT NOT NULL,
  name       VARCHAR(64) NULL, staff_no VARCHAR(64) NULL, gender VARCHAR(8) NULL,
  last_edu   VARCHAR(64) NULL, prof_title VARCHAR(64) NULL,
  gov_duty   VARCHAR(64) NULL, specialty VARCHAR(500) NULL, work_unit VARCHAR(200) NULL,
  contribution TEXT NULL,
  UNIQUE KEY uk_mem (project_id, ordinal),
  CONSTRAINT fk_mem_proj FOREIGN KEY (project_id) REFERENCES project(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS project_unit (
  id         VARCHAR(32) PRIMARY KEY,
  project_id VARCHAR(32) NOT NULL,
  ordinal    INT NOT NULL,
  name       VARCHAR(200) NULL, competent_dept VARCHAR(200) NULL, contact VARCHAR(64) NULL,
  phone      VARCHAR(32) NULL, fax VARCHAR(32) NULL, zip VARCHAR(16) NULL,
  address    VARCHAR(300) NULL, email VARCHAR(128) NULL, contribution TEXT NULL,
  UNIQUE KEY uk_unit (project_id, ordinal),
  CONSTRAINT fk_unit_proj FOREIGN KEY (project_id) REFERENCES project(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 推荐单位意见表（project_note）已删除：它只被导入建成空占位行、界面无处可读，
-- 而这一节本来就在申报书 PDF 里（需求 §3.2）。存量库由一次性升级 2026-10.drop-project-note 撤表。

-- 5. 评审组 ----------------------------------------------------
CREATE TABLE IF NOT EXISTS review_group (
  id          VARCHAR(32) PRIMARY KEY,
  batch_id    VARCHAR(32) NOT NULL,
  name        VARCHAR(100) NOT NULL,
  discipline  VARCHAR(100) NULL,
  category_codes TEXT NOT NULL,
  min_projects INT NOT NULL DEFAULT 1,
  max_projects INT NOT NULL DEFAULT 20,
  min_experts  INT NOT NULL DEFAULT 3,
  max_experts  INT NOT NULL DEFAULT 15,
  review_start VARCHAR(32) NULL,
  review_end   VARCHAR(32) NULL,
  status      VARCHAR(16) NOT NULL DEFAULT 'open',
  ordinal     INT NULL,                               -- 组顺序：本届次内第几位（1..N），管理员可拖动调整；空=按建组先后
  created_at  VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_group (batch_id, name),
  CONSTRAINT fk_group_batch FOREIGN KEY (batch_id) REFERENCES batch(id) ON DELETE CASCADE,
  CONSTRAINT ck_group_status CHECK (status IN ('open','closed'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS project_group_link (
  id          VARCHAR(32) PRIMARY KEY,
  project_id  VARCHAR(32) NOT NULL UNIQUE,
  group_id    VARCHAR(32) NOT NULL,
  ordinal     INT NULL,                            -- 组内序号：本成果在该组内的排序位置（1..N）
  moved_from  VARCHAR(32) NULL,
  moved_at    VARCHAR(32) NULL,
  created_at  VARCHAR(32) NOT NULL,
  CONSTRAINT fk_link_proj FOREIGN KEY (project_id) REFERENCES project(id) ON DELETE CASCADE,
  CONSTRAINT fk_link_group FOREIGN KEY (group_id) REFERENCES review_group(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_link_group ON project_group_link(group_id);
-- (group_id, ordinal) 复合索引由 server/db/index.mjs 的 ensureIndexes() 在补列之后创建：
-- 老库执行本文件时该列还不存在，写在这里会让整份 schema 在建索引处失败。

-- 评审组的固定评委名单：组内全部成果一律由这几位专家评审，系统据此自动派发任务
CREATE TABLE IF NOT EXISTS group_expert (
  id         VARCHAR(32) PRIMARY KEY,
  group_id   VARCHAR(32) NOT NULL,
  expert_id  VARCHAR(32) NOT NULL,
  ordinal    INT NOT NULL DEFAULT 0,
  added_by   VARCHAR(32) NULL,
  added_at   VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_ge (group_id, expert_id),
  CONSTRAINT fk_ge_group FOREIGN KEY (group_id) REFERENCES review_group(id) ON DELETE CASCADE,
  CONSTRAINT fk_ge_expert FOREIGN KEY (expert_id) REFERENCES account(id) ON DELETE CASCADE,
  CONSTRAINT fk_ge_added FOREIGN KEY (added_by) REFERENCES account(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_ge_expert ON group_expert(expert_id);

-- 6. 材料与版本链 ----------------------------------------------
CREATE TABLE IF NOT EXISTS material (
  id         VARCHAR(32) PRIMARY KEY,
  project_id VARCHAR(32) NOT NULL,
  kind       VARCHAR(24) NOT NULL,
  name       VARCHAR(200) NOT NULL,
  sort       INT NOT NULL DEFAULT 0,
  status     VARCHAR(16) NOT NULL DEFAULT 'active',
  created_at VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_mat (project_id, name),
  CONSTRAINT fk_mat_proj FOREIGN KEY (project_id) REFERENCES project(id) ON DELETE CASCADE,
  CONSTRAINT ck_mat_kind CHECK (kind IN ('application','annex')),
  CONSTRAINT ck_mat_status CHECK (status IN ('active','removed'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS material_version (
  id           VARCHAR(32) PRIMARY KEY,
  material_id  VARCHAR(32) NOT NULL,
  project_id   VARCHAR(32) NOT NULL,
  ver_no       INT NOT NULL,
  storage_key  VARCHAR(500) NOT NULL,
  file_name    VARCHAR(300) NOT NULL,
  ext          VARCHAR(16) NOT NULL,
  mime         VARCHAR(128) NULL,
  size_bytes   BIGINT NOT NULL DEFAULT 0,
  sha256       CHAR(64) NOT NULL,
  preview_key  VARCHAR(500) NULL,
  change_type  VARCHAR(16) NOT NULL DEFAULT 'initial',
  change_note  VARCHAR(500) NULL,
  is_current   TINYINT NOT NULL DEFAULT 1,
  uploaded_by  VARCHAR(32) NULL,
  created_at   VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_mv (material_id, ver_no),
  CONSTRAINT fk_mv_mat FOREIGN KEY (material_id) REFERENCES material(id) ON DELETE CASCADE,
  CONSTRAINT fk_mv_uploader FOREIGN KEY (uploaded_by) REFERENCES account(id),
  CONSTRAINT ck_mv_change CHECK (change_type IN ('initial','supplement','substantive'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_mv_proj ON material_version(project_id, is_current);
CREATE INDEX idx_mv_key ON material_version(storage_key);

-- 7. 分配任务 --------------------------------------------------
CREATE TABLE IF NOT EXISTS assign_task (
  id          VARCHAR(32) PRIMARY KEY,
  batch_id    VARCHAR(32) NOT NULL,
  project_id  VARCHAR(32) NOT NULL,
  group_id    VARCHAR(32) NULL,
  expert_id   VARCHAR(32) NOT NULL,
  status      VARCHAR(20) NOT NULL DEFAULT 'pending',
  assign_method VARCHAR(16) NOT NULL DEFAULT 'manual',
  assigned_by VARCHAR(32) NULL,
  assigned_at VARCHAR(32) NOT NULL,
  claimed_at  VARCHAR(32) NULL,
  replaced_at VARCHAR(32) NULL,
  replaced_by VARCHAR(32) NULL,
  replace_reason VARCHAR(500) NULL,
  active_key  VARCHAR(80) NULL UNIQUE,
  request_id  VARCHAR(64) NULL UNIQUE,
  CONSTRAINT fk_task_batch FOREIGN KEY (batch_id) REFERENCES batch(id) ON DELETE CASCADE,
  CONSTRAINT fk_task_proj FOREIGN KEY (project_id) REFERENCES project(id) ON DELETE CASCADE,
  CONSTRAINT fk_task_group FOREIGN KEY (group_id) REFERENCES review_group(id),
  CONSTRAINT fk_task_expert FOREIGN KEY (expert_id) REFERENCES account(id) ON DELETE CASCADE,
  CONSTRAINT fk_task_assigner FOREIGN KEY (assigned_by) REFERENCES account(id),
  CONSTRAINT ck_task_status CHECK (status IN ('pending','in_progress','submitted','needs_recheck','resubmitted','replaced')),
  CONSTRAINT ck_task_method CHECK (assign_method IN ('auto','manual','claim'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_task_expert ON assign_task(expert_id, status);
CREATE INDEX idx_task_batch ON assign_task(batch_id, status);
CREATE INDEX idx_task_group ON assign_task(group_id, status);
-- 与 SQLite 侧同步：成果列表按项目数有效任务是逐行关联子查询，没有这条索引就是全表扫
CREATE INDEX idx_task_project ON assign_task(project_id, active_key);

CREATE TABLE IF NOT EXISTS avoid_check_log (
  id         VARCHAR(32) PRIMARY KEY,
  batch_id   VARCHAR(32) NOT NULL,
  project_id VARCHAR(32) NOT NULL,
  expert_id  VARCHAR(32) NOT NULL,
  passed     TINYINT   NOT NULL,                         -- 注意：1=命中回避、0=通过校验（历史命名与取值相反；接口层已改以 conflict 字段对外暴露）
  reasons    TEXT NOT NULL,
  checked_at VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_avoid_proj ON avoid_check_log(project_id, expert_id);
CREATE INDEX idx_avoid_batch ON avoid_check_log(batch_id);

-- 定时提醒计划：一条内置「截止前 N 小时」（kind='default'，随届次时间自动对齐）+ 任意条自定义时间点。
-- sent_at 既是幂等标记也是多实例抢占锁；default 行 id 固定 default:<batch_id>，天然唯一。
CREATE TABLE IF NOT EXISTS reminder_plan (
  id         VARCHAR(64) PRIMARY KEY,
  batch_id   VARCHAR(32) NOT NULL,
  kind       VARCHAR(16) NOT NULL DEFAULT 'custom'  COMMENT 'default 内置截止前提醒 / custom 管理员自定时间点',
  at_time    VARCHAR(32) NOT NULL                   COMMENT '本地时间串，到点即发（与 review_end 同一套口径）',
  label      VARCHAR(100) NULL                      COMMENT '管理员自己写的说明，如「第二轮催办」',
  enabled    TINYINT NOT NULL DEFAULT 1,
  sent_at    VARCHAR(32) NULL                       COMMENT '非空＝本轮已发过（幂等锁）',
  sent_to    INT NOT NULL DEFAULT 0                 COMMENT '实发人数；0 且已发＝到点时没人需要催',
  note       VARCHAR(300) NULL                      COMMENT '本轮结果说明（无人可发 / 短信通道未配置 等）',
  created_at VARCHAR(32) NOT NULL,
  created_by VARCHAR(32) NULL,
  KEY idx_plan_due (enabled, sent_at, at_time),
  CONSTRAINT fk_plan_batch FOREIGN KEY (batch_id) REFERENCES batch(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 派发缺口：命中回避而被跳过的「专家 × 成果」的后续处理清单（与 SQLite 侧同口径）。
-- 唯一键 (batch_id, project_id, expert_id) 让反复派发不堆重复待办；补派成功置 resolved 而不删行。
CREATE TABLE IF NOT EXISTS assign_gap (
  id           VARCHAR(32) PRIMARY KEY,
  batch_id     VARCHAR(32) NOT NULL,
  group_id     VARCHAR(32) NULL,
  project_id   VARCHAR(32) NOT NULL,
  expert_id    VARCHAR(32) NOT NULL,
  reason       VARCHAR(500) NOT NULL                 COMMENT '中文原因（来自回避校验）',
  status       VARCHAR(16) NOT NULL DEFAULT 'pending' COMMENT 'pending 待处理 / accepted 已接受不补派 / resolved 已补派',
  created_at   VARCHAR(32) NOT NULL,
  accepted_at  VARCHAR(32) NULL                      COMMENT '管理员确认不补派的时刻',
  accepted_by  VARCHAR(32) NULL,
  accept_note  VARCHAR(500) NULL                     COMMENT '不补派的原因，必填',
  resolved_at  VARCHAR(32) NULL                      COMMENT '后来补派成功的时刻',
  UNIQUE KEY uq_gap_pair (batch_id, project_id, expert_id),
  KEY idx_gap_batch (batch_id, status),
  CONSTRAINT fk_gap_batch   FOREIGN KEY (batch_id)   REFERENCES batch(id) ON DELETE CASCADE,
  CONSTRAINT fk_gap_group   FOREIGN KEY (group_id)   REFERENCES review_group(id) ON DELETE CASCADE,
  CONSTRAINT fk_gap_project FOREIGN KEY (project_id) REFERENCES project(id) ON DELETE CASCADE,
  CONSTRAINT fk_gap_expert  FOREIGN KEY (expert_id)  REFERENCES account(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 8. 评分 ------------------------------------------------------
CREATE TABLE IF NOT EXISTS review_sheet (
  id            VARCHAR(32) PRIMARY KEY,
  task_id       VARCHAR(32) NOT NULL UNIQUE,
  batch_id      VARCHAR(32) NOT NULL,
  project_id    VARCHAR(32) NOT NULL,
  expert_id     VARCHAR(32) NOT NULL,
  template_id   VARCHAR(32) NOT NULL,
  draft_json    LONGTEXT NOT NULL,
  cur_sub_id    VARCHAR(32) NULL,
  submit_count  INT NOT NULL DEFAULT 0,
  last_saved_at VARCHAR(32) NULL,
  submitted_at  VARCHAR(32) NULL,
  withdrawn_at  VARCHAR(32) NULL,
  updated_at    VARCHAR(32) NOT NULL,
  request_id    VARCHAR(64) NULL UNIQUE,
  CONSTRAINT fk_sheet_task FOREIGN KEY (task_id) REFERENCES assign_task(id) ON DELETE CASCADE,
  CONSTRAINT fk_sheet_proj FOREIGN KEY (project_id) REFERENCES project(id) ON DELETE CASCADE,
  CONSTRAINT fk_sheet_expert FOREIGN KEY (expert_id) REFERENCES account(id) ON DELETE CASCADE,
  CONSTRAINT fk_sheet_tpl FOREIGN KEY (template_id) REFERENCES score_template(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_sheet_expert ON review_sheet(expert_id, batch_id);
CREATE INDEX idx_sheet_project ON review_sheet(project_id);
CREATE INDEX idx_sheet_template ON review_sheet(template_id);

CREATE TABLE IF NOT EXISTS review_submission (
  id            VARCHAR(32) PRIMARY KEY,
  sheet_id      VARCHAR(32) NOT NULL,
  task_id       VARCHAR(32) NOT NULL,
  project_id    VARCHAR(32) NOT NULL,
  expert_id     VARCHAR(32) NOT NULL,
  batch_id      VARCHAR(32) NOT NULL,
  ver_no        INT NOT NULL,
  total_score   DECIMAL(10,2) NULL,
  overall_opinion LONGTEXT NOT NULL,
  overall_grade VARCHAR(50) NULL,
  ver_set_json  TEXT NOT NULL,
  status        VARCHAR(16) NOT NULL DEFAULT 'current',
  current_key   VARCHAR(64) NULL UNIQUE,
  origin        VARCHAR(16) NOT NULL DEFAULT 'initial',
  submitted_at  VARCHAR(32) NOT NULL,
  deadline_at_submit VARCHAR(32) NULL,
  invalidated_at VARCHAR(32) NULL,
  note          VARCHAR(500) NULL,
  UNIQUE KEY uk_sub (sheet_id, ver_no),
  CONSTRAINT fk_sub_sheet FOREIGN KEY (sheet_id) REFERENCES review_sheet(id) ON DELETE CASCADE,
  CONSTRAINT ck_sub_status CHECK (status IN ('current','history','withdrawn')),
  CONSTRAINT ck_sub_origin CHECK (origin IN ('initial','revise','recheck'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_sub_proj ON review_submission(project_id, status);
CREATE INDEX idx_sub_batch ON review_submission(batch_id, status);

CREATE TABLE IF NOT EXISTS review_item (
  id             VARCHAR(32) PRIMARY KEY,
  submission_id  VARCHAR(32) NOT NULL,
  indicator_id   VARCHAR(32) NOT NULL,
  indicator_code VARCHAR(32) NOT NULL,
  indicator_name VARCHAR(100) NOT NULL,
  score          DECIMAL(10,2) NULL,
  max_score      DECIMAL(10,2) NULL,
  comment        TEXT NOT NULL,
  sort           INT NOT NULL DEFAULT 0,
  UNIQUE KEY uk_item (submission_id, indicator_id),
  CONSTRAINT fk_item_sub FOREIGN KEY (submission_id) REFERENCES review_submission(id) ON DELETE CASCADE,
  CONSTRAINT fk_item_ind FOREIGN KEY (indicator_id) REFERENCES score_indicator(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS review_revision (
  id         VARCHAR(32) PRIMARY KEY,
  sheet_id   VARCHAR(32) NOT NULL,
  from_ver   INT NOT NULL,
  to_ver     INT NOT NULL,
  old_total  DECIMAL(10,2) NULL,
  new_total  DECIMAL(10,2) NULL,
  reason     VARCHAR(500) NULL,
  acted_by   VARCHAR(32) NOT NULL,
  acted_at   VARCHAR(32) NOT NULL,
  CONSTRAINT fk_rev_sheet FOREIGN KEY (sheet_id) REFERENCES review_sheet(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 9. 汇总快照 --------------------------------------------------
CREATE TABLE IF NOT EXISTS summary_snapshot (
  id          VARCHAR(32) PRIMARY KEY,
  batch_id    VARCHAR(32) NOT NULL,
  group_id    VARCHAR(32) NULL,
  seq_no      INT NOT NULL,
  strategy    VARCHAR(16) NOT NULL DEFAULT 'plain_avg',
  drop_high   INT NOT NULL DEFAULT 0,
  drop_low    INT NOT NULL DEFAULT 0,
  missing_policy VARCHAR(16) NOT NULL DEFAULT 'exclude',
  overdue_policy VARCHAR(16) NOT NULL DEFAULT 'exclude',
  locked      TINYINT NOT NULL DEFAULT 0,
  locked_at   VARCHAR(32) NULL,
  row_count   INT NOT NULL DEFAULT 0,
  template_id VARCHAR(32) NULL,                    -- 生成时的评分表模板（口径漂移提示按它对比）
  template_total INT NULL,                          -- 生成时的模板满分：120→100 这类变化必须能被看见
  calc_by     VARCHAR(32) NULL,
  calc_at     VARCHAR(32) NOT NULL,
  request_id  VARCHAR(64) NULL UNIQUE,
  UNIQUE KEY uk_snap (batch_id, group_id, seq_no),
  CONSTRAINT fk_snap_batch FOREIGN KEY (batch_id) REFERENCES batch(id) ON DELETE CASCADE,
  CONSTRAINT fk_snap_calcby FOREIGN KEY (calc_by) REFERENCES account(id),
  CONSTRAINT ck_snap_strategy CHECK (strategy IN ('plain_avg','drop_high_low')),
  CONSTRAINT ck_snap_missing CHECK (missing_policy IN ('exclude','zero','abort')),
  CONSTRAINT ck_snap_overdue CHECK (overdue_policy IN ('exclude','include','abort'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS summary_row (
  id          VARCHAR(32) PRIMARY KEY,
  snapshot_id VARCHAR(32) NOT NULL,
  project_id  VARCHAR(32) NOT NULL,
  rank_no     INT NULL,
  avg_total   DECIMAL(10,2) NULL,
  band        VARCHAR(50) NULL,
  expert_count INT NOT NULL DEFAULT 0,
  used_count   INT NOT NULL DEFAULT 0,
  detail_json LONGTEXT NOT NULL,
  UNIQUE KEY uk_srow (snapshot_id, project_id),
  CONSTRAINT fk_srow_snap FOREIGN KEY (snapshot_id) REFERENCES summary_snapshot(id) ON DELETE CASCADE,
  CONSTRAINT fk_srow_proj FOREIGN KEY (project_id) REFERENCES project(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_srow_rank ON summary_row(snapshot_id, rank_no);

-- 10. 催办 / 11. 留痕 ------------------------------------------
CREATE TABLE IF NOT EXISTS reminder (
  id         VARCHAR(32) PRIMARY KEY,
  batch_id   VARCHAR(32) NOT NULL,
  expert_id  VARCHAR(32) NOT NULL,
  channel    VARCHAR(16) NOT NULL DEFAULT 'site',
  content    VARCHAR(1000) NOT NULL,
  sent_by    VARCHAR(32) NULL,
  sent_at    VARCHAR(32) NOT NULL,
  read_at    VARCHAR(32) NULL,
  CONSTRAINT fk_rem_expert FOREIGN KEY (expert_id) REFERENCES account(id) ON DELETE CASCADE,
  CONSTRAINT fk_rem_sender FOREIGN KEY (sent_by) REFERENCES account(id),
  CONSTRAINT ck_rem_channel CHECK (channel IN ('site','email','sms'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_rem_expert ON reminder(expert_id, sent_at);
CREATE INDEX idx_rem_batch ON reminder(batch_id);

CREATE TABLE IF NOT EXISTS audit_log (
  id         VARCHAR(32) PRIMARY KEY,
  batch_id   VARCHAR(32) NULL,
  actor_id   VARCHAR(32) NULL,
  actor_role VARCHAR(16) NULL,
  action     VARCHAR(64) NOT NULL,
  object_type VARCHAR(32) NOT NULL,
  object_id  VARCHAR(32) NULL,
  object_label VARCHAR(300) NULL,
  detail_json TEXT NOT NULL,
  ip         VARCHAR(64) NULL,
  created_at VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_audit_proj ON audit_log(object_type, object_id, created_at);
CREATE INDEX idx_audit_actor ON audit_log(actor_id, created_at);
CREATE INDEX idx_audit_batch ON audit_log(batch_id, created_at);
CREATE INDEX idx_audit_time ON audit_log(created_at);

-- 12. 成果分类字典：不建表（同 SQLite 侧说明）——14 类只在 server/services/states.mjs 定义一份，
--     经 GET /api/meta/domain 下发，类别名称按代码现算。
-- 13. 幂等
CREATE TABLE IF NOT EXISTS idempotency_key (
  request_id  VARCHAR(64) PRIMARY KEY,
  scope       VARCHAR(64) NOT NULL,
  result_json LONGTEXT NOT NULL,
  created_at  VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_idem_time ON idempotency_key(created_at);

-- -------------------------------------------------------------
-- 14. 大文件分片上传会话（分片走对象存储分块上传，状态跨实例可见，可断点续传）
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS upload_session (
  id            VARCHAR(64) PRIMARY KEY,
  batch_id      VARCHAR(64) NOT NULL,
  created_by    VARCHAR(64),
  mode          VARCHAR(32) NOT NULL,
  file_name     VARCHAR(255),
  size_bytes    BIGINT NOT NULL,
  sha256        VARCHAR(64),
  chunk_size    INT NOT NULL,
  chunk_total   INT NOT NULL,
  upload_id     VARCHAR(255),
  package_key   VARCHAR(255),
  status        VARCHAR(32) NOT NULL,
  received_json LONGTEXT,
  error         VARCHAR(500),
  created_at    VARCHAR(32) NOT NULL,
  updated_at    VARCHAR(32),
  expires_at    VARCHAR(32),
  KEY idx_upload_batch (batch_id, status),
  KEY idx_upload_expire (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- -------------------------------------------------------------
-- 15. 导入作业（分批推进、逐条幂等、可续跑可重试）
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS import_job (
  id            VARCHAR(64) PRIMARY KEY,
  batch_id      VARCHAR(64) NOT NULL,
  upload_id     VARCHAR(64),
  mode          VARCHAR(32) NOT NULL,
  status        VARCHAR(32) NOT NULL,
  file_name     VARCHAR(255),
  package_key   VARCHAR(255),
  package_bytes BIGINT NOT NULL DEFAULT 0,
  total_items   INT NOT NULL DEFAULT 0,
  done_items    INT NOT NULL DEFAULT 0,
  failed_items  INT NOT NULL DEFAULT 0,
  stats_json    LONGTEXT,
  note          VARCHAR(500),
  error         VARCHAR(500),
  created_by    VARCHAR(64),
  created_at    VARCHAR(32) NOT NULL,
  updated_at    VARCHAR(32),
  finished_at   VARCHAR(32),
  KEY idx_job_batch (batch_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS import_job_item (
  id            VARCHAR(64) PRIMARY KEY,
  job_id        VARCHAR(64) NOT NULL,
  ordinal       INT NOT NULL,
  project_id    VARCHAR(64),
  recommend_seq INT,
  title         VARCHAR(255),
  folder        VARCHAR(255),
  kind          VARCHAR(32),
  file_path     VARCHAR(500),
  file_name     VARCHAR(255),
  size_bytes    BIGINT,
  action        VARCHAR(32)   COMMENT '本次要动什么：initial|replace(同名覆盖,不记历史)|unchanged|kept(评审已开始不改动)|skip|new_version(旧作业口径)',
  status        VARCHAR(32) NOT NULL COMMENT 'pending|doing|done|replaced|unchanged|kept|declined(未确认覆盖)|skipped|failed|cancelled',
  sha256        VARCHAR(64),
  version_id    VARCHAR(64),
  ver_no        INT,
  attempts      INT NOT NULL DEFAULT 0,
  error         VARCHAR(500),
  updated_at    VARCHAR(32),
  KEY idx_item_job (job_id, ordinal)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- -------------------------------------------------------------
-- 16. 数据迁移记账（一次性数据升级只跑一遍，跑过就登记）
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS schema_migration (
  id         VARCHAR(64) PRIMARY KEY,
  title      VARCHAR(200),
  applied_at VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- -------------------------------------------------------------
-- 17. 备份计划（系统级、与届次无关；界面读接口，不在前端抄默认值）
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS backup_plan (
  id                VARCHAR(16) PRIMARY KEY,
  enabled           TINYINT  NOT NULL DEFAULT 1,
  at_time           VARCHAR(8)  NOT NULL DEFAULT '03:30'  COMMENT '每天触发的本地时刻 HH:mm',
  keep              INT      NOT NULL DEFAULT 3           COMMENT '保留最近 N 份成功备份（与 config.backup.keep 同默认）',
  include_materials TINYINT  NOT NULL DEFAULT 1,
  updated_at        VARCHAR(32),
  updated_by        VARCHAR(64)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- -------------------------------------------------------------
-- 18. 备份记录（一份备份 = 备份仓里一个前缀：数据库快照 + 可选材料 + 清单）
--     day_key 只有定时备份写，靠唯一索引让多实例同一天只落一份；手动备份为 NULL 不受限。
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS backup_record (
  id              VARCHAR(64) PRIMARY KEY,
  kind            VARCHAR(16) NOT NULL  COMMENT 'manual|scheduled|pre_restore(回退前快照)',
  scope           VARCHAR(16) NOT NULL  COMMENT 'data(仅库)|full(库+材料)',
  status          VARCHAR(16) NOT NULL  COMMENT 'running|success|failed|deleted',
  store           VARCHAR(16) NOT NULL  COMMENT 'fs|object（备份仓形态）',
  prefix          VARCHAR(255) NOT NULL COMMENT '备份仓内键前缀 backups/<id>/',
  db_driver       VARCHAR(16) NOT NULL  COMMENT 'sqlite|mysql（决定能否一键回退）',
  storage_driver  VARCHAR(16)           COMMENT 'local|cloudbase（材料来源）',
  db_file         VARCHAR(255)          COMMENT '数据库快照在备份仓内的键',
  db_bytes        BIGINT  NOT NULL DEFAULT 0,
  db_sha256       VARCHAR(64),
  material_count  INT     NOT NULL DEFAULT 0,
  material_bytes  BIGINT  NOT NULL DEFAULT 0,
  total_bytes     BIGINT  NOT NULL DEFAULT 0,
  counts_json     LONGTEXT              COMMENT '备份时各表行数，回退前后对账用',
  manifest_json   LONGTEXT              COMMENT '逐文件 key/size/sha256，完整性校验的基准',
  verify_status   VARCHAR(16) NOT NULL DEFAULT 'unverified' COMMENT 'unverified|ok|bad',
  verify_at       VARCHAR(32),
  verify_message  VARCHAR(500),
  pinned          TINYINT NOT NULL DEFAULT 0 COMMENT '固定份：保留策略不得自动清理',
  note            VARCHAR(500),
  error           VARCHAR(500),
  run_host        VARCHAR(64)           COMMENT '跑这份备份的实例身份（开机收台只回收自己的或心跳超龄的）',
  heartbeat_at    VARCHAR(32)           COMMENT '备份进行中的心跳时刻，超过 BACKUP_LEASE_SECONDS 视为孤儿',
  seq_no          INT NOT NULL DEFAULT 0 COMMENT '入库顺序号：created_at 只到秒，同秒连打时"最近 keep 份"要靠它定先后',
  day_key         VARCHAR(16),
  created_by      VARCHAR(64),
  created_at      VARCHAR(32) NOT NULL,
  updated_at      VARCHAR(32),
  finished_at     VARCHAR(32),
  UNIQUE KEY uq_backup_day (day_key),
  KEY idx_backup_time (status, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- -------------------------------------------------------------
-- 19. 回退作业（能回答"现在到哪一步、失败了有没有退回去"）
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS restore_job (
  id              VARCHAR(64) PRIMARY KEY,
  backup_id       VARCHAR(64) NOT NULL,
  pre_restore_id  VARCHAR(64),
  status          VARCHAR(24) NOT NULL COMMENT 'pending|applying_db|applying_materials|verifying|rolled_back|done|failed',
  store           VARCHAR(16) NOT NULL,
  rolled_back     TINYINT NOT NULL DEFAULT 0,
  message         VARCHAR(500),
  error           VARCHAR(500),
  created_by      VARCHAR(64),
  created_at      VARCHAR(32) NOT NULL,
  updated_at      VARCHAR(32),
  finished_at     VARCHAR(32),
  KEY idx_restore_time (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

