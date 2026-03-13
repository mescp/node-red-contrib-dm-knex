# node-red-contrib-dm-knex

Node-RED 自定义节点，用于对接**达梦数据库（DM Database）**，基于 [knex](https://knexjs.org/) + [knex-dm](https://www.npmjs.com/package/knex-dm) 实现。

## 节点列表

| 节点 | 类型 | 说明 |
|------|------|------|
| `dm-knex-config` | 配置节点 | 管理数据库连接和连接池，可被多个 `dm-knex` 节点共享 |
| `dm-knex` | 功能节点 | 执行查询或 DML 语句，支持 SQL 模式和 Knex Builder 模式 |

---

## 依赖

```json
"knex": "^3.1.0",
"knex-dm": "^1.0.46190"
```

> `knex-dm` 内部依赖 `dmdb`（达梦官方 Node.js 驱动），需确保系统已安装达梦客户端动态库。

---

## dm-knex-config — 连接配置节点

### 配置说明

| 属性 | 默认值 | 说明 |
|------|--------|------|
| 主机 (host) | `localhost` | 数据库主机地址 |
| 端口 (port) | `5236` | 数据库端口 |
| 用户名 | — | 加密存储（Node-RED credentials） |
| 密码 | — | 加密存储（Node-RED credentials） |
| Schema | （空） | 默认 Schema，不填则与用户名相同 |
| 最小连接数 (poolMin) | `0` | 推荐 0，空闲连接可被完全回收 |
| 最大连接数 (poolMax) | `10` | 并发连接上限 |
| 获取超时 (acquireTimeout) | `60000` | 等待可用连接的最长时间（ms） |
| 字符串返回 (fetchAsString) | （空） | 指定类型以字符串返回，如 `NUMBER,CLOB` |
| 兼容模式 (compatible) | `mysql` | 结果格式兼容模式，可选 `mysql`（默认）或 `oracle` |

### 连接池机制

- 连接池基于 [tarn.js](https://github.com/vincit/tarn.js)（knex 内置）
- **懒初始化**：首次有查询请求时才建立连接池，不在 Node-RED 启动时占用连接
- **共享复用**：多个 `dm-knex` 节点引用同一个 `dm-knex-config`，共享同一连接池
- **优雅关闭**：流程重新部署时自动调用 `knex.destroy()`，等待所有连接释放

---

## dm-knex — 查询/执行节点

### 输入

| 属性 | 说明 |
|------|------|
| `msg.payload` | 上游传入数据，可在 SQL 模板或 Knex 代码中引用 |
| `msg.*` | 任意字段均可通过 `{{msg.xxx}}` 或 `msg.xxx` 引用 |

### 输出

| 属性 | 类型 | 说明 |
|------|------|------|
| `msg.payload` | `array` \| `object` | 查询：行对象数组；执行：`{ rowsAffected: n }` |
| `msg.dm_rowCount` | `number` | 查询模式下的实际返回行数 |
| `msg.dm_sql` | `string` | SQL 模式下变量替换后的实际执行语句（调试用） |

输出字段可通过节点配置的「输出到」自定义（默认 `msg.payload`）。

### 操作类型

| 操作 | 说明 |
|------|------|
| **查询 (Query)** | 返回结果集行数组，受最大行数限制（默认 200） |
| **执行 (Execute)** | 执行 INSERT / UPDATE / DELETE，返回影响行数 |

### 模式一：SQL 语句

在编辑区直接写达梦原生 SQL，支持 `{{msg.xxx}}` Mustache 风格变量替换：

```sql
-- 查询示例
SELECT ID, NAME, EMAIL
FROM "MI_FLOW_DEV"."USERS"
WHERE DEPT_ID = {{msg.payload.deptId}}
  AND STATUS = '{{msg.payload.status}}'
ORDER BY CREATE_TIME DESC
```

```sql
-- 更新示例
UPDATE "MI_FLOW_DEV"."USERS"
SET NAME = '{{msg.payload.name}}',
    UPDATE_TIME = SYSDATE
WHERE ID = '{{msg.payload.id}}'
```

> ⚠️ **安全提示**：`{{变量}}` 替换是字符串拼接，适用于可信内部数据。处理用户输入建议使用 Knex Builder 模式（参数化绑定）。

### 模式二：Knex Builder

在编辑区写 JavaScript，通过 knex API 构建查询，参数自动参数化绑定，防止 SQL 注入。代码在 `vm.runInContext` 沙箱中执行，使用 `return` 返回 query builder 或 Promise。

**可用变量：**

| 变量 | 说明 |
|------|------|
| `knex` | 当前连接的 knex 实例 |
| `msg` | 当前 Node-RED 消息对象 |
| `console` | `console.log/warn/error`（输出到 Node-RED 日志） |

**分页查询示例：**

```javascript
return knex('"MI_FLOW_DEV"."USERS"')
  .where('DEPT_ID', msg.payload.deptId)
  .where('STATUS', 1)
  .orderBy('CREATE_TIME', 'desc')
  .limit(msg.payload.pageSize || 20)
  .offset((msg.payload.page || 0) * 20)
  .select(['ID', 'NAME', 'EMAIL']);
```

**更新示例：**

```javascript
return knex('"MI_FLOW_DEV"."USERS"')
  .where('ID', msg.payload.id)
  .update({
    NAME:        msg.payload.name,
    UPDATE_TIME: knex.fn.now(),
  });
```

**原生 SQL（Knex Builder 模式中）：**

```javascript
return knex.raw(
  'SELECT * FROM "MI_FLOW_DEV"."USERS" WHERE ID = ?',
  [msg.payload.id]
);
```

### 最大行数

查询模式下，结果集超过「最大行数」（默认 200）将自动截断，并在 Node-RED 日志中发出 warn。可在节点配置中修改此限制。

### 全屏编辑器

SQL 语句和 Knex Builder 编辑区右上角均有「全屏」按钮，点击后展开全屏暗色编辑器，适合编写较长 SQL 或复杂代码。  
- `Ctrl+Enter` / `Cmd+Enter`：确认并写回  
- `Esc`：取消

---

## 兼容模式说明

`compatible` 配置影响 `knex.raw()` 结果格式：

| 模式 | `knex.raw()` 返回格式 | 适用场景 |
|------|----------------------|---------|
| `mysql`（默认） | `[[rows], fields]` | 推荐，符合 knex-dm 主流用法 |
| `oracle` | `[rows]` | 兼容 Oracle 风格 |

---

## 目录结构

```
node-red-contrib-dm-knex/
├── dm-knex-config.js    # 配置节点 JS（连接池管理）
├── dm-knex-config.html  # 配置节点 UI
├── dm-knex.js           # 工作节点 JS
├── dm-knex.html         # 工作节点 UI
└── package.json         # 节点包声明
```
