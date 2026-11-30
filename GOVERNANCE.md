# Governance

How decisions are made in Muvka, who can approve and merge changes, and what a pull request has to satisfy
before it is merged. The day-to-day contributor steps are in [CONTRIBUTING.md](CONTRIBUTING.md); this
document is the authority on **roles, review and approval**.

中文版见本文件后半部分。

## 1. Roles

| Role | Who | Can do |
| --- | --- | --- |
| **Contributor** | Anyone who opens an issue or pull request | Propose changes, comment, review informally |
| **Reviewer** | A contributor the maintainers have invited to review an area | Review and give a recommendation; cannot merge |
| **Maintainer** | By default, every collaborator the lead maintainer has added to the repository with write access | Review, approve, merge, triage, release |
| **Lead maintainer** | Asher (GitHub: [@xieyikui699-ai](https://github.com/xieyikui699-ai)); the repository is owned by the MarkSight account | Everything above, final decision on direction, **decides, together with the licensor named in `LICENSE`, any change to the license, the CLA or the trademark policy and any commercial license** |

**Maintainers are, by default, the lead maintainer's (Asher's) collaborators on the repository.** Adding someone as a
collaborator with write access makes them a maintainer; removing the access ends it. The lead maintainer
decides who is added, normally after a sustained record of good contributions and reviews. Collaborators with
only triage or read access are Reviewers, not maintainers. Inactive maintainers (no activity for 6 months) are
moved to emeritus. [`.github/CODEOWNERS`](.github/CODEOWNERS) says which maintainers are requested for which
paths.

## 2. How decisions are made

- **Small changes** (bug fixes, docs, translations, tests): a maintainer approves the pull request.
- **Larger or behavior-changing work** starts as an issue. Discuss the problem and the approach there; a
  maintainer labels it `accepted` when it is something the project wants. Pull requests for non-trivial work
  without an accepted issue may be closed without review.
- **Consensus first.** Maintainers try to reach agreement in the issue or pull request. If they cannot, the
  lead maintainer decides and writes down why.
- **Product direction** follows the principles in
  [docs/product-rules/core-product-principles.md](docs/product-rules/core-product-principles.md): continuity
  first, structure where it matters, human control stays central, local-first.

## 3. Pull request requirements

A pull request can be merged only when **all** of these hold:

1. **Scope and linkage.** One logical change per pull request. It links an accepted issue, unless it is a typo,
   a translation fix, a small bug fix or a dependency-free documentation change.
2. **Title.** `type: summary` in the imperative mood, where `type` is one of `feat`, `fix`, `docs`, `i18n`,
   `refactor`, `test`, `perf`, `build`, `chore`. The title becomes the squash-merge commit message.
3. **Checks run and reported.** The project does not use CI services, by policy. The author runs the checks locally and pastes the
   result in the pull request: the tests of the packages touched, `pnpm lint`, and `pnpm typecheck`.
   Behavior changes also report `TURBO_FORCE=true pnpm validate`. A maintainer re-runs the relevant checks
   before merging.
4. **Tests.** A bug fix has a test that fails without the fix; a feature has tests for each new branch of
   behavior. Do not weaken or delete an existing test to make a change pass; explain any changed expectation.
5. **UI changes** include Dark and Light screenshots and use semantic design tokens
   ([docs/design-rules/DESIGN.md](docs/design-rules/DESIGN.md)). New user-visible text exists in English,
   简体中文 and 日本語 and uses the glossary terms.
6. **Provenance.** The author states where any non-original code, prompt or text came from and under which
   license. Content copied from other projects is not accepted unless its license is compatible and it is
   recorded in [NOTICE](NOTICE). Prompts and skill files must be written for Muvka, not pasted from elsewhere.
7. **AI-assisted work is welcome and must be disclosed** in the pull request description. The author remains
   fully responsible for correctness, licensing and for having read every line.
8. **No secrets or personal data** in code, tests, fixtures, logs or screenshots.
9. **CLA.** The author has ticked the CLA box in the template (see [CLA.md](CLA.md)).
10. **Up to date and clean.** The branch is rebased on `main`, has no merge commits, and every review
    conversation is resolved.

## 4. Review and approval

- **Who reviews.** Maintainers review pull requests; the area owners in
  [`.github/CODEOWNERS`](.github/CODEOWNERS) are requested automatically. Anyone may leave comments.
- **External pull requests are reviewed by Asher.** A pull request from a fork, or from anyone who is not a
  collaborator with write access, is reviewed by the lead maintainer, Asher
  ([@xieyikui699-ai](https://github.com/xieyikui699-ai)), and **may be merged only after he has reviewed it and
  approved it**. Nobody else, including the repository owner and other maintainers, merges an external pull
  request without that approval; other maintainers may comment and recommend but their approval does not
  replace his. If Asher cannot review for more than 14 days, the repository owner may name a temporary
  reviewer in a comment on the pull request, and that comment is recorded as the approval's authority.
- **Approvals needed.**
  - Ordinary changes by collaborators: **1 maintainer approval** (external pull requests: Asher's, as above).
  - **Protected areas** need approval from the lead maintainer, and a second approval when another
    maintainer exists: license and legal files (`LICENSE`, `NOTICE`, `CLA.md`, `TRADEMARKS.md`,
    `LICENSING.md`), security-sensitive code (authentication, request security, outbound network policy,
    secrets handling, the runtime host), database schema and migrations (`packages/db`, frozen once
    committed), the credit ledger and anything that spends money, provider capability claims, this file and
    `CONTRIBUTING.md`.
  - **Dependency changes** (adding, upgrading or removing a package) need an issue first and a maintainer
    approval that names the license and the reason.
- **No self-approval.** An author never approves their own pull request. While there is only one maintainer,
  the lead maintainer's own pull requests are posted, wait **48 hours** for comments, and then are merged
  after the author re-reads the diff; protected-area changes by the lead maintainer wait **7 days**.
- **Review etiquette.** Mark comments as *blocking* or *nit*. Reviewers explain why, propose an alternative
  and are kind; authors respond to every blocking comment (fix it, or explain why not). New commits after an
  approval that change behavior need a fresh approval.
- **Response times.** Maintainers aim to give a first response within **7 days**. A pull request with no
  author activity for **30 days** after review comments is closed; it can be reopened.
- **Disagreement.** Discuss it in the pull request. If it remains unresolved, the lead maintainer decides.

## 5. Merging

- Only maintainers merge, and an external pull request is merged only after Asher's approval (section 4). The
  merge method is **squash merge**; the pull request title is the commit message and carries no tool
  attribution lines.
- Merge only after the requirements in section 3 and the approvals in section 4 are met.
- Never push directly to `main`, never force-push `main`, and never rewrite published history (see section 8).
- Merged branches are deleted. Reverts are ordinary pull requests with a link to the problem they fix.

Recommended repository settings for `main`: require a pull request, require one approving review and review
from code owners (the default owner of every path is Asher, which enforces his approval), dismiss stale approvals on new commits, require resolved conversations, require linear
history, and block force pushes and deletion.

## 6. Security and conduct

- Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md); fixes may be developed
  privately and merged before disclosure.
- All participation follows the [Code of Conduct](CODE_OF_CONDUCT.md).

## 7. Issues, triage and releases

- **Triage.** A maintainer looks at new issues within 7 days and applies a type (`bug`, `enhancement`,
  `documentation`, `i18n`, `licensing`, `question`) and, when relevant, `good first issue`, `help wanted`,
  `accepted`, `needs-info`, `duplicate` or `wontfix`. Issues waiting for the reporter (`needs-info`) are closed
  after 30 days of silence.
- **Versions.** Only maintainers change `package.json` versions, and always for all workspace packages at once
  (`node scripts/version.mjs patch|minor`). Contributors never include version bumps in pull requests.
- **Changelog.** Pull requests that change user-visible behavior add one line to `CHANGELOG.md`; maintainers
  edit it for consistency before merging.
- **Releases.** A maintainer prepares a release from an up-to-date `main`: versions and changelog agree, the
  validation in [docs/MAINTAINING.md](docs/MAINTAINING.md) is green, and the tag is annotated
  (`vMAJOR.MINOR.PATCH`). Releases are announced in the repository's Releases page.

## 8. Authorship and history

- **Authorship belongs to the author.** Maintainers never alter the author or committer name or email of
  anyone's commits, and never rewrite published history to change attribution. Each contributor chooses which
  identity (including a personal or a noreply email) appears on their commits; the contribution guide only
  recommends the noreply form.
- **Co-authors.** When a pull request is squash-merged, the GitHub squash keeps the contributor as the commit
  author. Maintainers add `Co-authored-by:` trailers for substantial additional authors, never for tools.
- **Corrections.** If a commit was authored under a wrong identity by mistake, the author may ask a maintainer
  in an issue; any change is recorded in the issue and requires the lead maintainer's approval, because it
  rewrites history that others may have cloned.

## 9. Changing these rules

Changes to this document go through the same pull request process and need the lead maintainer's approval.

---

# 治理与协作规则（中文）

本文说明 Muvka 的决策方式、谁能审批与合并，以及一个 PR 合并前必须满足什么。贡献者的日常步骤见 [CONTRIBUTING.md](CONTRIBUTING.md)，
**角色、评审与审批以本文为准**。

## 一、角色

| 角色 | 谁 | 权限 |
| --- | --- | --- |
| **贡献者** | 提 issue 或 PR 的任何人 | 提议、评论、非正式评审 |
| **评审者** | 被维护者邀请评审某个领域的贡献者 | 评审并给出建议，不能合并 |
| **维护者** | 默认是首席维护者添加到仓库、拥有写权限的协作者 | 评审、批准、合并、分流、发版 |
| **首席维护者** | Asher（GitHub：[@xieyikui699-ai](https://github.com/xieyikui699-ai)）；仓库归 MarkSight 账号所有 | 以上全部，对方向有最终决定权，**只有该角色能修改许可证、CLA、商标政策或授予商业授权** |

**维护者默认就是首席维护者（Asher）在仓库里的协作者**：被添加为有写权限的协作者即成为维护者，移除权限即终止；由首席维护者决定增补，通常在长期稳定的贡献与评审之后。只有分流（triage）或只读权限的协作者属于评审者，不是维护者。连续 6 个月无活动的维护者转为荣誉维护者。[`CODEOWNERS`](.github/CODEOWNERS) 规定各路径请求哪些维护者评审。

## 二、如何决策

- **小改动**（修 bug、文档、翻译、测试）：一位维护者批准即可。
- **较大或改变行为的工作**先开 issue，在其中讨论问题与方案；维护者认可后打 `accepted` 标签。没有 accepted issue 的非小型 PR 可能被直接关闭。
- **先求共识**；无法达成时由首席维护者决定并写明理由。
- **产品方向**遵循 [核心产品原则](docs/product-rules/core-product-principles.md)：连贯优先、关键处结构化、人保持最终判断、本地优先。

## 三、PR 合并前必须满足

1. **范围与关联**：一个 PR 只做一件事，并关联已被接受的 issue；错别字、翻译修正、小 bug、纯文档且不引入依赖的改动除外。
2. **标题**：`type: 摘要`，祈使语气，`type` 取 `feat` / `fix` / `docs` / `i18n` / `refactor` / `test` / `perf` / `build` / `chore`；标题即 squash 合并后的提交信息。
3. **检查已运行并写明结果**：本仓库没有托管 CI，作者在本机运行并把结果贴进 PR——所涉包的测试、`pnpm lint`、`pnpm typecheck`；改变行为的 PR 还要贴 `TURBO_FORCE=true pnpm validate`。合并前维护者会重跑相关检查。
4. **测试**：修 bug 要有「没有修复就失败」的测试；新功能要覆盖每个新分支。不得为了通过而弱化或删除既有测试，期望值变化必须说明。
5. **界面改动**附 Dark / Light 截图，使用语义设计 token；新增文案需有英文、简体中文、日文三语并使用术语表。
6. **来源声明**：说明任何非原创代码、提示词或文本的来源与许可证。从其他项目复制的内容，除非许可证兼容并登记在 [NOTICE](NOTICE)，否则不接受；提示词与技能文件必须为 Muvka 自己撰写，不得照搬。
7. **欢迎使用 AI 辅助，但必须在 PR 描述里披露**；作者仍对正确性、许可证负全责，并通读每一行。
8. **不得包含密钥或个人信息**（代码、测试、夹具、日志、截图）。
9. **CLA**：已勾选模板里的协议选项（见 [CLA.md](CLA.md)）。
10. **分支整洁**：基于最新 `main` 变基，无 merge commit，所有评审对话已解决。

## 四、评审与审批

- **谁评审**：维护者评审；[`CODEOWNERS`](.github/CODEOWNERS) 中的领域负责人会被自动请求评审；任何人都可评论。
- **外部 PR 由 Asher 审核**：来自 fork、或来自没有写权限的非协作者的 PR，由首席维护者 Asher（[@xieyikui699-ai](https://github.com/xieyikui699-ai)）审核，**只有他审核并批准之后才能合并**。任何其他人（包括仓库所有者和其他维护者）都不得在没有他批准的情况下合并外部 PR；其他维护者可以评论和建议，但其批准不能替代他的批准。若 Asher 连续超过 14 天无法审核，仓库所有者可在该 PR 的评论里指定临时审核人，该评论即为批准依据。
- **所需批准**：
  - 协作者的普通改动：**1 位维护者批准**（外部 PR 按上一条由 Asher 批准）。
  - **受保护区域**需要首席维护者批准，存在其他维护者时再加 1 位批准：许可证与法务文件（`LICENSE`、`NOTICE`、`CLA.md`、`TRADEMARKS.md`、`LICENSING.md`）、
    安全相关代码（认证、请求安全、出站网络策略、密钥处理、运行时宿主）、数据库 schema 与迁移（`packages/db`，入库即冻结）、积分账本及一切会产生费用的路径、
    provider 能力声明、本文件与 `CONTRIBUTING.md`。
  - **依赖变更**（增、升、删包）须先开 issue，并由维护者在批准时写明许可证与理由。
- **不得自批**：作者不能批准自己的 PR。只有一位维护者时，首席维护者自己的 PR 需公示 **48 小时**等待评论，作者重读 diff 后合并；受保护区域的改动公示 **7 天**。
- **评审礼仪**：评论标注 *blocking*（必须处理）或 *nit*（可选）；评审者说明理由并给出替代方案；作者对每条 blocking 评论回应（修改或说明不改的原因）。批准之后改变行为的新提交需要重新批准。
- **响应时间**：维护者力争 **7 天**内首次回复；评审意见发出后作者 **30 天**无活动，PR 将被关闭，可随时重开。
- **分歧**：先在 PR 中讨论；仍无法解决时由首席维护者决定。

## 五、合并

- 只有维护者合并，外部 PR 须在 Asher 批准之后才能合并（见第四节）；方式为 **squash merge**，PR 标题即提交信息，不带任何工具署名行。
- 满足第三节与第四节后才可合并。
- 不得直推 `main`、不得 force-push `main`、不得改写已发布历史；已合并分支删除；回滚也走普通 PR 并关联问题。

`main` 的推荐仓库设置：必须经 PR、至少 1 个批准且需代码所有者评审（每个路径的默认所有者是 Asher，由此强制他的批准）、新提交使旧批准失效、必须解决所有对话、要求线性历史、禁止 force-push 与删除。

## 六、安全与行为准则

漏洞按 [SECURITY.md](SECURITY.md) 私下报告，修复可在披露前私下开发并合并；所有参与者遵守 [行为准则](CODE_OF_CONDUCT.md)。

## 七、议题分流与发版

- **分流**：维护者在 7 天内处理新 issue，打上类型标签（`bug`、`enhancement`、`documentation`、`i18n`、`licensing`、`question`），必要时加 `good first issue`、`help wanted`、`accepted`、`needs-info`、`duplicate`、`wontfix`。标 `needs-info` 的 issue 在报告者沉默 30 天后关闭。
- **版本号**：只有维护者修改 `package.json` 版本，且一次性同步所有工作区包（`node scripts/version.mjs patch|minor`）；贡献者的 PR 不带版本号改动。
- **更新日志**：改变用户可见行为的 PR 在 `CHANGELOG.md` 加一行，维护者合并前统一措辞。
- **发版**：维护者在最新 `main` 上准备发布：版本与更新日志一致，[docs/MAINTAINING.md](docs/MAINTAINING.md) 里的校验通过，打附注标签（`vMAJOR.MINOR.PATCH`），在仓库 Releases 页发布说明。

## 八、署名与历史

- **署名属于作者**：维护者不会修改任何人提交的作者或提交者姓名与邮箱，也不会为了改署名而改写已发布的历史。每位贡献者自行选择提交里出现的身份（包括个人邮箱或 noreply 邮箱），贡献指南只推荐 noreply 形式。
- **共同作者**：PR 以 squash 方式合并时，GitHub 保留贡献者为提交作者；维护者可为实质性的其他作者添加 `Co-authored-by:` 行，不为工具添加。
- **更正**：若提交误用了身份，作者可在 issue 中向维护者提出；任何更改都需记录在该 issue 并经首席维护者批准，因为这会改写他人可能已克隆的历史。

## 九、修改本规则

本文件的修改同样走 PR 流程，并需要首席维护者批准。
