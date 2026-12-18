# Orca Pstack Panel 契约（Orca + pstack）

## 默认启用
本仓任务**默认自动走 Orca+pstack**（无需再提，除非 `[Explore]`/豁免）：先读 [模型表](~/.agents/pstack-models.md) 与 [交付剧本](~/.agents/playbooks/orca-delivery.md) 定级，再读 Spec/代码。

## Orca 隔离与闭环
- **`main` 只读**：主检出 `main` 只读；Gate 1 后统一经 `orca-kit dispatch --repo . --kind <kind> --title "<简洁中文标题>" [--issue <N>] --spec-file <f>` 建中文 Run、按模型表路由并关联 Issue（禁手拼绕过拆片门禁）。
- **内联 Gate 1 / Explore**：Worktree 交付即内联 Spec+Gate 1；`[Explore]` 禁 `push`/PR/改 `main`。
1. **架构定级**：`poteto-mode`+`/pstack-architect`；计费/鉴权/迁移/状态机/跨层 API=`L3`（`/pstack-blast-radius`、`.audit/<slug>.tsv`、`/pstack-statechart`），余 `L1/L2`。
2. **CI/Day-1**：缺测试 CI 补 `.github/workflows/ci.yml`；首个用户入口且无 `.agents/skills/verify*` 跑 `/pstack-create-verification-skill`+`orca-kit verify-map`。
3. **净改验单**：`/pstack-deslop`+`/pstack-no-comments` → commit → `orca-kit verify -- <cmd>` 签发 `.audit/verify-receipt.json`（禁手写）。
4. **异构互审**：`orca-kit review start --repo . --author <self> --tier <L1|L2|L3> [--issue <N>|--spec <f>]` → `orca-kit review verify --repo .`（`L2/L3` 必填 `--issue`/`--spec`；`FAIL`/改 `HEAD` 须重验审）。
5. **Gate 2 交棒**：`orca-kit pr-check --pr-body <f> --frozen-manifest .audit/verify-receipt.json --cross-review-receipt .audit/cross-review-receipt.json --head <HEAD> --require-manifest --require-pass --require-cross-review` → `git push`+`gh pr create` → `orca worktree set --worktree active [--issue N] --pr <PR> --workspace-status in-review` → `orca-kit watch-pr <owner/repo#PR>` → 静默结束（禁轮询）。

## 底线与命令
- `/pstack-correct`（代码/lint/测试先于文档）；禁 `git reset --hard`；如实标 `PASS/FAIL/BLOCKED/NOT_RUN`；PR 禁 `/Users/...` 路径。
- `bash scripts/wt-bootstrap.sh`、`orca-kit verify-map`、`orca-kit pr-check --self-test`、`.agents/skills/verify/SKILL.md`。
