# AI 投资顾问（AI Investment Advisor）

一个**自托管**的 AI 投资顾问应用：先设定你的投资性格，然后由内置的 **Agent Loop** 定期从公开股市数据源挖掘信息、筛选投资标的，逐一分析财报、基本面、宏观与微观信息，最后给出**买入 / 卖出建议**并落到你的持仓账本里。

- 🐳 **Docker 一键部署**：单容器（API + 前端静态资源），可跑在 1C1G 的轻量服务器上
- 💻 **本地调试**：Windows / macOS / Linux 一条脚本启动，无需 Docker、无需 Python
- 🤖 **真 Agent，不是套壳提示词**：多轮工具调用循环（搜索、抓网页、取行情、查财报、写库），带步骤时间线、轮次与 token 统计
- 🔓 **零 Key 数据源开箱可用**：东方财富 / 腾讯行情 / 天天基金 / Bing，全部为公开接口；也可在设置里换成 Tushare、Finnhub、Alpha Vantage、Tavily 等需 Key 的源
- 🔐 **数据自己拿着**：SQLite 单文件 + 一键导出/导入 JSON 备份
- 🏷️ **版本可见**：版本号唯一来源是根 `package.json`，服务端启动时解析并由 `GET /api/version` 暴露；前端在构建期注入同一份版本号，**左上角常驻显示「版本 · 提交」**，前后端版本不一致（浏览器缓存旧 `app.js`）时会高亮告警
- 📈 **当年年化收益率（XIRR，资金加权）**：Dashboard 第一行直接给出「年化收益率」与「已实现年化收益率」——
  期初持仓按上一年最后一天**真实收盘价**估值，叠加当年每笔买卖的真实现金流（含交易费用）求解 XIRR，而不是「收益率 ÷ 天数 × 365」的外推；
  已实现部分只算当年卖出的份额，成本锚定在加权平均买入日。**不足 30 天不做年化**（几何年化会把一天的波动放大成全年：1 天亏 0.45% 会算成年化 −80%），
  此时卡片自动改显示「累计收益率」；口径、期初期末市值与降级原因都在悬浮说明里逐条写明，**不可度量就显示 `—`，绝不用 0 冒充**

---

## 目录

- [功能总览](#功能总览)
- [快速开始（Docker）](#快速开始docker)
- [快速开始（本地调试）](#快速开始本地调试)
- [配置说明](#配置说明)
- [使用流程](#使用流程)
- [架构与目录](#架构与目录)
- [数据源](#数据源)
- [HTTP API](#http-api)
- [开发与测试](#开发与测试)
- [常见问题](#常见问题)
- [安全与免责声明](#安全与免责声明)

---

## 功能总览

| 页面 | 能力 |
| --- | --- |
| **Dashboard** | ① 持仓总市值/总成本/浮动盈亏/已实现盈亏/**年化收益率（当年 XIRR）**/**已实现年化收益率** ② 持有标的数、购买资产数、是否有新的标的与建议 ③ 持仓 Top5 明细 ④ AI 针对持仓的分析简报；另含全球指数与预算概览 |
| **我的资产** | 完整持仓表格（名称/代码/类型/市场/建仓方/份额/成本/现价/市值/已实现盈亏/建仓与买卖日期/浮动盈亏/走势缩略图/AI 建议/备注）；筛选、排序、搜索、按市场或类型分列；添加资产、编辑（补录买卖）、删除；**查看详情**浮窗含 K 线 / 净值曲线（可拖动缩放、标注买卖点）、基本面、**财报三表（利润表 / 资产负债表 / 现金流量表，多期对比 + 比率）**、基金详情、分红、AI 分析总结、交易记录；**AI 资产分析**按钮逐项分析财报/基本面/宏观/微观/国际局势 |
| **我的标的** | 自选池表格（名称/代码/类型/市场/创建方/优质评估/目标价/预期收益/推荐后涨跌/走势）；添加标的、**清空标的**、**AI 标的分析**（按投资性格搜索候选、深度分析、创建或更新标的）、查看详情（同资产详情，含持仓对照） |
| **危机预警** | **经济危机预测与分档应对措施**。① **确定性风险雷达**：18 条零 Key 指标（制造业/非制造业 PMI、GDP、CPI 双向、PPI、M1-M2 剪刀差、M2、LPR，以及 A 股 000300、港股盈富 02800、美股 SPY 三个代理指数的回撤/20 日年化波动/200 日均线偏离，外加全球指数当日平均涨跌）线性归一成 0–100 风险分，按阈值分 **expansion / slowdown / contraction / crisis** 四档，并用 logistic 给出「未来 6 个月进入危机」的概率；缺维度按剩余权重重新归一（缺数据只降覆盖度，不把分数拉向 0），每条指标都带**期次、来源、风险度、贡献分与「为什么这样打分」的口径说明**。② **AI 危机预测**：把冻结快照 + 你的真实持仓敞口 + 本月预算 + 投资性格 + 上一次评估交给模型，输出**危机预测正文（六段框架）、2–4 档情景（3/6/12 个月与各自概率，合计 100%）、传导路径、组合冲击与 3–12 条应对措施**；措施带**触发条件（立即 / 风险分 ≥ N / 回撤 ≥ N% / 手动）与量化目标、护栏、理由**，服务端会用当前快照**重新判定每条措施是否已触发**（模型说了不算），分数/阶段/概率/runId 同样由服务端覆盖。③ 应对措施的可执行边界写死在提示词里：只做股票/ETF/场外基金与**卖出期权**（覆盖式卖 Call / 现金担保卖 Put），**禁止买 Put、开空、加杠杆、期货**。④ **历史归档**：每次评估都是新的一行（只增不改，便于复盘「当时怎么判断的」），页面有风险分/概率双折线趋势、历史详情与删除。⑤ 定时任务可勾选「经济危机预测」作为**可选步骤**（默认关闭，老配置行为不变），手动「一键分析」与 `run-now` 默认会多跑这一阶段，建议生成阶段也会读最新风险档位做仓位安排 |
| **AI 投资建议** | 头部展示 A 股/港股/美股三个市场的月度预算与消耗进度（预算耗尽的市场不再推荐买入）；**AI 投资建议**按钮一键跑完资产分析 + 标的分析 + **经济危机预测** + **打新分析** + **期权卖权** + 建议生成；**页内顺序：正股买卖建议 → 打新建议 → 期权卖权建议**；建议列表含目标份额、目标单价、理由、置信度、日期，并为**每一条**建议补上「我的持仓」一列（买入回答是否已持有 / 份额 / 成本 / 浮动盈亏与新开仓还是加仓；卖出回答可卖份额 / 成本 / 浮动盈亏、本次卖出占持仓比例与卖出后剩余，超过持仓直接标红「无法执行」），支持**驳回**与**确认**（确认时填写实际成交份额与单价，直接从我的资产入账，并复用与手工录入相同的账本一致性校验）；**期权建议有独立卡片与确认弹窗**（策略/行权价/到期日与剩余天数/张数/权利金与总额/年化与静态收益率/安全垫/被行权概率/担保占用/数据来源与延迟口径），确认时可在弹窗里最终修改**合约价格与到期日**并看到被行权后果；页内「打新建议」板块一并展示在招新股的 AI 结论（只列值得下手的，**建议放弃的不占位、只报个数**；每行带**一句话推荐理由**），并且可以直接在该页**登记申购 / 登记中签** |
| **新股打新** | 自动收集 **A 股 / 港股 / 美股** 新股（零 API Key 公开源：东方财富新股、經濟通、阿斯達克、纳斯达克 IPO 日历），按代码去重并按 uid 覆盖更新；列表含市场/阶段/发行价区间/每手与申购上限/申购窗口/中签日与上市日/中签率与超购倍数/**胜率与预期收益（含派生期望值）**/来源；**AI 打新分析**结合招股书、财报、基本面、宏观与市场情绪给出**建议申购 / 谨慎参与 / 建议放弃**、**一句话推荐理由**、建议股数、**胜率（上市后正收益概率）与预期收益（相对发行价涨幅，可为负）**、优质分与置信度。结论表达的是「**本期该不该打**」——预算不够但标的不差时判「中性观察」并在推荐理由里写明缺口（如「本月预算仅剩 734 元，一手要 8,490 元」），而不是为了凑结论改数字；工具层还会拒绝「胜率 75%/预期 +25% 却判放弃」这类自相矛盾的写入。登记「我申购了 N 股」后，抽中回报**中签股数即自动建资产 + 写一笔打新买入流水**（重复回报 = 修正，不会累加；未中签只记状态不动账本）。打新建议的颜色是**风险语义**：绿=值得下手、红=建议放弃 |
| **期权卖权** | **港股/美股卖出期权收取权利金**（零 API Key：CBOE 延迟期权链 + 港交所每日期权报告）。两个策略：**覆盖式卖 Call**（用已持有的股票收租，首要口径）与**现金担保卖 Put**（现金按行权价备好，被行权就按你愿意的价格收股）。**AI 期权卖权分析**先确定性取数（实际持股、设置里的各市场可用现金、预筛候选与指标）再让模型逐条给建议 → 落到「AI 投资建议」页等待确认/驳回；**担保不足会被服务端硬拦**（持股不够覆盖、现金不够担保都会给出「最多 N 张」）。确认后在页面管理**在手合约**（权利金收入、浮盈、到期倒计时、担保占用、买平），到期后自动跟踪行权：**结论明确才自动入账**（写一笔 `source='option'` 的股票流水，交股或收股），**贴着行权价/取不到参考价则转「待确认」**由你逐条确认（可改判、可覆盖参考价）；每条结算记录都带参考价来源与判定原因。数据口径如实标注：美股是延迟链，港股是每日收市报告，港股无希腊字母（被行权概率标注为**估算**），港股合约乘数只对核对过官方合约规格的标的生效、其余按 100 估算并明确警告 |
| **财报对比** | 从「我的资产 + 我的标的」勾选 2-4 个标的并排对比：营收/净利及其同比、毛利率、净利率、资产负债率、经营现金流、**自由现金流**、现金流/净利；缺值与不同报告期都明确标注，可展开任一标的看三表明细 |
| **AI Chat** | 与 Agent 自由对话：问信息、聊持仓与标的、下达指令让它调用工具完成任务（新建标的、生成建议、查行情…），流式输出并展示工具调用时间线 |
| **活动与审计** | AI 运行记录列表（状态/轮次/步数/token）、**轨迹回放**（完整消息序列 + 步骤 + 审计 + 待审批）、被中断或被轮次上限截断的 run 可**一键续跑**；写入审计表（谁在何时改了什么）；全局**待审批**提示条（AI 写入等待你确认） |
| **设置** | AI API Key（任意 OpenAI 兼容接口）、投资性格（稳健/激进/价值/収息/均衡/短线）、报告风格（专业型/新手型）、数据源分配置、月投资预算（分市场币种 + 卖出是否返还当月预算）、**期权卖权**（各市场可用现金、到期结算模式「明确自动入账 / 全部待确认」、是否随投资建议流水线一起跑）、**工具策略**（按工具禁用 / 写入需人工审批）、**MCP 服务器**（接入外部工具）、AI 定时任务（间隔 / 每日固定时间，失败自动续跑）、数据备份与恢复 |

---

## 快速开始（Docker）

前置：Docker 24+ 与 Docker Compose v2。

### 方式 A：拉取预构建镜像（推荐，无需 clone、无需本地构建）

每次 push 都会由 GitHub Actions 自动构建多架构镜像（`linux/amd64` + `linux/arm64`）并发布到
GitHub Container Registry，服务器上直接拉取即可：

```bash
mkdir -p ai-investment-advisor && cd ai-investment-advisor

# 只需要两个文件：compose 配置 + 环境变量模板
curl -fsSLO https://raw.githubusercontent.com/Einsphoton/AIA_AI_Investment_Advisor/main/docker-compose.yml
curl -fsSL  https://raw.githubusercontent.com/Einsphoton/AIA_AI_Investment_Advisor/main/.env.example -o .env

vi .env                       # 可选：填入 LLM_API_KEY（也可以启动后在设置页填）

docker compose pull           # 只拉镜像，不在服务器上构建
docker compose up -d

open http://127.0.0.1:8787    # 服务器上则用 http://<公网IP>:8787
```

**更新（有新提交时）**：

```bash
docker compose pull && docker compose up -d   # 拉最新镜像并重建容器，数据留在 advisor-data 卷里
```

不想用 compose 的话，一条 `docker run` 也能跑起来：

```bash
docker run -d --name ai-investment-advisor --restart unless-stopped \
  -p 8787:8787 -v advisor-data:/data \
  -e TZ=Asia/Shanghai -e LLM_API_KEY=sk-xxx \
  ghcr.io/einsphoton/aia_ai_investment_advisor:latest
```

镜像标签（`ghcr.io/einsphoton/aia_ai_investment_advisor`）：

| 标签 | 含义 |
| --- | --- |
| `latest` / `main` | main 分支最新一次构建成功 |
| `sha-1a2b3c4` | 每次提交一个不可变标签，便于回滚 / 固定版本 |
| `1.2.3`、`1.2`、`1` | 推送 `v1.2.3` 这类 tag 时自动生成 |
| `<分支名>` | 推送到其它分支时按分支名发布 |

> 镜像包是公开的，`docker pull` 不需要登录。若提示 `denied` / `unauthorized`，
> 到仓库的 **Packages** 页面把 `aia_ai_investment_advisor` 的可见性设为 Public。
> 国内服务器拉取 `ghcr.io` 慢或超时的话，给 Docker daemon 配代理 / 镜像加速即可。

### 方式 B：从源码构建

```bash
git clone https://github.com/Einsphoton/AIA_AI_Investment_Advisor.git ai-investment-advisor
cd ai-investment-advisor

cp .env.example .env          # 可选：填入 LLM_API_KEY（也可以启动后在设置页填）
docker compose up -d --build  # 首次构建约 2-4 分钟

open http://127.0.0.1:8787    # 服务器上则用 http://<公网IP>:8787
```

常用命令：

```bash
docker compose logs -f advisor     # 查看日志
docker compose restart advisor     # 重启
docker compose down                # 停止（数据保留在命名卷 advisor-data）
docker compose pull && docker compose up -d   # 更新到最新发布镜像
docker compose up -d --build       # 用当前源码重建（改了代码）
```

远程部署出问题时，用一条命令把「现场」取走（日志环形缓冲 + 数据源实时探测 + 指数/宏观链路）：

```bash
curl -s http://<服务器IP>:8787/api/diagnostics/report | tee diag.json
```

详见「常见问题 → 远程部署（NAS 等）上出问题，怎么把现场发出去排查」。

数据持久化：

- 默认使用命名卷 `advisor-data`，挂载到容器内 `/data`（SQLite 数据库 + 备份快照）。
- 想直接用宿主机目录：把 `docker-compose.yml` 里的 `advisor-data:/data` 换成 `./data:/data`
  （Linux 上先 `mkdir -p data && sudo chown 1000:1000 data`，容器以非 root 的 `node` 用户运行）。

镜像构建过程会执行 `npm run typecheck` 作为门禁：**类型错误会直接导致构建失败**，不会产出坏镜像。

### 镜像自动构建（GitHub Actions）

`.github/workflows/docker-publish.yml`：**每次 push 都会构建并发布镜像**（任意分支，以及 `v*` 标签），
所以服务器上永远只需要 `docker compose pull` 就能更新，不必在服务器上装 Node、也不必本地构建。

- **多架构**：`linux/amd64`（`ubuntu-latest`）与 `linux/arm64`（`ubuntu-24.04-arm`）各用对应架构的原生
  runner 并行构建，最后合并成 manifest list；`docker pull` 时按机器架构自动选择；
- **零配置**：使用仓库内置的 `GITHUB_TOKEN` 推送到 GHCR，不需要配置任何 Secret；
- **构建即校验**：`npm run typecheck` 是镜像构建的一部分，类型错误直接让构建失败；
- **发布即冒烟**：发布后 Actions 会真实拉取镜像、启动容器并请求 `/api/health`，不通过就标红；
- **固定版本**：在 `.env` 里写 `AIA_IMAGE=ghcr.io/einsphoton/aia_ai_investment_advisor:sha-1a2b3c4`
  即可锁定某次提交的镜像（默认跟 `:latest`）；
- **可回滚**：每次提交都有 `sha-xxxxxxx` 标签，改回上一个标签 + `docker compose up -d` 即可；
- **可核对版本**：镜像里没有 `.git`，CI 会把提交号作为构建参数注入，所以 `curl -s localhost:8787/api/version`
  或页面左上角的版本徽标能直接确认「这个容器跑的是哪个 revision」，不用去翻镜像标签；
- 想同时发到 Docker Hub：在仓库 Secrets 里加 `DOCKERHUB_USERNAME` / `DOCKERHUB_TOKEN`，再给
  workflow 增加一个 `docker/login-action` + 同名 tag 即可（当前只用 GHCR，保持零配置）。

---

## 快速开始（本地调试）

### 🚀 一键启动（推荐，什么都不用装）

| 系统 | 操作 |
| --- | --- |
| **Windows** | 双击 **`一键启动.cmd`**（或 `start.cmd`） |
| **macOS** | 双击 **`start.command`**（若提示权限不足，先执行一次 `chmod +x start.command`） |
| 任意系统 / 终端 | `npm run dev` |

脚本会**自己把环境准备好**，你不需要预先安装任何东西：

1. 找一个可用的 Node（≥ 22.5，优先 24）——**装了就用系统的**；
2. 没有就**自己装**：Windows 先试 `winget`，失败则下载官方**便携版**到 `.tools\`（**不需要管理员权限**）；macOS 先试 Homebrew，失败则下载官方 tar 包到 `.tools/`；
3. 首次自动安装依赖（`npm install --ignore-scripts`）；
4. 构建 + 启动，**服务就绪后自动打开浏览器**（http://127.0.0.1:8787）。

> 便携版会缓存在 `.tools/` 里，第二次启动是秒级的；该目录已被 `.gitignore` / `.dockerignore` 忽略。
> 不想自动开浏览器：`AIA_NO_OPEN=1`（Windows: `set AIA_NO_OPEN=1`）。
> 只准备环境不启动：`start.cmd -PrepareOnly`（Windows）/ `./scripts/bootstrap.sh --prepare-only`。

前置要求：**无**（脚本会自动装 Node）。手动方式则需要 **Node.js 24 LTS**（最低 22.5，因为使用了内置 `node:sqlite`）。

### Windows（手动方式）

```bat
scripts\dev.cmd            :: 不经过 PowerShell（避免执行策略/编码问题）
```

```powershell
.\scripts\dev.ps1                        # 兼容 Windows PowerShell 5.1 与 PowerShell 7+
powershell -ExecutionPolicy Bypass -File .\scripts\dev.ps1   # 若提示“禁止运行脚本”
```

> **遇到问题先自检**：`npm run doctor` 会一次性检查 Node 版本、`node:sqlite` 可用性、依赖与构建产物、
> 端口占用、数据目录可写性、LLM Key 配置，并给出具体处理建议。

### macOS / Linux

```bash
chmod +x scripts/*.sh start.command
./scripts/dev.sh
```

### 跨平台（任何系统）

```bash
npm install --ignore-scripts --no-audit --no-fund
npm run dev
```

启动后浏览器打开 **http://127.0.0.1:8787**（前端由后端托管，单端口，无跨域问题）。

开发模式的行为：

- `tsc --watch` 编译后端（`packages/server/dist`）
- `rollup --watch` 打包前端（`packages/web/dist`）
- 编译产物变化时由 `scripts/lib/server-supervisor.mjs` 重启服务：**若此刻有 AI 流水线在跑，会延后到分析结束后再重启**（AI 分析跑在同一个进程里，无条件重启会把它判成「运行被中断」并白烧 token）；服务意外崩溃时会自动拉起，连续快速退出 5 次则停手并提示
- 直接跑 `npm run build` / `npm test` / `scripts/build.ps1` 等会重建 `packages/server/dist` 的命令时，`prebuild` / `pretest` 钩子（`scripts/guard-running-pipeline.mjs`）会先检查有没有流水线在跑，有则**中止命令并给出提示**，避免手滑杀掉正在跑的分析；确需继续用 `AIA_ALLOW_REBUILD_WHILE_RUNNING=1`
- 启动前会**先探测端口**；被占用时直接给出处理方式，而不是等半分钟后报一个看不懂的错
- 按 Ctrl+C 会**连同子进程一起结束**（Windows 用 `taskkill /T`），不会残留进程占着 8787 端口
- 支持**路径含空格**（例如 `Documents\AI Project\…`）与**便携版 Node**（不需要 Node 在 PATH 里）

> 修改前端源码后**刷新浏览器**即可（本项目未使用 HMR 构建器，详见「架构与目录」中的工具链说明）。

### 生产模式本地运行

```powershell
.\scripts\build.ps1        # 类型检查 + 构建 + 测试
npm start                  # http://127.0.0.1:8787
```

```bash
./scripts/build.sh && npm start
```

### 数据源连通性自检

```bash
npm run probe:sources
```

会逐个探测东方财富（行情/K 线/F10/宏观/分红）、天天基金、腾讯行情、Bing 等端点并打印耗时与状态。
某些网络环境会屏蔽个别源（例如 Yahoo Finance 返回 403），应用会自动降级并在界面上标注数据来源。

---

## 配置说明

### 环境变量（`.env`）

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `8787` | HTTP 端口 |
| `HOST` | `0.0.0.0` | 监听地址 |
| `DATA_DIR` | `./data`（容器内 `/data`） | SQLite 与备份目录 |
| `LOG_LEVEL` | `info` | fatal/error/warn/info/debug/trace |
| `LLM_BASE_URL` | `https://api.deepseek.com/v1` | 任意 OpenAI 兼容接口 |
| `LLM_API_KEY` | 空 | 留空则启动后在设置页填写（只存本地 SQLite） |
| `LLM_MODEL` | `deepseek-chat` | 模型名 |
| `LLM_TIMEOUT_MS` | `180000` | 单次 LLM 请求超时 |
| `TAVILY_API_KEY` / `SERPER_API_KEY` / `BRAVE_API_KEY` | 空 | 可选，配置后优先用于联网检索 |
| `FINNHUB_API_KEY` / `ALPHAVANTAGE_API_KEY` / `FMP_API_KEY` | 空 | 可选，美股/港股基本面增强 |
| `AIA_VERSION` | 根 `package.json` 的 `version` | 覆盖版本号（一般不用改：版本号以 `package.json` 为唯一来源） |
| `AIA_GIT_COMMIT` / `AIA_GIT_BRANCH` | 本地读 `.git`，容器里为空 | 构建标识。镜像内没有 `.git`，由 CI 通过 `--build-arg` 注入，最终显示在 `GET /api/version` 与左上角版本徽标里 |
| `AIA_BUILD_TIME` | 运行产物 mtime | ISO 时间或 Unix 秒；可复现构建也可用 `SOURCE_DATE_EPOCH` |

环境变量只提供**默认值**；同名配置在设置页修改后会写入 SQLite 并优先生效（API Key 在界面上始终以掩码显示）。

### 设置页

| 分组 | 说明 |
| --- | --- |
| AI 配置 | **供应商预设（50+ 家，分四组）**：国内厂商（DeepSeek / Kimi / 智谱 GLM / 通义千问 / 硅基流动 / 火山方舟 / 腾讯混元 / 讯飞星火 / MiniMax / 阶跃 / 美团 LongCat / 百度千帆…）、国际厂商（OpenAI / Anthropic / Gemini / xAI / Mistral / Groq / Perplexity / Cohere / Together / Cerebras / SambaNova / Nebius / Novita / Fireworks 等）、聚合网关（OpenCode Go / OpenCode Console / OpenRouter / Kilo / Vercel AI Gateway / Hugging Face / AiHubMix / 302.AI / 自建 One API）、本地推理（Ollama / vLLM / LM Studio / llama.cpp / Xinference / TextGen / GPUStack）。选中即自动填好 Base URL 与推荐模型，并显示该厂商的接入说明与申请 Key 链接；**模型输入框一获得焦点就会自动请求该厂商的 `/models`，并给出可输入关键字筛选的下拉**（拉取失败会自动退回手填）。日常只需要「Base URL + API Key + 模型」三项，**快速模型 / temperature / maxTokens / 超时都收进「高级设置」默认折叠**（折叠状态会显示当前值）；「测试连接」发一次最小请求并显示延迟。预设只是模板，任意 OpenAI 兼容地址都能用「自定义」填写 |
| 工具策略 | 按工具勾选允许/禁用（风险分级：只读 / 外部联网 / 写入）；可一键「只读 + 外部」；**写入需人工审批**开关（开启后 AI 的写操作进入待审批列表，批准后才落库） |
| MCP 服务器 | 添加 stdio 或 http 的 MCP 服务器（id/名称/命令/参数/环境变量/URL/启用），测试连接并查看其工具清单；其工具会以 `mcp__<server>__<tool>` 出现在 AI 工具表中（风险级别：外部） |
| 投资性格 | 6 种：稳健型、激进型、价值型、収息型、均衡型、短线交易型。每种性格都带一套筛选口径（估值门槛、仓位上限、关注指标），会注入 Agent 的系统提示词 |
| 报告风格 | 专业型（可用术语、结论密集）/ 新手型（先结论后解释、术语必须翻译成大白话） |
| 数据源配置 | A 股/港股/美股 × 股票/基金 六个槽位，以及网页搜索源；每个槽位可选择具体 Provider（标注是否需要 Key） |
| 月投资预算 | A 股(CNY)、港股(HKD)、美股(USD) 分别设置；预算是**当月买入成交额**（默认卖出不释放预算）；可开启「**卖出返还预算**」——当月卖出成交额先冲抵本月已用额度（按净买入计，最多退回到预算总额，不会凭空增加额度）；**预算耗尽的市场当月不再产生买入建议**，设为 `0` 表示该市场本月不投（想要"不限"就填一个很大的数） |
| AI 定时任务 | **可添加多个任务**（数组形态）：每个任务自己选「每天固定时间」或「间隔 N 分钟」，并单独勾选资产分析 / 标的分析 / 建议生成，可整体停用；同一时刻到期的多个任务合并成一次运行（步骤取并集），列表里显示服务端算出的每个任务的下次运行时间；**定时运行失败会自动续跑**（约 2/10/30 分钟、±15% 抖动，最多 3 次，服务端常量、无需开关，见常见问题） |
| 数据备份与恢复 | 一键导出全部数据为 JSON、导入（合并或覆盖）、在服务端生成快照文件 |
| 危险操作 | **一键清除所有数据**：删除全部资产/交易/标的/建议/建议追踪、AI 运行记录与对话、本地缓存。默认**保留 AI 配置与 API Key**，也可勾选「同时清除 AI 配置与 API Key」恢复出厂设置；`data/backups` 下的快照文件不受影响，AI 流水线运行中会拒绝执行（409） |

> **AI 配置里的「高级设置」（默认折叠）到底管什么？**
> - **快速模型**：摘要等轻量任务用的次要模型，留空＝复用主模型，不影响主分析质量。
> - **temperature（默认 0.3）**：只是随机性开关。0 ≈ 每次输出几乎一样，越高越发散；金融分析要稳定可复现，所以刻意偏低。**调高不会更聪明。**
> - **maxTokens（默认 8192）**：单次回复的长度上限，不是能力开关。太小会让长报告被截断，思考型模型（如 DeepSeek 思考模式）还会把思考过程算进去——**这个值确实不宜小于 4096**。
> - **超时 timeoutMs（默认 180000 ms）**：单次请求最长等待时间，深度分析或慢网络时调大。
> 绝大多数情况下保持默认即可，只有出现「回答被截断」或「总是超时」时才需要动。

---

## 使用流程

1. **设置页**选择「供应商预设」（覆盖 50+ 家国内外厂商、聚合网关与本地推理，一键填好 Base URL 与推荐模型）并填入 LLM API Key；任何 OpenAI 兼容接口都可用「自定义」接入。随后选择投资性格与报告风格，设置三个市场的月预算。
2. **我的资产** → 「添加资产」录入你现有的持仓（类型、市场、代码、份额、买入单价、买入日期），资产名称会根据代码自动补全。
3. **我的标的** → 「AI 标的分析」让 Agent 按你的投资性格去公开信息源挖掘候选标的，自动生成优质评估、目标价、预期收益与分析逻辑。
4. **AI 投资建议** → 点击主按钮：Agent 会先逐项分析你的持仓（财报/基本面/宏观/微观/国际局势），再刷新标的池，跑**经济危机预测**，然后跑打新分析，接着是**期权卖权**（用你的实际持股与设置里的可用现金担保），最后结合预算与最新风险档位给出买入/卖出建议。
   - 「确认」→ 填写实际成交份额与单价，自动写入我的资产账本；
   - 「驳回」→ 本次不采纳；
   - 期权建议的「确认」→ 弹窗里最终核对/修改**合约价格（每股价权利金）与到期日**、张数、行权价，并看到被行权后果（卖 Call 交多少股、卖 Put 要备多少钱），确认后合约进入「期权卖权」页。
5. **危机预警** → 页面打开即自动取当前风险快照（30 分钟缓存，也可点「刷新指标」强制重算）：先看**风险分仪表盘 / 阶段 / 六个月概率 / 阈值刻度**，再看 5 个维度的指标贡献（每条都能看到数值、期次、来源和「为什么这样打分」）、三个市场代理指数的市场压力；然后点「AI 危机预测」，模型会基于这份**冻结快照**与你的真实持仓写出危机预测正文、2–4 档情景（合计 100%）、传导路径与 **3–12 条可执行措施**（带触发条件；服务端会按当前快照重新判定「已触发/待触发」）。历史区的风险分/概率双折线可以回看每次判断的变化，点历史行能展开当时的完整结论。
6. **Dashboard** 查看汇总、Top5 持仓、AI 简报与**危机风险小卡**（风险分/阶段/概率/较上次变化/已触发措施数，未评估时给入口）。
7. **设置 → AI 定时任务** 添加一个或多个定时任务（例如「工作日 08:45 跑资产分析 + 投资建议」+「周日 20:00 只挖标的」+「每天 09:00 只刷新打新」+「每天 08:30 跑经济危机预测」），服务端会按规则自动跑对应流水线（**失败会自动续跑**，见常见问题）。「经济危机预测」是**可选步骤，默认不勾**（老任务行为不变）。
8. **新股打新** → 点「刷新新股信息」抓取三地新股 → 「AI 打新分析」拿到建议申购/谨慎参与/建议放弃的结论，以及**一句话推荐理由、胜率、预期收益（含派生期望值）与建议股数**（中签率来自上游公告，回答「能不能买到」；胜率/预期收益是 AI 推算，回答「买到之后赚不赚」；结论回答「本期该不该打」，已把本月预算与一手入场费算进去，且会拒绝自相矛盾的结论）→ 你真的申购了就在详情里**登记申购**（也可以直接在「AI 投资建议」页的打新板块点登记）；**抽中后回来填中签股数**，系统自动把它写进「我的资产」（建仓方标为打新，来源 `ipo`），无需手工再录一遍。
9. **期权卖权** → 先在**设置页**填写各市场的「期权可用现金」（现金担保卖 Put 要用它做担保校验，填 0 时系统不会给出无法担保的卖 Put 建议）。然后可以点该页或建议页的「AI 期权卖权分析」；建议会出现在「AI 投资建议」页，确认后进入「期权卖权」页管理。到期后系统自动跟踪行权结果：**结论明确就自动入账**（交股/收股都写成 `source='option'` 的股票流水并更新「我的资产」），**贴着行权价或取不到参考价就转「待确认」**等你逐条确认——每条都带参考价、来源口径与判定原因，你可以改判或覆盖参考价。
10. **AI Chat** 可以随时用自然语言追问，或直接下达指令（例如「把贵州茅台加入我的标的并给出目标价」）。

---

## 架构与目录

```
AIInvestmentAdvisor/
├── Dockerfile                  # 多阶段构建，非 root 运行，含 HEALTHCHECK
├── docker-compose.yml          # 一键部署（命名卷持久化 /data）
├── scripts/
│   ├── dev.ps1  dev.sh         # Windows / macOS 本地调试入口
│   ├── build.ps1 build.sh      # 生产构建 + 测试
│   ├── dev.mjs                 # 跨平台并行开发编排
│   └── probe-sources.mjs       # 数据源连通性自检
├── docs/
│   ├── ARCHITECTURE.md         # 架构、数据模型、Agent 与工具设计
│   ├── API.md                  # HTTP / SSE 契约（冻结版）
│   ├── SOURCES.md              # 数据源清单与实测结论（端点、字段映射）
│   └── VERIFY.md               # 验收与验证记录
├── packages/shared/            # 跨端冻结契约：类型 + 常量（无运行时依赖）
├── packages/server/            # Fastify + node:sqlite + Agent Loop + 数据源
└── packages/web/               # React 19 + React Router 7 + ECharts 6
```

### 技术选型要点

| 关注点 | 选择 | 理由 |
| --- | --- | --- |
| 运行时 | Node.js 24 | 内置 `node:sqlite`，**零原生依赖**；无需 Python 环境；与 opencode / DeepSeek Harness 同为 TS 生态 |
| 后端框架 | Fastify 5 | 轻量、原生 SSE/流式友好、插件生态成熟 |
| 数据库 | 内置 `node:sqlite`（单文件） | 轻量服务器零运维；WAL 模式；备份就是复制一个文件 |
| 构建工具 | `tsc` + `Rollup`（**纯 JS**） | 不依赖 esbuild/SWC 等会 spawn 原生子进程的工具，Windows/macOS/Linux/Alpine 行为一致；也便于在受限 CI 与沙箱中构建 |
| Agent | 自研 Agent Loop | 参考 opencode / Harness 的「消息 → 工具调用 → 工具结果 → 再推理」循环，含工具白名单、轮次上限、步骤时间线与 token 统计（见 `docs/ARCHITECTURE.md` §4） |
| LLM | 任意 OpenAI 兼容 `chat/completions` | 默认 DeepSeek，可换 OpenAI / Moonshot / Qwen / 本地 Ollama |

### 数据模型（SQLite）

`settings`（单行）、`assets`、`transactions`、`watchlist`、`advice`、`option_contracts`、`option_settlements`、`ipo_offers`、`ipo_subscriptions`、`crisis_assessments`、`agent_runs`、`agent_steps`、`agent_run_messages`、`pending_writes`、`chat_sessions`、`chat_messages`、`kv`。

**持仓完全由交易流水推导**（移动加权平均成本法）：`shares = Σ买入 − Σ卖出`，卖出结算已实现盈亏，
浮动盈亏 = 市值 − 成本。**危机评估只增不改**：每次 AI 运行写一行 `crisis_assessments`，并把当时的
确定性快照整体冻结进 `snapshot` 列（含 `score`/`regime`/`probability`/各指标贡献与口径），因此
「当时为什么这么判断」永远可复现，风险趋势也是从历史行推导而不是重算。DDL 见 `docs/ARCHITECTURE.md` §3。

---

## 数据源

默认链路**全部零 Key**，实测可用（2026-10 于中国大陆网络）：

| 类别 | 首选 | 兜底 |
| --- | --- | --- |
| A 股/港股/美股 行情与 K 线 | 东方财富（push2 / push2his） | 腾讯行情 `qt.gtimg.cn` |
| 估值与主要财务指标 | 东方财富报价字段（PE/PB/ROE/营收/市值/行业）+ A 股 F10 | 腾讯行情扩展字段 |
| 分红送配 | 东方财富 F10 / 数据中心 | 联网检索 |
| 场外基金 | 天天基金（净值曲线、累计净值、阶段涨幅、持仓、费率） | 联网检索 |
| 宏观 | 东方财富数据中心（CPI/PPI/GDP/PMI/M2）+ 全球指数 | 联网检索 |
| 资讯与研报 | 东方财富资讯搜索 | — |
| 新股打新（A 股） | 东方财富数据中心新股申购报表 | — （单市场失败只降级为警告） |
| 新股打新（港股） | 經濟通新股日历（招股中） | 东方财富港股新股列表（已上市）+ 阿斯達克（中签率/超购倍数） |
| 新股打新（美股） | 纳斯达克官方 IPO 日历 | — （招股书走 SEC EDGAR 检索页） |
| 期权链（美股） | CBOE 延迟期权链 `cdn.cboe.com` | 纳斯达克期权链（无 IV/希腊字母）；`api.marketdata.app` |
| 期权链（港股） | 港交所「股票期权每日市场报告」`dqe{YYMMDD}.htm` | — （非交易日 404，自动往前逐日回退） |
| 网页检索 | Bing（HTML） | DuckDuckGo；或 Tavily / Serper / Brave（需 Key） |
| 汇率（组合折算） | 东方财富外汇 | 内置回退汇率（USD 7.1 / HKD 0.92） |
| 危机预测（市场压力） | A 股沪深 300 指数日线 | 港股/美股**指数序列实测不可用**，用盈富基金 `02800` / `SPY` 做代理并标 `proxy` |

详见 [`docs/SOURCES.md`](docs/SOURCES.md)（含端点、参数、字段映射与实测不可用清单）。

---

## HTTP API

完整契约见 [`docs/API.md`](docs/API.md)。摘要：

```
GET    /api/health
GET    /api/version                   # 版本号 + commit/branch/builtAt（左上角徽标的数据源）
GET    /api/dashboard
GET/PUT /api/settings                 POST /api/settings/test-llm
GET    /api/settings/data-sources     POST /api/settings/data-sources/probe
GET    /api/assets                    POST /api/assets
GET/PUT/DELETE /api/assets/:id
POST   /api/assets/:id/transactions   DELETE /api/assets/:id/transactions/:txId
POST   /api/assets/refresh            POST /api/assets/analyze      (SSE)
GET    /api/watchlist                 POST /api/watchlist          DELETE /api/watchlist
PATCH/DELETE /api/watchlist/:id       POST /api/watchlist/analyze   (SSE)
GET    /api/advice                    POST /api/advice/generate     (SSE)
POST   /api/advice/:id/reject         POST /api/advice/:id/confirm
GET    /api/crisis                    GET  /api/crisis/snapshot?force=1
GET    /api/crisis/:id                DELETE /api/crisis/:id
POST   /api/crisis/analyze            (SSE)  GET /api/crisis/analyze/last
GET    /api/budget
GET    /api/ipo                       POST /api/ipo
POST   /api/ipo/refresh               POST /api/ipo/:id/subscribe   DELETE /api/ipo/:id/subscription
POST   /api/ipo/:id/allot             POST /api/ipo/analyze         (SSE)
GET    /api/market/{search,quote,series,profile,detail,indices,macro,news}
GET    /api/chat/sessions             POST /api/chat/sessions
POST   /api/chat/sessions/:id/messages                                (SSE)
GET    /api/agent/{runs,runs/:id,tools}
GET    /api/backup/export             POST /api/backup/import
```

所有 AI 接口返回 **SSE**，事件序列为 `run-started → (step|progress|text|tool-call|tool-result|entity|budget)* → run-finished → done`。

---

## 开发与测试

```bash
npm run typecheck        # 三个包的类型检查
npm run build            # shared → server(tsc) → web(rollup + terser)
npm test                 # server 单测 + web 无头渲染测试（同进程运行器，不 spawn）
npm run smoke            # 端到端 API 冒烟：起临时服务跑 90+ 项断言（账本/预算/备份/打新/行情/契约/治理）
npm run e2e:agent        # 用你配置的模型跑真实端到端（对话 + 工具调用；加 -- --pipeline 跑完整流水线）
npm run eval:agent       # 用固定 4 个场景给真实模型打分（工具选择 / 数字有据 / 数据缺失不编造）
npm run trace -- --list  # 列出最近运行；npm run trace -- <runId> 导出完整轨迹 JSON
npm run check:deploy     # docker-compose.yml 与 Dockerfile 静态校验
npm run check:deploy -- --with-install
                         # 额外复现镜像 runtime 阶段：只装生产依赖并真实启动
npm run probe:sources    # 数据源连通性自检（含响应体错误识别）
npm run preview:financials
                         # 用真实数据渲染「财报三表」面板成 preview-financials-panel.html（自包含，浏览器直接打开即可核对观感）
npm run doctor           # 本地环境自检（Node/端口/构建产物/数据目录/LLM Key）
npm run verify           # 一条命令跑完全部硬门禁（不含真实模型）
npm run clean            # 清理构建产物（不动 data/）
```

编码约定：

- Node 包（`shared`、`server`）使用 **NodeNext** 解析，相对导入必须带 `.js` 后缀（`import x from './y.js'`）。
- Web 包使用 **Bundler** 解析，相对导入不带后缀。
- 前后端共用类型只放在 `packages/shared/src/types.ts`（冻结契约），改动需同步 `docs/API.md`。

---

## 常见问题

### 本地调试起不来？按这个顺序排查

先跑一次 **`npm run doctor`** —— 它会把 Node 版本、`node:sqlite`、依赖与构建产物、端口、数据目录、LLM Key 一次性列出来并给出建议。常见原因：

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `无法加载文件 … 因为在此系统上禁止运行脚本` | Windows 默认执行策略禁止 `.ps1` | 用 `scripts\dev.cmd`，或 `powershell -ExecutionPolicy Bypass -File .\scripts\dev.ps1`，或直接 `npm run dev` |
| `.ps1` 报语法/中文乱码（旧版本脚本） | PowerShell 5.1 按 ANSI 解码无 BOM 的 UTF-8，且旧脚本用了 PS7 专有的 `??` | **已修复**：脚本已改为 PS 5.1 兼容 + UTF-8 BOM；若你用的是旧副本，请重新拉取或直接用 `npm run dev` |
| 提示 `端口 8787 已被占用` | 上一次启动的进程没退干净 | ① `netstat -ano \| findstr :8787` 找到 PID → `taskkill /PID <pid> /F`；② 或换端口：`$env:PORT=8788; npm run dev`（开发模式现在会在构建前就报这个错，并在 Ctrl+C 时用 `taskkill /T` 清掉整棵进程树） |
| `未找到 node` / 版本过低 | 未安装或版本 < 22.5 | 安装 Node.js 24 LTS 后**重开终端**（PATH 才会生效）；`npm run doctor` 会显示实际版本 |
| 页面能打开但**空白** | ①（已修复，2026-10-14）前端产物里留了 React/ReactDOM 的 `process.env.NODE_ENV` 分支：浏览器没有 `process` 全局，`app.js` 第一行就抛 `ReferenceError: process is not defined`，`#root` 永远是空的 → 整页空白；②前端产物还没构建完，或浏览器缓存旧包 | ①重新构建后 **Ctrl+F5** 强制刷新：`npm run build`（构建配置会用 `define-process-env` 插件把 `process.env.NODE_ENV` 替换成字面量；`npm run doctor` 会直接报「前端产物 process.env」）；②等 `created dist/assets` 出现后再刷新 |
| `npm install` 失败（EPERM / 缓存报错） | 缓存目录不可写或杀软拦截 | 用 `npm install --ignore-scripts --no-audit --no-fund`；本项目 `.npmrc` 已把缓存指向仓库内 `.npm-cache` |
| 数据目录写不进去 | 目录只读 / 被 OneDrive 同步锁定 | 设置 `DATA_DIR` 指向可写目录：`$env:DATA_DIR='D:\aia-data'; npm run dev` |

> AI 相关的接口需要 LLM API Key（设置页填写或环境变量 `LLM_API_KEY`）；**没有 Key 时行情、持仓、标的、建议列表、备份全部可用**，只有「AI 分析 / 建议生成 / Chat」会返回明确的未配置提示。

**Q：为什么前端不用 Vite / esbuild？**
A：本项目的构建目标是「在 Windows、macOS、Linux、Alpine 容器、受限 CI/沙箱里行为完全一致」。Vite/esbuild 依赖会 spawn 原生子进程，在部分受限环境会直接失败。`tsc` + `Rollup` 是纯 JS 实现，构建结果一致，产物也足够小。代价是没有 HMR（改前端后刷新浏览器），而且**必须自己做 Node→浏览器 的常量替换**：Vite/webpack 会自动把 `process.env.NODE_ENV` 换成字面量，这里由 `packages/web/rollup.config.mjs` 里的 `define-process-env` 插件完成（漏掉它页面就是空白，`npm run doctor` 与 `packages/web/test/render.test.tsx` 都会报警）。

**Q：没有 Docker 能跑吗？**
A：可以。本地调试与生产模式都只需要 Node 24；Docker 只是部署方式之一。

**Q：AI 分析一直提示未配置 API Key？**
A：到「设置 → AI 配置」填写 Base URL 与 API Key（或在 `.env` 里设置 `LLM_API_KEY`），点「测试连接」确认可用。行情、标的列表、备份等功能不依赖 Key，可先离线使用。

**Q：某些行情/财务数据显示为空？**
A：运行 `npm run probe:sources` 看哪个源在当前网络不可用（远程部署时用 `docker exec` 进容器跑，见下条）；界面上每处数据都会标注来源（`sources`）与提示（`warnings`），应用不会用 0 或假数据糊弄。**财报三表**走东方财富 F10：A 股完整三表（按通用/银行/证券/保险模板自动匹配）、港股为利润表 + 资产负债表 + 主要指标口径的现金流总量、美股为利润表 + 资产负债表；**美股现金流量表由 SEC EDGAR 的官方 XBRL 补齐**（零 Key，少数只以带维度事实申报的发行人如 KO/V 拿不到，会明确标注「数据缺失 + 原因」并由 Agent 改用 `web_search` 检索 10-K/10-Q 原文，绝不编造）。

**Q：远程部署（NAS 等）上出问题，怎么把「现场」发出去排查？**
A：三种手段，按方便程度排：

```bash
# ① 一次请求拿到完整现场（推荐）：最近日志 + 数据源实时探测 + 指数/宏观链路 + 最近 run
curl -s "http://<NAS>:8787/api/diagnostics/report" | tee diag.json

# ② 容器日志（stdout → json-file，10MB × 3 轮转；调详细度：.env 里 LOG_LEVEL=debug 后重启）
docker logs --since 24h ai-investment-advisor 2>&1 | tail -200

# ③ 容器内直接跑运维脚本（镜像内已带 scripts/）
docker exec -i ai-investment-advisor npm run probe:sources      # 从这台机器的网络实测各数据源
docker exec -i ai-investment-advisor npm run trace -- --list    # 最近 20 次 run
docker exec -i ai-investment-advisor npm run trace -- <runId>   # 导出完整轨迹 JSON
```

说明：

- `/api/diagnostics/report` 里的 `sources` 是**实时探测**结果，`indices.warnings` / `macro.warnings`
  会带上真实失败原因（HTTP 502 / 超时 / 连接重置）—— 这正是「全球指数快照不可用」这类提示
  以前查不到原因的地方。接口**不返回任何 API Key**。
- 完整对话与工具返回不在日志里，而在 SQLite 的持久化消息轨迹中：`GET /api/agent/runs/:id/trace`
  （界面「活动与审计」页也能看，并可一键续跑）。把 `diag.json` + 某个 run 的 trace JSON 发出来即可定位。
- 容器没挂载文件日志：日志只进 stdout，所以 `docker logs` 轮转掉就没了；`/api/diagnostics/logs`
  读的是进程内的环形缓冲（最近 1000 条），可以补上这段。
- 实在要离线分析：`docker cp ai-investment-advisor:/data/advisor.db .` 把库拷出来，在本地 `npm run trace`。

**Q：定时任务会跑多久、会不会重叠？**
A：单次流水线的时间取决于持仓/标的数量与 LLM 速度。调度器保证**同一时刻只有一个流水线在运行**：定时触发若上一次未结束会跳过本次；**同一时刻到期的多个定时任务会合并成一次运行**（步骤取并集，不会跑两遍）；手动入口（AI 资产分析 / AI 标的分析 / AI 投资建议 / 手动运行）在锁被占用时会立即提示「已有 AI 流水线正在运行，请稍后再试」且不写入任何数据。唯一例外是 **AI Chat 有意不受这把锁保护**（交互对话不该被动辄数十秒的流水线阻塞），因此它与该批流水线可能并发写入 —— 单用户自托管场景可接受。

**Q：跑分析的时候我能改代码 / 跑构建吗？定时分析会不会被打断？**
A：AI 流水线跑在 API 进程内（没有独立的队列或 worker），所以**任何让服务进程退出的动作都会中断正在跑的分析**——开发模式下编译产物变化触发的自动重启、`npm run build` / `npm test` / `scripts/build.ps1`（它们都会重建 `packages/server/dist`）、`docker compose restart`、机器重启或休眠。被中断的 run 会在下次启动时被标记为 `error`（文案：「运行被中断（服务进程在本次分析结束前退出，重启后已标记为失败）」），**已经烧掉的 token 不回滚**。
现在的防护：
- 开发模式下编译产物变化会**延后重启**，等分析跑完再重启（日志会提示「已延后重启」）；
- `pre*` 钩子在重建产物前检查有没有流水线在跑，有则中止命令并提示（`AIA_ALLOW_REBUILD_WHILE_RUNNING=1` 可强制继续）；
- 首页顶部会对未跑完的 run 给出**「一键续跑」**提示条（与「活动与审计」页同一个续跑接口），从持久化轨迹继续，不用从头再来。
定时分析同理：它也在同一个进程里跑，且**没有客户端连接**（因此不会因为关页面/断线被取消，这点比手动跑更稳），但进程重启 / 机器关机照样会打断它，而且**错过的时段不会补跑**（每个任务各自重排：间隔模式从跑完/启动时刻重新计时，每日模式从下一个 `HH:mm` 开始）。所以：① 用生产模式（`npm run build && npm start` 或 `docker compose up -d`，无 watcher）跑定时任务，不要在 `npm run dev` 下挂着；② 尽量让机器在定时点保持开机（Windows 可用「任务计划程序」拉起容器/服务）；③ 定时任务时间不要和你的手动分析时段重合，否则定时那次会被跳过（间隔模式等下一个周期，每日模式要等到第二天）。（注意：这里说的「不补跑」指**错过的定时点**；定时运行**跑到一半失败或被进程重启打断**现在会自动续跑，见下一条。）

**Q：定时任务失败了会自动重跑吗？**
A：会，但只对**重试有意义**的失败。调度器触发的流水线（不含你在页面上手动点的分析）失败后会自动从持久化的消息轨迹**续跑失败的 run**（走的就是「一键续跑」那条 resume 路径，**不重跑已完成的阶段**），依次等 **约 2 分钟 → 10 分钟 → 30 分钟（±15% 抖动）**，最多 **3 次**；3 次用完就静默停止（只写日志），失败的 run 仍留在「活动与审计」页，**一键续跑**随时可以手动点。**不会自动重试**的是重试也没用的错误：没配 API Key（`未配置 API Key`）、401/403、402 余额不足、404 模型或端点不存在、你自己取消（`已取消`），以及**没有留下轨迹**的 run（若续跑时发现所有阶段都没有轨迹，系统会改成**整条流水线重跑一次**，而不是直接放弃）。
续跑状态存在本地 SQLite（`kv`），重启进程也不丢：启动后约 **45 秒**会把被进程退出打断的定时运行捞回来续跑（没有轨迹就整条流水线重跑一次），并把这一轮还没跑的后续阶段补上（已完成的不重跑），启动时的 `failStaleRuns` 仍会先把中断的 run 标成 `error`（已烧掉的 token 不回滚）。重试待执行期间「下次运行」会显示一条 `自动续跑 · 第 N/3 次`，也可以用 `GET /api/agent/retry` 查询；如果到期时手动流水线正在跑，续跑会顺延约 2 分钟，**不消耗重试次数**。**手动运行不会被自动重试**：失败照旧直接报给你，「一键续跑」仍要你自己点；唯一的差别是已经被系统自动续跑成功的 run 会在「活动与审计」里带一句「已自动续跑」，再点续跑会被 **409** 拒绝（提示条也不再劝你重复点）。自动续跑只作用于定时任务、是服务端常量，**没有开关**。

**Q：AI 会不会在我不知情的情况下改我的持仓？**
A：工具分三级风险：`read`（只读）、`external`（联网检索）、`write`（改库）。设置页的**工具策略**可以逐个禁用工具；打开**「写入需人工审批」**后，AI 的所有写入都不会直接落库，而是进入「待审批」，由你在全局提示条里逐条批准或驳回。无论是否开启审批，每次工具调用都会写入**审计流水**（活动与审计页可查）。

**Q：AI 长对话会不会爆上下文 / 我中断后会不会白跑？**
A：每轮推理前会做**上下文压缩**（保留最近若干轮原样、压缩更早的工具结果、必要时丢弃最老的整组并插入说明），预算在设置里配置（`contextTokens`，默认 48k）。中断（关闭页面或点停止）会**立刻停止**后续推理与工具调用以省 token，并把已经得到的部分结论保留在运行记录里；被中断或被轮次上限截断的 run 可以在「活动与审计」页**一键续跑**（从持久化的消息轨迹继续），续跑拿到的是**与全新运行相同的轮次预算**（`AGENT_RESUME_TURNS`）。如果模型一直调用工具直到预算耗尽、一句话结论都没写出来，循环会再追加**一次不带工具的「收尾作答」**：让它基于已经拿到的数据直接给结论（步骤时间线里能看到这一步），而不是把整条运行判成「达到最大推理轮次」失败——已经烧掉的 token 不再作废。

**Q：数据存在哪里？怎么迁移？**
A：默认 `./data/advisor.db`（容器内 `/data/advisor.db`）。迁移 = 复制该文件，或在设置页「导出全部数据」得到 JSON 后在新机器导入。

---

## 安全与免责声明

- **API Key 只进不出**：`llm.apiKey` 与数据源（Tavily / Serper / Brave / Finnhub…）的 Key 只保存在本地 SQLite 或环境变量中；
  所有 HTTP 接口（`/api/settings`、`/api/settings/data-sources`）只返回 `hasApiKey` + 掩码，
  导出的备份与服务器快照同样剔除 Key，日志中也不会出现明文。
- 建议把服务部署在反向代理（HTTPS）之后，并限制访问来源；应用本身不含用户体系，请勿直接暴露到公网。
- 本项目所有输出（分析、目标价、买卖建议）均由大语言模型结合公开数据生成，**仅供研究参考，不构成任何投资建议**。市场有风险，决策与后果由使用者自行承担。
- 数据源均为公开可访问接口，请保持低频访问、遵守各站点的使用条款，不要用于商业转售。
