'use strict';

module.exports = function (RED) {
    function DmConfigNode(n) {
        RED.nodes.createNode(this, n);
        const node = this;

        node.host            = n.host || 'localhost';
        node.port            = parseInt(n.port) || 5236;
        node.schema          = n.schema || '';
        node.poolMin         = parseInt(n.poolMin) || 0;
        node.poolMax         = parseInt(n.poolMax) || 10;
        node.acquireTimeout  = parseInt(n.acquireTimeout) || 60000;
        node.compatible      = (n.compatible !== undefined && n.compatible !== null) ? n.compatible : 'mysql';
        node.fetchAsString   = n.fetchAsString
            ? n.fetchAsString.split(',').map(s => s.trim().toUpperCase()).filter(Boolean)
            : [];

        node._knex = null;

        /**
         * 懒初始化：首次调用时创建 knex 实例和连接池
         */
        node.getKnex = function () {
            if (!node._knex) {
                const knex   = require('knex');
                const knexDm = require('knex-dm');

                const connConfig = {
                    connectString: node.host + ':' + node.port,
                    user:          node.credentials.user,
                    password:      node.credentials.password,
                };

                if (node.schema) {
                    connConfig.schema = node.schema;
                }

                const config = {
                    client:                   knexDm,
                    connection:               connConfig,
                    pool: {
                        min: node.poolMin,
                        max: node.poolMax,
                    },
                    acquireConnectionTimeout: node.acquireTimeout,
                };

                if (node.fetchAsString.length > 0) {
                    config.fetchAsString = node.fetchAsString;
                }

                if (node.compatible) {
                    config.compatible = node.compatible;
                }

                node._knex = knex(config);
                node.log('DM 连接池已初始化: ' + node.host + ':' + node.port
                    + ' (min=' + node.poolMin + ', max=' + node.poolMax + ')');
            }
            return node._knex;
        };

        // 流程重新部署时优雅关闭连接池
        node.on('close', function (done) {
            if (node._knex) {
                node._knex.destroy()
                    .then(function () {
                        node._knex = null;
                        node.log('DM 连接池已销毁');
                        done();
                    })
                    .catch(function (err) {
                        node.warn('销毁连接池时出错: ' + err.message);
                        node._knex = null;
                        done();
                    });
            } else {
                done();
            }
        });
    }

    RED.nodes.registerType('dm-knex-config', DmConfigNode, {
        credentials: {
            user:     { type: 'text' },
            password: { type: 'password' },
        },
    });
};
