# Orca Pstack Panel 契约（Orca + pstack）

本仓任务默认自动走 Orca+pstack（除非 `[Explore]` 或豁免）。

- **主检出协调者**只读 `main`，读 [orca-coordinator.md](~/.agents/playbooks/orca-coordinator.md) 和 [pstack-models.md](~/.agents/pstack-models.md)，用 `orca-kit dispatch --repo . --kind <kind> --tier <L1|L2|L3|explore>` 派工。
- **子 Worktree Worker** 只读 [orca-worker.md](~/.agents/playbooks/orca-worker.md)，按 Kickoff 交付。`[Explore]` 禁止 push、开 PR、改主分支。

提交后按 [verify 技能](.agents/skills/verify/SKILL.md) 验单，工作树初始化用 `bash scripts/wt-bootstrap.sh`。

- Doctor `orca-kit verify --check-name doctor -- bash scripts/verify.sh`
- UI Drive `orca-kit verify --check-name drive -- node scripts/verify-drive.mjs`

运行 `orca-kit review start` 后立即结束本轮，禁止提前发 `worker_done`。终审回报唤醒后运行 `orca-kit review verify`，按 Worker 剧本执行 `orca-kit pr-check` 并用 `orca-kit watch-pr` 交棒。

用 `/pstack-correct`，禁止 `git reset --hard`。PR 正文去除宿主路径、凭据和内部会话标识。

| 交付视图约束 | 回归入口 |
| --- | --- |
| 本次分工按派工与角色归属，历史记录不兜底 | `src/ui.test.ts` · Delivery assignments |
| 任务和检查栏共用选中项，包括无证据和已归档的任务 | `drive-routes.mjs` · evidence-targets、guidance |
| 单项检查按其结果和提交显示，工作树有改动只影响适用性 | `src/ui.test.ts` · Editing during verification |
| 用派工与当期回执确认显式本地基线，逐项展示验证与终审适用性 | `drive-evidence.mjs` · explicit-base |
| PR 监听、等待时长与合并记录按回执覆盖的提交描述 | `src/ui.test.ts` · PR watch scope |
| 接手只引用一次并可查看原文，复审区分当前动作和发起时间 | `drive-routes.mjs` · delivery-rework、delivery-review-2 |
| 窄屏抽屉隔离背景焦点，全宽不锁左栏 | `drive-routes.mjs` · drawer-focus |
| 项目状态栏与通知共用项目告警，通知在单项证据可靠时比较 | `src/worker.test.ts` · project alerts and notifications |
| 旧式 PR 交接须确认运行归属和各候选收件箱的最新状态，证据缺失不算解除 | `src/worker.test.ts` · project alerts check coordinator uniqueness |
| 同一交付按当次派工和当前提交判断合入、独审与后续 CI，活动窗和工作树回收不改变归属 | `src/task-coverage.test.ts` · post-report CI，`src/ui.test.ts` · delivery reception、same-tree redispatch，`drive-swarm-ui.mjs` · delivery-ci |
| 同提交的任务按本次派工已交付的同仓 PR 确认归属，计划、他项、参考和只提交 PR 的评论或报告既不认领也不排他，冲突待核 | `src/task-coverage.test.ts` · submitting work on a PR、only completed deliveries、formal PR attribution、PR claim from a loaded but unselected run，`src/worker.test.ts` · watch-pr readiness，`drive-delivery.mjs` · delivery-pr-comment、delivery-pr-ownership |
| 独审活动按当轮成员与回报核对，收报后总览和审计同步停动，并行提示只指向在执行的任务 | `src/ui.test.ts` · the current review alone，`drive-delivery.mjs` · review-frames、queue-readability |
| 续派以明确派工关系、正式回报和送审版本串起同一交付，工作树和项目待办跟随当前派工 | `src/task-coverage.test.ts` · formally reported follow-up，`src/worker.test.ts` · project decisions and delivery views，`drive-delivery.mjs` · delivery-followup |
