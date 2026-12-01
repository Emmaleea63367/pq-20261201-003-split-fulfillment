# 备用出库调度安全

这是一个离线演练工具。调度员创建合成出库工单，独立组织核准，值班人员把工单预约到已取证的终端。终端用独立的本地状态生成合成凭单和签名回执。项目不连接业务网络、传感器或实际出库设备。

## 整单与份额两种办理

开单和独立复核始终面向同一份出库承诺。对超过任一终端当班容量的工单，调度员可以把可识别、互不重叠的**份额**（按工单内绝对区间 `[slotStart, slotStart+units)` 标识）分给不同终端，各终端在自己的份额内当班分多笔办理，每笔生成独立可核的合成凭单和回执。

- 份额区间在调度台全局去重：已实际产生凭单的区间永久锁定；回执尚未独立复核、或许可仍在外面等结果的区间继续占用，不能重领——即使原许可已过期或站点刚被隔离。
- 一次领取可分多笔实际办理，每笔有独立条目号和凭单；确认一笔不会作废同一许可下的剩余份额。只有终端对剩余份额封存并经独立复核后，未办部分才可重新授权。
- 终端按 `(预约, 条目)` 持久化办理结果，重启、重试或重放同一条目只会取回原回执，不会把相同份额当成新活再次生成凭单。
- v1 的整单预约、凭单和完结证明保持原样，仍可独立核验；份额流程使用版本 2 的许可、回执、凭单与整单完成证据，两者互不混用。

## 运行

使用 Node.js 22.23.4。项目依赖 Node 内置的 SQLite 和加密模块。

- `npm start` 列出命令。公开入口也可通过 `node app/cli.js` 调用。
- `npm test` 检查状态迁移、授权、并发、独立取证和丢回执后的恢复。
- `npm run build` 检查 JavaScript 语法和运行入口。
- `npm run acceptance` 使用临时调度库和两个独立终端演练主终端隔离、未用证明核准和备用终端接手。

命令通过 `--input` 读取 JSON，结果输出为 JSON。用 `--output` 时必须指定一个尚不存在的文件。调度台和各终端使用各自的私有工作目录。初始化会为每处生成本地签名材料。经办身份假定由持有私有工作目录的本地运行者指定，各操作另外检查经办角色、库区和需要独立复核的组织关系。

## 办理和核查

1. 使用 `init-desk` 建调度台，用 `desk add-operator` 分配经办职责。安全管理员通过 `desk install-profile` 登记配置，终端分别通过 `init-terminal` 初始化。
2. 将终端公钥、所属库区、配置及容量登记在调度台。终端用 `observe-terminal` 生成带签名观测，调度台用 `desk observe-station` 或 `desk import-observations` 接收。取证不合格或终端隔离时无法获得新的执行许可。
3. 开单人使用 `desk open-order`，独立组织通过 `desk confirm-order` 复核。调度员依据 `desk allocate` 预约和签发，再通过 `run-terminal` 办理。终端为每次许可保留已经实际产生的结果，可在回执丢失后取回。
4. 将回执交给 `desk record-receipt`，独立人员使用 `desk reconcile-receipt` 确认实际已办或确实未用。预约一旦下发，即使许可到期或终端被隔离，也要在回执查清之前保留占用。
5. 可独立校验终端凭单、完结证明和签名审计分段。分段核查应从已知起点和此前摘要接续。审定中的预约还可用 `desk explain-reconciliation` 查询许可、观测、回执和复核状态。

### 份额办理

1. `desk reserve` 携带 `kind:"share"`、`slotStart` 和 `units` 预约一个份额区间；区间重叠、越界或容量不足都会被拒绝。`desk allocate` 会给出每站 `fitWhole`、`fitShare`、可承接的最大份额 `maxShare` 和当前空闲区间 `shareRanges`。
2. `desk issue-permit` 对份额预约签发版本 2 许可，正文带 `slotStart`、`units`。`run-terminal` 用 `entry`（条目号）+ `action:"produce"` 逐笔办理，可带 `units` 拆分；同一条目重放或 `action:"recover"` 只返回已存结果。
3. 每笔回执通过 `desk record-share-entry` 登记（重发同一签名回执返回 `replay:true`），独立人员用 `desk reconcile-share-entry` 逐笔复核。许可失效后终端可用 `action:"seal-unused"` 封存剩余未办份额。
4. `desk order-account` 对同一张单给出已核准总量 `approved`、已确认交付 `delivered`、在外面等结果的 `outstandingUnits`、已实际锁定的 `lockedUnits`、真正可再分配的 `reallocatable` 与空闲区间 `freeRanges`。
5. 独立复核确认最后一份后，`desk export-order-completion` 出具整单完成证据，可用顶层 `verify-order-completion` 离线核验；单笔份额来件用 `verify-share-artifact`，批次用 `verify-share-results`。

`core/` 管理 SQLite、经办身份和签名契约。`terminal/` 管理配置、终端观测及模拟设备。`dispatch/` 负责工单、预约、许可、份额及回执。`assurance/` 处理隔离、独立审验和证据追溯。`app/` 提供入口和业务演练。调度库格式现为版本 2（`reservations` 区分整单/份额并记录区间起点，新增 `share_entries` 逐笔账本）。
