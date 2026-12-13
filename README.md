# Spark 盈利与回购监控

**[打开 Spark 私有看板（ChatGPT Sites）](https://spark-financial-monitor.baobao04782865.chatgpt.site/)** · [预测与实际](https://spark-financial-monitor.baobao04782865.chatgpt.site/#forecast) · [回购排期](https://spark-financial-monitor.baobao04782865.chatgpt.site/#funding) · [Savings USDT](https://spark-financial-monitor.baobao04782865.chatgpt.site/#savings) · [仓位测算](https://spark-financial-monitor.baobao04782865.chatgpt.site/#position)

用获授权的 ChatGPT 账号打开看板。GitHub 仓库权限与 Sites 访问权限各自独立。

## 如何读数

- **经营盈余**　毛收入减去资金成本得到净收益，再扣除运营费用得到协议盈余。年化值反映快照时的经营条件，月度实际值按 UTC 记账。快照时间显示为北京时间。
- **预测误差**　选择历史版本，比较相同截止日的实际值与预测值。滚动视图按指标选择最早可比的预测衡量偏差，并单列最新整月预测。缺失值显示为横线。
- **回购**　新拨款估算、已拨款待执行、官方月度排期和实际成交分开记录。排期日均按整月天数折算。
- **Savings USDT**　对照分月净贡献、当前年化净贡献、闲置余额和利差。净贡献已经计入经营数据。
- **仓位情景**　按币价变化和期间代币增量估算回报。单期质押奖励取决于回购执行价、分配比例及总质押量。试算输入只在浏览器内使用。

## 本地构建与检查

使用 Node.js 24，无需安装第三方依赖。克隆后在项目目录运行以下命令。

```sh
node build.mjs
node --check public/dashboard.js
node check.mjs
```

也可直接运行 `npm test` 完成以上步骤。测试使用内存 SQLite 和模拟数据，覆盖财务对账、历史预测、周度去重、告警、刷新失败及 MCP 接口。测试不访问线上数据库。

## 代码导航

| 文件 | 用途 |
| --- | --- |
| [public/](public/) | 页面、可交互图表和 SPK 仓位测算 |
| [src/sources.mjs](src/sources.mjs) | 读取并校验 Spark 财务、回购、储蓄和代币数据 |
| [src/model.mjs](src/model.mjs) | 公开历史基线、盈余校准、回购测算与预测偏差 |
| [src/worker.mjs](src/worker.mjs) | 页面服务、数据读写、快照去重和 MCP 工具 |
| [drizzle/0000_snapshots.sql](drizzle/0000_snapshots.sql) | 初始化 D1 快照表 |
| [build.mjs](build.mjs) · [check.mjs](check.mjs) | 生成 Worker 与离线测试 |

## 数据与更新

主要来源为 [Spark Data Hub](https://data.spark.finance/financials)、[月度损益表](https://data.spark.finance/api/v1/financials/income-statement)、[分产品收益](https://data.spark.finance/api/v1/financials/returns/history)、[官方回购排期](https://data.spark.finance/api/v1/financials/buybacks/schedule) 和 [SPK 代币数据](https://data.spark.finance/spk)。

- `GET /api/data` 读取公开基线、近 240 条运行记录对应的快照、预测与偏差。
- `POST /api/refresh` 从公开来源获取数据。手动刷新按快照所在小时去重，周报传入 `{"weekly":true}`，按 UTC 周去重。重要来源失败时保留上次有效快照。
- 已授权的自动化通过 `refresh_spark_monitor` 更新并用 `get_spark_monitor` 复核。周报调度由站点外部管理。

## 部署边界

本仓库收录 2026-12-13 发布的 Sites 源码，原始版本为 `f92a4dbdeef218a97387bfc6794f60065bcb2549`。构建输出位于 `dist/`。线上服务依赖 Sites 私有访问控制和名为 `DB` 的 D1 绑定。若另行部署，应配置独立项目、访问控制和数据库，并应用上述迁移。

GitHub 提交不会自动发布到 Sites。仓库不包含线上数据库、授权凭据或个人持仓。
