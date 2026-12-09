import mysql from 'mysql2/promise';
import {databaseConnection} from '../server/config/bootstrap.js';

// 只读连通性检查；不输出连接配置、密码或完整数据库错误。
let connection: mysql.Connection | undefined;
try {
  connection = await mysql.createConnection({...databaseConnection(), connectTimeout: 15000});
  const [version] = await connection.query('SELECT VERSION() AS version, DATABASE() AS database_name');
  const [tables] = await connection.query('SELECT TABLE_NAME AS table_name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME');
  const [tls] = await connection.query("SHOW SESSION STATUS LIKE 'Ssl_cipher'");
  console.log(JSON.stringify({connected: true, version, tls, tables}));
} catch (error) {
  const code = (error as {code?: string}).code;
  console.error(JSON.stringify({connected: false, code: code ?? 'DATABASE_CHECK_FAILED'}));
  process.exitCode = 1;
} finally {
  await connection?.end();
}
