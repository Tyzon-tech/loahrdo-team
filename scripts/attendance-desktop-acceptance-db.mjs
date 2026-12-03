import { randomBytes, randomUUID, scryptSync } from "node:crypto";
import { readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import mysql from "mysql2/promise";

const directory = await realpath(process.argv[2] || "");
const parent = await realpath(
  path.join(process.env.LOCALAPPDATA || "", "LOA", "attendance-desktop"),
);
if (
  path.dirname(directory).toLowerCase() !== parent.toLowerCase() ||
  !path.basename(directory).startsWith("acceptance-")
) {
  throw new Error("Use a private attendance-desktop/acceptance-* directory outside the web root.");
}
const marker = randomBytes(8).toString("hex");
const database = `loa_attendance_test_${marker}`;
const user = `loa_accept_${marker}`;
const password = randomBytes(32).toString("base64url");
const accountPassword = randomBytes(32).toString("base64url");
const email = "attendance.acceptance@lyceumalabang.edu.ph";
const stateFile = path.join(directory, "isolated-db.json");
const root = await mysql.createConnection({
  host: process.env.ATTENDANCE_TEST_DB_HOST || "127.0.0.1",
  port: Number(process.env.ATTENDANCE_TEST_DB_PORT || 3306),
  user: process.env.ATTENDANCE_TEST_DB_USER || "root",
  password: process.env.ATTENDANCE_TEST_DB_PASSWORD || "",
  multipleStatements: true,
});
let created = false;
try {
  await root.query(
    `CREATE DATABASE ${mysql.escapeId(database)} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`,
  );
  created = true;
  await root.changeUser({ database });
  const schema = await readFile(new URL("./schema.sql", import.meta.url), "utf8");
  await root.query(schema);
  for (const migration of [
    "20261124-attendance-sheets-sync.sql",
    "20261127-leave-working-day-calendar.sql",
    "20261201-attendance-workbook-sync-audit.sql",
    "20261201-attendance-workbook-registry.sql",
    "20261202-attendance-workbook-connector.sql",
    "20261203-attendance-workbook-launch.sql",
    "20261204-attendance-excel-devices.sql",
  ]) {
    await root.query(await readFile(new URL(`./migrations/${migration}`, import.meta.url), "utf8"));
  }
  const salt = randomBytes(16);
  const hashed = scryptSync(accountPassword, salt, 64, {
    N: 16384,
    r: 8,
    p: 1,
    maxmem: 64 * 1024 * 1024,
  });
  const passwordHash = `scrypt$16384$8$1$${salt.toString("base64url")}$${hashed.toString("base64url")}`;
  await root.query(
    "INSERT INTO users (id,name,email,password_hash,role,is_super_admin) VALUES (?,?,?,?, 'admin',1)",
    [randomUUID(), "Disposable Attendance Admin", email, passwordHash],
  );
  await root.query(
    `CREATE USER ${root.escape(user)}@'127.0.0.1' IDENTIFIED BY ${root.escape(password)}`,
  );
  await root.query(
    `GRANT SELECT,INSERT,UPDATE,DELETE ON ${mysql.escapeId(database)}.* TO ${root.escape(user)}@'127.0.0.1'`,
  );
  const probe = await mysql.createConnection({
    host: "127.0.0.1",
    port: Number(process.env.ATTENDANCE_TEST_DB_PORT || 3306),
    user,
    password,
    database,
  });
  try {
    const [rows] = await probe.query("SELECT DATABASE() AS selected, COUNT(*) AS users FROM users");
    if (rows[0]?.selected !== database || Number(rows[0]?.users) !== 1)
      throw new Error("Isolated account verification failed.");
  } finally {
    await probe.end();
  }
  await writeFile(
    stateFile,
    JSON.stringify({
      database,
      user,
      password,
      accountEmail: email,
      accountPassword,
      host: "127.0.0.1",
      port: Number(process.env.ATTENDANCE_TEST_DB_PORT || 3306),
    }),
    { flag: "wx", mode: 0o600 },
  );
  console.log(
    `Isolated acceptance database ready: ${database}. Credentials stored privately; no production database selected.`,
  );
} catch (error) {
  if (created) {
    await root.query(`DROP DATABASE ${mysql.escapeId(database)}`);
    await root.query(`DROP USER IF EXISTS ${root.escape(user)}@'127.0.0.1'`);
  }
  throw error;
} finally {
  await root.end();
}
