# 教学成果奖网络评审系统（Teaching Award Review）

一套面向高校教学成果奖评审环节的**自托管 Web 评审平台**。管理员导入成果与申报材料、分组派发、监控进度、汇总出表；专家在截止时间前独立打分、提交与撤回；全过程留痕可审计。

单机可跑：Node.js + SQLite + 本地材料盘，不需要外部数据库、不需要对象存储、不需要构建工具。

> **开源版本说明**
> 本仓库是脱敏后的通用版本：示例数据中的院校名称统一替换为「某某大学」，校徽替换为测试用占位图，官方申报书模板已移除。
> 与上游内部版本的差异见 [CHANGELOG.md](CHANGELOG.md) 与 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## 功能特性

**管理员端**

- 届次（评审批次）管理：评审起止时间、截止时间、分组窗口、状态流转
- 成果导入：Excel 汇总表导入、材料包（ZIP）导入、只导材料、大包分片续传与分批作业
- 材料管理：内容寻址存储、版本链、同名覆盖留痕、预览票据绑定账号与版本（不提供下载路由）
- 专家与分组：专家库、回避单位校验、评委名单、按组派发与撤回、派发前就绪校验
- 评分与汇总：整体评分 / 指标评分 / 定性量规；均分、去极值、投票、推荐、共识等汇总策略
- 导出：汇总表、明细表、评审结果留档
- 运维：审计日志、数据库备份与恢复（含材料全量备份）、健康检查、维护闸

**专家端**

- 待评列表、任务截止提醒、逾期标识
- 材料同屏对比（PDF 预览）、汇总表连续打分
- 草稿、便签、提交与撤回；截止后一律拒绝写入
- 浏览器端材料缓存，按「查看人 + 版本 + 内容指纹」隔离，切走再切回不重下

**工程侧**

- 零构建前端（原生 ES Modules），无前端依赖、无 CDN 外链
- 请求号幂等（`X-Request-Id`）、写串行队列、事务与 CAS
- 压缩炸弹与 zip-slip 防护、文件头校验（不看后缀）、响应安全头
- 自带回归套件（冒烟 / 全流程 / 健壮性 / 导入 / 并发 / 风格体检）

## 技术栈

| 层 | 选型 |
| --- | --- |
| 运行时 | Node.js（以 `package.json` 的 `engines` 为准，见「常见问题」） |
| 服务端 | Express 4 + 原生 ESM，无构建步骤 |
| 数据库 | `node:sqlite`（WAL、写队列） |
| 材料存储 | 本地内容寻址目录 `storage/`；可选对象存储（需自行安装 SDK） |
| 前端 | 原生 ES Modules + 手写组件，零打包、零框架 |
| 文档处理 | SheetJS（xlsx）、PDF.js（预览）、qpdf（可选线性化） |
| 部署 | systemd + Nginx 反代，HTTPS |

## 目录结构

```
server/            服务端
  index.mjs        进程入口
  app.mjs          中间件、路由挂载、静态资源
  config.mjs       环境变量与默认值（唯一配置入口）
  modules/         路由层：参数校验、授权、响应装配
  services/        业务层：状态机、导入、分组、评分、汇总、备份
  db/              建表、迁移、种子
  lib/             通用设施：错误、审计、存储、压缩包、版本
web/               前端（零构建）
  js/views/        页面级视图
  js/flows/        跨页导入向导
  js/ui.js         通用组件与交互
  js/domain.js     界面词表与状态边兜底
  vendor/pdfjs/    PDF.js 运行时分发（Apache-2.0，见该目录 LICENSE）
db/                建表 SQL
scripts/           验收、预检、生成模板与压测
docs/              业务、设计、接口、运行、开发文档
deploy/            systemd / Nginx 样例与装机步骤
templates/         Excel 导入模板
```

## 快速开始

环境依赖：Node.js（版本要求见 `package.json` 的 `engines`）、npm。可选 `qpdf`（不装则跳过 PDF 线性化）。

```bash
npm ci                 # 安装依赖
npm run setup          # 建库 + 写演示数据（仅本地开发，会重置本机数据库）
npm start              # 默认 http://127.0.0.1:8787
```

- 管理员账号：`admin`
- 初始口令：优先取 `.env` 的 `ADMIN_INIT_PASSWORD`；本机未配置时用出厂口令（见 `server/db/bootstrap.mjs`），**生产环境必须显式配置**
- 演示专家账号：见 [docs/本地测试账号及密码.txt](docs/本地测试账号及密码.txt)（仅演示环境使用）

数据库初始化细节、环境变量逐个说明、生产部署与备份恢复见 [docs/04-运行与部署.md](docs/04-运行与部署.md)。

## 配置

所有配置集中在 `server/config.mjs`，通过环境变量覆盖；完整示例见 [.env.example](.env.example)（每个键都带中文注释与默认值出处）。

首次部署至少配置三项：

```bash
AUTH_SECRET=<32位以上随机串>          # 会话与预览票据的签名密钥，为空则拒绝启动
ADMIN_INIT_PASSWORD=<管理员初始口令>   # 生产环境必填
PUBLIC_BASE_URL=https://<你的域名>     # 生产环境需 https，否则拒绝启动
```

## 部署

```bash
deploy/taar-review.service     # systemd 单元（含沙箱写白名单）
deploy/taar-nginx.conf         # 反代、安全头、上传体积、健康检查
deploy/装机步骤.md              # 从裸机到上线的完整步骤与排障
```

要点：`NODE_ENV=production`、`TRUST_PROXY=loopback`、HTTPS 对外地址、`storage` 与 `data` 挂稳定磁盘。

## 截图

> 占位：仓库未附带界面截图。用演示数据（`npm run setup`）启动后可直接观察登录页、待评列表、评审工作台、汇总打分与导出页。
> 如需图文手册，请在脱敏环境自行截图（上游内部版附带的手册含单位标识，未纳入本仓库）。

## 文档地图

| 文档 | 内容 |
| --- | --- |
| [01-业务与规则](docs/01-业务与规则.md) | 角色、流程、状态机、导入/分组/材料/评审/汇总规则 |
| [02-系统设计](docs/02-系统设计.md) | 架构、模块职责、数据模型、关键判据与事务边界 |
| [03-接口清单](docs/03-接口清单.md) | 统一约定、各域接口、导入字段契约、错误码 |
| [04-运行与部署](docs/04-运行与部署.md) | 本地运行、演示数据、部署、环境变量、备份恢复、排障 |
| [05-开发与质量](docs/05-开发与质量.md) | 分层约定、改库流程、发布、测试与静态体检、禁止项 |

`docs/archive/` 为历史需求与评审记录，仅作追溯，其中表述可能已过时（例如 RAR 材料包支持已在本版本移除）。

## 测试

```bash
npm run test:smoke     # 端到端冒烟（建届次→导入→派发→评审→汇总→删除）
npm run test:flow      # 全流程验收
npm run test:package   # 材料包导入验收
npm run test:robust    # 健壮性与边界（安全头、文件头、越权、截止闸）
npm run test:lint      # 静态：未使用导入 / 未导入调用 / 常量出处
npm run test:arch      # 架构边界与模块依赖
npm run test:all       # 前置自检 + 全量回归套件
```

测试打影子副本（`VACUUM INTO` 的库 + 复制的材料目录），不触碰演示库。运行前需 `npm run setup` 并启动服务。

## 常见问题

**Q：启动报「不在官方修复线 / 生产环境拒绝启动」？**
按 `package.json` 的 `engines` 升级 Node.js。该范围来自 `node:sqlite` 的安全修复线；低于该线只允许本地开发（`NODE_ENV=local`）验证。

**Q：能导入 RAR 材料包吗？**
不能。本开源版本移除了 RAR 解压链路（其 WASM 组件许可与 MIT 不同）。请先转成 `.zip`：右键「压缩为 ZIP」，或 `zip -r 材料包.zip 目录/`。单个 `.rar` 仍可作为**材料附件**上传（只保存、不解压）。

**Q：`npm run setup` 把数据库清空了？**
该命令就是「重置本机库 + 写演示数据」，只用于开发环境。生产用 `db:migrate`，不要用 `setup`。

**Q：材料存到哪？可以换到对象存储吗？**
默认本地 `storage/`（内容寻址）。对象存储为可选分支，需自行 `npm install` 对应 SDK 并设 `STORAGE_DRIVER`，见文档 04。

**Q：多位专家同时提交会不会写坏数据？**
不会。写请求走串行队列 + 事务 + CAS，且前端每个写请求带 `X-Request-Id`，重复提交返回首次结果。

**Q：没有短信通道能催办吗？**
可以。站内催办与名单导出始终可用；短信为可选通道（公有云 SMS API），未配置时自动降级。

## 已知边界

- 材料包**仅支持 ZIP**（按文件头识别，不看后缀）；`.7z`、`.rar`、自解压 EXE 不支持；
- 单实例部署；SQLite 写串行，容量按 120 项成果 / 20 位专家设计；
- 短信催办为可选通道，未配置时只保留站内催办与名单导出；
- MySQL 分支保留但未纳入日常回归；生产默认 SQLite；
- 对象存储分支需自行安装 SDK，仓库默认不装。

## 开源与许可

- 许可证：[MIT](LICENSE)
- 第三方组件与许可：[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)
- 贡献指南：[CONTRIBUTING.md](CONTRIBUTING.md)
- 本仓库示例数据、院校名称、图示均为占位内容，不含真实单位信息或个人信息。

MIT License，见 [LICENSE](LICENSE)。
