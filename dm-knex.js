'use strict';

const vm = require('vm');

module.exports = function (RED) {

    function DmNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;

        node.server      = RED.nodes.getNode(config.server);
        node.mode        = config.mode || 'sql';         // 'sql' | 'knex'
        node.operation   = config.operation || 'query';  // 'query' | 'execute'
        node.sqlTemplate = config.sqlTemplate || '';
        node.knexCode    = config.knexCode || '';
        node.outputField = config.outputField || 'payload';
        node.maxRows     = parseInt(config.maxRows) || 200;

        if (!node.server) {
            node.status({ fill: 'red', shape: 'ring', text: '未配置数据库连接' });
            return;
        }

        node.status({ fill: 'grey', shape: 'dot', text: '就绪' });

        node.on('input', function (msg, send, done) {
            // 兼容 Node-RED 0.x / 1.x API 差异
            send = send || function () { node.send.apply(node, arguments); };
            done = done || function (err) { if (err) { node.error(err, msg); } };

            node.status({ fill: 'blue', shape: 'dot', text: '执行中...' });

            runQuery(node, msg)
                .then(function (result) {
                    if (result._skip) {
                        node.status({ fill: 'grey', shape: 'dot', text: '已跳过' });
                        done();
                        return;
                    }
                    msg[node.outputField] = result.data;
                    if (result.rowCount !== undefined) {
                        msg.dm_rowCount = result.rowCount;
                    }
                    if (result.sql !== undefined) {
                        msg.dm_sql = result.sql;
                    }
                    node.status({ fill: 'green', shape: 'dot', text: result.statusText });
                    send(msg);
                    done();
                })
                .catch(function (err) {
                    node.status({ fill: 'red', shape: 'dot', text: String(err.message).slice(0, 60) });
                    done(err);
                });
        });
    }

    // ─── 主执行入口 ───────────────────────────────────────────────────────────────

    async function runQuery(node, msg) {
        const knex       = node.server.getKnex();
        const compatible = node.server.compatible || '';

        if (node.mode === 'sql') {
            return runSqlMode(node, knex, msg, compatible);
        }
        return runKnexMode(node, knex, msg, compatible);
    }

    // ─── SQL 模式 ─────────────────────────────────────────────────────────────────

    /**
     * 校验 SQL 语句类型与操作类型是否一致。
     * 取 SQL 首个有效关键字（跳过行注释），依据 operation 判断是否合法。
     * @param {string} sql
     * @param {string} operation  'query' | 'execute'
     */
    function validateSqlOperation(sql, operation) {
        // 跳过行注释（-- ...\n），提取首个非空词
        const stripped = sql.replace(/--[^\n]*/g, '');
        const match    = stripped.match(/\b(SELECT|UPDATE|INSERT|DELETE|MERGE)\b/i);
        if (!match) return; // 无法识别则不拦截

        const keyword = match[1].toUpperCase();

        if (operation === 'query' && /^(UPDATE|INSERT|DELETE|MERGE)$/.test(keyword)) {
            throw new Error('query 操作不允许执行写操作语句 (UPDATE/INSERT/DELETE/MERGE)');
        }
        if (operation === 'execute' && keyword === 'SELECT') {
            throw new Error('execute 操作不允许执行查询语句 (SELECT)');
        }
    }

    async function runSqlMode(node, knex, msg, compatible) {
        const sql = renderTemplate(node.sqlTemplate, msg);

        validateSqlOperation(sql, node.operation);

        if (node.operation === 'query') {
            const raw  = await knex.raw(sql);
            let   rows = extractRows(raw, compatible);

            if (rows.length > node.maxRows) {
                node.warn('结果集共 ' + rows.length + ' 行，已按最大行数 '
                    + node.maxRows + ' 截断');
                rows = rows.slice(0, node.maxRows);
            }

            return {
                data:       rows,
                rowCount:   rows.length,
                sql:        sql,
                statusText: '查询: ' + rows.length + ' 行',
            };
        }

        // execute
        // knex-dm 的 processResponse 对 'raw' method 只返回 response.rows（DML 时为 []），
        // obj.rowsAffected 虽在内部正确赋值但未透传。
        // 解决方案：直接借用连接池底层连接执行 DML，完整获取 rowsAffected 后归还连接。
        const conn = await knex.client.acquireConnection();
        try {
            const finalSql = knex.client.sqlTransformer
                ? knex.client.sqlTransformer(sql) : sql;
            const result   = await conn.executeAsync(finalSql, [], { autoCommit: true });
            const affected = (result && typeof result.rowsAffected === 'number')
                ? result.rowsAffected : 0;
            return {
                data:       { rowsAffected: affected },
                sql:        sql,
                statusText: '执行: 影响 ' + affected + ' 行',
            };
        } finally {
            await knex.client.releaseConnection(conn);
        }
    }

    // ─── Knex Builder 模式（vm 沙箱） ────────────────────────────────────────────

    async function runKnexMode(node, knex, msg, compatible) {
        // 向沙箱注入 knex 实例、msg 以及 Promise（跨 realm 需显式注入）
        const sandbox = vm.createContext({
            knex,
            msg,
            Promise,
            console: {
                log:   (...a) => node.debug(a.join(' ')),
                warn:  (...a) => node.warn(a.join(' ')),
                error: (...a) => node.error(a.join(' ')),
            },
        });

        // 将用户代码包裹在 async 函数中，用户通过 return 返回 query builder 或结果
        const wrappedCode = '(async function(knex, msg) {\n' + node.knexCode + '\n})(knex, msg)';

        // 通过 knex 'query' 事件捕获首条实际执行的 SQL（含 ? 占位符）
        let capturedSql;
        const onQuery = (q) => { if (!capturedSql) capturedSql = q.sql; };
        knex.on('query', onQuery);

        // vm.runInContext 返回 async IIFE 的 Promise；
        // 注意：vm timeout 仅限同步阶段，异步超时由 DB 驱动自身超时控制
        let result;
        try {
            const resultPromise = vm.runInContext(wrappedCode, sandbox);
            result              = await resultPromise;
        } finally {
            knex.removeListener('query', onQuery);
        }

        if (result === false || result === null || result === undefined) {
            return { _skip: true };
        }

        if (node.operation === 'query') {
            let rows = Array.isArray(result) ? result : (result != null ? [result] : []);

            if (rows.length > node.maxRows) {
                node.warn('结果集共 ' + rows.length + ' 行，已按最大行数 '
                    + node.maxRows + ' 截断');
                rows = rows.slice(0, node.maxRows);
            }

            return {
                data:       rows,
                rowCount:   rows.length,
                sql:        capturedSql,
                statusText: '查询: ' + rows.length + ' 行',
            };
        }

        // execute：knex update/insert/delete 返回影响行数（number）
        const affected = typeof result === 'number'
            ? result
            : extractAffected(result, compatible);

        return {
            data:       { rowsAffected: affected },
            sql:        capturedSql,
            statusText: '执行: 影响 ' + affected + ' 行',
        };
    }

    // ─── 工具函数 ─────────────────────────────────────────────────────────────────

    /**
     * Mustache 风格变量替换：{{msg.payload.xxx}} → 实际值
     * 路径从 { msg } 根对象出发，例如 {{msg.payload.id}} → msg.payload.id
     */
    function renderTemplate(template, msg) {
        return template.replace(/\{\{([^}]+)\}\}/g, function (_, expr) {
            const val = getByPath(expr.trim(), { msg });
            return (val === null || val === undefined) ? '' : String(val);
        });
    }

    function getByPath(dotPath, ctx) {
        return dotPath.split('.').reduce(function (o, k) {
            return (o != null) ? o[k] : undefined;
        }, ctx);
    }

    /**
     * 从 knex.raw() 原始结果中提取行数组。
     * knex-dm 默认（oracle compat）：返回行数组本身 [row, ...]
     * knex-dm mysql compat：返回 [[row, ...], fields]
     */
    function extractRows(raw, compatible) {
        if (!raw) return [];

        if (compatible === 'mysql') {
            if (Array.isArray(raw) && Array.isArray(raw[0])) return raw[0];
        }

        if (Array.isArray(raw)) return raw;
        if (raw && Array.isArray(raw.rows)) return raw.rows;
        return [];
    }

    /**
     * 从 knex.raw() 原始结果中提取影响行数。
     */
    function extractAffected(raw, compatible) {
        if (raw === null || raw === undefined) return 0;
        if (typeof raw === 'number') return raw;

        if (compatible === 'mysql') {
            // mysql compat: [{affectedRows: n, ...}, fieldPacket]
            if (Array.isArray(raw) && raw[0]) {
                if (typeof raw[0].affectedRows === 'number') return raw[0].affectedRows;
                if (typeof raw[0].rowsAffected === 'number') return raw[0].rowsAffected;
            }
        }

        // oracle compat
        if (typeof raw.rowsAffected === 'number') return raw.rowsAffected;
        if (typeof raw.affectedRows  === 'number') return raw.affectedRows;
        if (Array.isArray(raw) && typeof raw[0] === 'number') return raw[0];
        return 0;
    }

    RED.nodes.registerType('dm-knex', DmNode);
};
