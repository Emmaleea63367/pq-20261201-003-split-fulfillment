# 备用出库调度安全

这是一个离线演练工具。调度员创建合成出库工单，独立组织核准，值班人员把工单预约到已取证的终端。终端用独立的本地状态生成合成凭单和签名回执。项目不连接业务网络、传感器或实际出库设备。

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

`core/` 管理 SQLite、经办身份和签名契约。`terminal/` 管理配置、终端观测及模拟设备。`dispatch/` 负责工单、预约、许可及回执。`assurance/` 处理隔离、独立审验和证据追溯。`app/` 提供入口和业务演练。
