# Orca Pstack Panel 契约（Orca + pstack）

本仓任务默认自动走 Orca+pstack（除非 `[Explore]` 或豁免）。

- **主检出协调者**只读 `main`，读 [orca-coordinator.md](~/.agents/playbooks/orca-coordinator.md) 和 [pstack-models.md](~/.agents/pstack-models.md)，用 `orca-kit dispatch --repo . --kind <kind> --tier <L1|L2|L3|explore>` 派工。
- **子 Worktree Worker** 只读 [orca-worker.md](~/.agents/playbooks/orca-worker.md)，按 Kickoff 交付。`[Explore]` 禁止 push、开 PR、改主分支。

提交后按 [verify 技能](.agents/skills/verify/SKILL.md) 验单，工作树初始化用 `bash scripts/wt-bootstrap.sh`。

- Doctor `orca-kit verify --check-name doctor -- bash scripts/verify.sh`
- UI Drive `orca-kit verify --check-name drive -- node scripts/verify-drive.mjs`

运行 `orca-kit review start` 后立即结束本轮，禁止提前发 `worker_done`。终审回报唤醒后运行 `orca-kit review verify`，按 Worker 剧本执行 `orca-kit pr-check` 并用 `orca-kit watch-pr` 交棒。

用 `/pstack-correct`，禁止 `git reset --hard`。PR 正文去除宿主路径、凭据和内部会话标识。
