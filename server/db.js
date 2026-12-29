import 'dotenv/config';
import mysql from 'mysql2/promise';

const { DB_HOST, DB_USER, DB_PASS, DB_NAME, DB_PORT } = process.env;

const sslConfig = process.env.DB_SSL === 'true'
    ? { rejectUnauthorized: process.env.DB_SSL_REJECT_UNAUTHORIZED !== 'false' }
    : undefined;

const connectionLimit = Math.max(1, Number.parseInt(process.env.DB_CONNECTION_LIMIT, 10) || 5);
const maxIdle = Math.max(1, Number.parseInt(process.env.DB_MAX_IDLE, 10) || connectionLimit);

// Connection Pool with automatic recovery and TCP keep-alive for remote MySQL
const pool = mysql.createPool({
    host: DB_HOST,
    user: DB_USER,
    password: DB_PASS,
    database: DB_NAME,
    port: DB_PORT || 3306,
    timezone: 'Z',
    dateStrings: ['DATE'],
    waitForConnections: true,
    connectionLimit,
    maxIdle,
    idleTimeout: 60000,
    queueLimit: 50,
    connectTimeout: 10000,
    enableKeepAlive: true,
    keepAliveInitialDelay: 10000,
    ssl: sslConfig
});

pool.on('error', (err) => {
    console.error('[MySQL Pool Error]', err?.code || err?.message || err);
});

export { pool };
export default pool;

// Definición secuencial y versionada de migraciones
export const MIGRATIONS = [
    {
        version: '001_core_tables',
        description: 'Creación de tablas maestras del sistema',
        run: async (connection) => {
            const tables = [
                `CREATE TABLE IF NOT EXISTS users (
                    id INT AUTO_INCREMENT PRIMARY KEY,
                    username VARCHAR(50) UNIQUE NOT NULL,
                    email VARCHAR(150) UNIQUE NULL,
                    password VARCHAR(255) NOT NULL,
                    role ENUM('admin', 'user') DEFAULT 'user',
                    isActive TINYINT(1) DEFAULT 1,
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                )`,
                `CREATE TABLE IF NOT EXISTS categories (
                    id INT AUTO_INCREMENT PRIMARY KEY,
                    name VARCHAR(100) UNIQUE NOT NULL,
                    unit_type ENUM('units', 'pounds', 'baskets') DEFAULT 'units'
                )`,
                `CREATE TABLE IF NOT EXISTS document_types (
                    id INT AUTO_INCREMENT PRIMARY KEY,
                    name VARCHAR(100) UNIQUE NOT NULL
                )`,
                `CREATE TABLE IF NOT EXISTS products (
                    id VARCHAR(50) PRIMARY KEY,
                    sku VARCHAR(50) UNIQUE NOT NULL,
                    description TEXT,
                    category VARCHAR(100),
                    price DECIMAL(15, 3) DEFAULT 0.000,
                    stockUnits INT DEFAULT 0,
                    stockPounds DECIMAL(15, 3) DEFAULT 0.000,
                    stockBaskets INT DEFAULT 0,
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                )`,
                `CREATE TABLE IF NOT EXISTS inventory_adjustments (
                    id VARCHAR(50) PRIMARY KEY,
                    productId VARCHAR(50) NOT NULL,
                    previousUnits INT DEFAULT 0,
                    previousPounds DECIMAL(15, 3) DEFAULT 0.000,
                    previousBaskets INT DEFAULT 0,
                    countedUnits INT DEFAULT 0,
                    countedPounds DECIMAL(15, 3) DEFAULT 0.000,
                    countedBaskets INT DEFAULT 0,
                    reason VARCHAR(500) NOT NULL,
                    auditUser VARCHAR(50) NOT NULL,
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    INDEX idx_inventory_adjustments_product (productId),
                    FOREIGN KEY (productId) REFERENCES products(id)
                )`,
                `CREATE TABLE IF NOT EXISTS movements (
                    id VARCHAR(50) PRIMARY KEY,
                    type ENUM('in', 'out') NOT NULL,
                    equipment VARCHAR(100),
                    carrier VARCHAR(100),
                    seal VARCHAR(100),
                    refType VARCHAR(100),
                    refNumber VARCHAR(100),
                    date DATE,
                    timeStart TIME,
                    timeEnd TIME,
                    auditUser VARCHAR(50),
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                )`,
                `CREATE TABLE IF NOT EXISTS movement_items (
                    id INT AUTO_INCREMENT PRIMARY KEY,
                    movementId VARCHAR(50),
                    productId VARCHAR(50),
                    temperature DECIMAL(5, 2),
                    qtyUnits INT DEFAULT 0,
                    qtyPounds DECIMAL(15, 3) DEFAULT 0.000,
                    qtyBaskets INT DEFAULT 0,
                    FOREIGN KEY (movementId) REFERENCES movements(id) ON DELETE CASCADE,
                    FOREIGN KEY (productId) REFERENCES products(id)
                )`,
                `CREATE TABLE IF NOT EXISTS services (
                    id INT AUTO_INCREMENT PRIMARY KEY,
                    movementId VARCHAR(50),
                    description TEXT,
                    quantity DECIMAL(15, 3) DEFAULT 1.000,
                    unitPrice DECIMAL(15, 4) DEFAULT 0.0000,
                    value DECIMAL(15, 2) DEFAULT 0.00,
                    FOREIGN KEY (movementId) REFERENCES movements(id) ON DELETE CASCADE
                )`,
                `CREATE TABLE IF NOT EXISTS settings (
                    id INT PRIMARY KEY DEFAULT 1,
                    name VARCHAR(255) DEFAULT 'Inventario Pro',
                    logo LONGTEXT
                )`,
                `CREATE TABLE IF NOT EXISTS roles (
                    id INT AUTO_INCREMENT PRIMARY KEY,
                    name VARCHAR(50) UNIQUE NOT NULL,
                    description VARCHAR(255),
                    permissions LONGTEXT,
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                )`,
                `CREATE TABLE IF NOT EXISTS system_logs (
                    id VARCHAR(50) PRIMARY KEY,
                    userId INT NULL,
                    username VARCHAR(50) NOT NULL,
                    action VARCHAR(50) NOT NULL,
                    module VARCHAR(50) NOT NULL,
                    details TEXT NOT NULL,
                    ip_address VARCHAR(50),
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    INDEX idx_system_logs_module (module),
                    INDEX idx_system_logs_created (created_at)
                )`,
                `CREATE TABLE IF NOT EXISTS active_sessions (
                    id VARCHAR(50) PRIMARY KEY,
                    userId INT NOT NULL,
                    username VARCHAR(50) NOT NULL,
                    ip_address VARCHAR(50),
                    user_agent VARCHAR(255),
                    last_activity TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    INDEX idx_active_sessions_user (userId)
                )`,
                `CREATE TABLE IF NOT EXISTS notifications (
                    id VARCHAR(50) PRIMARY KEY,
                    userId INT NULL,
                    title VARCHAR(150) NOT NULL,
                    message TEXT NOT NULL,
                    type ENUM('info', 'warning', 'success', 'danger') DEFAULT 'info',
                    isRead TINYINT(1) DEFAULT 0,
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    INDEX idx_notifications_user (userId)
                )`,
                `CREATE TABLE IF NOT EXISTS versions (
                    id VARCHAR(50) PRIMARY KEY,
                    version VARCHAR(20) NOT NULL,
                    date DATE NOT NULL,
                    description TEXT NOT NULL,
                    changes LONGTEXT,
                    author VARCHAR(50) DEFAULT 'Sistema',
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                )`,
                `CREATE TABLE IF NOT EXISTS daily_cuts (
                    id VARCHAR(50) PRIMARY KEY,
                    startDate DATE NOT NULL,
                    endDate DATE NOT NULL,
                    clientName VARCHAR(255) DEFAULT 'Avícola Salvadoreña S.A. DE C.V.',
                    status ENUM('draft', 'closed') DEFAULT 'closed',
                    isLocked TINYINT(1) DEFAULT 1,
                    congeladosData LONGTEXT NOT NULL,
                    preparadosData LONGTEXT NOT NULL,
                    servicesData LONGTEXT NOT NULL,
                    totalsData LONGTEXT NOT NULL,
                    created_by VARCHAR(50) NOT NULL,
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                    INDEX idx_daily_cuts_dates (startDate, endDate)
                )`,
                `CREATE TABLE IF NOT EXISTS insurance_cuts (
                    id VARCHAR(50) PRIMARY KEY,
                    startDate DATE NULL,
                    cutoffDate DATE NOT NULL,
                    premiumRate DECIMAL(10, 4) DEFAULT 0.10,
                    isLocked TINYINT(1) DEFAULT 1,
                    rowsData LONGTEXT NOT NULL,
                    totalsData LONGTEXT NOT NULL,
                    created_by VARCHAR(50) NOT NULL,
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                    INDEX idx_insurance_cuts_dates (cutoffDate)
                )`
            ];
            for (const sql of tables) {
                await connection.query(sql);
            }
        }
    },
    {
        version: '002_user_and_version_columns',
        description: 'Columnas extendidas para RBAC y control de cambios',
        run: async (connection) => {
            const addColIfMissing = async (table, colDef, colName) => {
                const [cols] = await connection.query(`SHOW COLUMNS FROM ${table} LIKE ?`, [colName]);
                if (cols.length === 0) {
                    await connection.query(`ALTER TABLE ${table} ADD COLUMN ${colDef}`);
                }
            };

            await addColIfMissing('users', 'isActive TINYINT(1) DEFAULT 1 AFTER role', 'isActive');
            await addColIfMissing('users', 'permissions LONGTEXT NULL AFTER isActive', 'permissions');
            await addColIfMissing('users', 'role_id INT NULL AFTER role', 'role_id');
            await addColIfMissing('users', 'last_login TIMESTAMP NULL AFTER isActive', 'last_login');
            await addColIfMissing('versions', 'changes LONGTEXT NULL AFTER description', 'changes');
            await addColIfMissing('versions', "author VARCHAR(50) DEFAULT 'Sistema' AFTER changes", 'author');
        }
    },
    {
        version: '003_performance_indexes',
        description: 'Índices optimizados para consultas operativas',
        run: async (connection) => {
            const addIndexIfMissing = async (table, indexName, colList) => {
                const [indexes] = await connection.query(`SHOW INDEX FROM ${table} WHERE Key_name = ?`, [indexName]);
                if (indexes.length === 0) {
                    await connection.query(`CREATE INDEX ${indexName} ON ${table} (${colList})`);
                }
            };

            await addIndexIfMissing('movements', 'idx_movements_date', 'date');
            await addIndexIfMissing('movements', 'idx_movements_type', 'type');
            await addIndexIfMissing('products', 'idx_products_sku', 'sku');
            await addIndexIfMissing('products', 'idx_products_category', 'category');
            await addIndexIfMissing('system_logs', 'idx_system_logs_created', 'created_at');
        }
    },
    {
        version: '004_seed_defaults',
        description: 'Sembrado de configuración base y roles por defecto',
        run: async (connection) => {
            await connection.query(`INSERT IGNORE INTO settings (id, name) VALUES (1, 'Inventario Pro')`);

            const [roleRows] = await connection.query('SELECT COUNT(*) as count FROM roles');
            if (roleRows[0].count === 0) {
                const adminPermissions = JSON.stringify({
                    dashboard: { view: true },
                    products: { view: true, create: true, edit: true, delete: true, export: true },
                    'inventory-count': { view: true, create: true, edit: true, delete: true, export: true },
                    movements: { view: true, create: true, edit: true, delete: true, export: true },
                    insurance: { view: true, create: true, edit: true, delete: true, export: true },
                    summary: { view: true, export: true },
                    summary2: { view: true, create: true, edit: true, delete: true, export: true },
                    email: { view: true, create: true, edit: true, delete: true },
                    security: { view: true, create: true, edit: true, delete: true },
                    'security-users': { view: true, create: true, edit: true, delete: true, export: true },
                    'security-access': { view: true, edit: true },
                    'security-roles': { view: true, create: true, edit: true, delete: true },
                    'security-logs': { view: true, export: true },
                    'security-sessions': { view: true, delete: true },
                    'security-changelog': { view: true, create: true, delete: true },
                    'security-notifications': { view: true, create: true, delete: true },
                    'security-manual': { view: true },
                    settings: { view: true, edit: true }
                });

                const supervisorPermissions = JSON.stringify({
                    dashboard: { view: true },
                    products: { view: true, create: true, edit: true, delete: false, export: true },
                    'inventory-count': { view: true, create: true, edit: true, delete: false, export: true },
                    movements: { view: true, create: true, edit: true, delete: false, export: true },
                    insurance: { view: true, edit: true, delete: false, export: true },
                    summary: { view: true, export: true },
                    summary2: { view: true, edit: true, delete: false, export: true },
                    email: { view: true, create: true, edit: true, delete: true },
                    security: { view: false, create: false, edit: false, delete: false },
                    settings: { view: false, edit: false }
                });

                const warehousePermissions = JSON.stringify({
                    dashboard: { view: true },
                    products: { view: true, create: false, edit: false, delete: false, export: false },
                    'inventory-count': { view: true, create: true, edit: true, delete: false, export: false },
                    movements: { view: true, create: true, edit: false, delete: false, export: false },
                    insurance: { view: false, export: false },
                    summary: { view: false, export: false },
                    summary2: { view: false, export: false },
                    email: { view: true, create: true, edit: true, delete: false },
                    security: { view: false, create: false, edit: false, delete: false },
                    settings: { view: false, edit: false }
                });

                const auditorPermissions = JSON.stringify({
                    dashboard: { view: true },
                    products: { view: true, create: false, edit: false, delete: false, export: true },
                    'inventory-count': { view: true, create: false, edit: false, delete: false, export: true },
                    movements: { view: true, create: false, edit: false, delete: false, export: true },
                    insurance: { view: true, export: true },
                    summary: { view: true, export: true },
                    summary2: { view: true, export: true },
                    security: { view: true, create: false, edit: false, delete: false },
                    'security-logs': { view: true, export: true },
                    'security-sessions': { view: true, delete: false },
                    'security-changelog': { view: true, create: false, delete: false },
                    'security-manual': { view: true },
                    settings: { view: false, edit: false }
                });

                const queryRoles = `INSERT INTO roles (name, description, permissions) VALUES 
                    ('Administrador', 'Control total y configuración de todo el sistema', ?),
                    ('Supervisor', 'Gestión operativa completa de almacén y reportes', ?),
                    ('Almacenista', 'Captura de movimientos y conteo de inventario', ?),
                    ('Auditor', 'Consulta y verificación de bitácora y movimientos sin edición', ?)`;
                
                await connection.query(queryRoles, [adminPermissions, supervisorPermissions, warehousePermissions, auditorPermissions]);
            }

            const [catRows] = await connection.query('SELECT COUNT(*) as count FROM categories');
            if (catRows[0].count === 0) {
                await connection.query(`INSERT IGNORE INTO categories (name, unit_type) VALUES ('Frutas', 'pounds'), ('Vegetales', 'pounds'), ('Abarrotes', 'units')`);
            }

            const [docRows] = await connection.query('SELECT COUNT(*) as count FROM document_types');
            if (docRows[0].count === 0) {
                await connection.query(`INSERT IGNORE INTO document_types (name) VALUES ('Factura'), ('Remisión'), ('Orden de Compra')`);
            }
        }
    },
    {
        version: '005_services_qty_and_cut_permissions',
        description: 'Columnas quantity y unitPrice en tabla services y permisos de edición de cortes',
        run: async (connection) => {
            const addColIfMissing = async (table, colDef, colName) => {
                const [cols] = await connection.query(`SHOW COLUMNS FROM ${table} LIKE ?`, [colName]);
                if (cols.length === 0) {
                    await connection.query(`ALTER TABLE ${table} ADD COLUMN ${colDef}`);
                }
            };
            await addColIfMissing('services', 'quantity DECIMAL(15, 3) DEFAULT 1.000 AFTER description', 'quantity');
            await addColIfMissing('services', 'unitPrice DECIMAL(15, 4) DEFAULT 0.0000 AFTER quantity', 'unitPrice');

            // Asegurar que los roles Administrador y Supervisor tengan permisos edit/delete en cortes
            const [roles] = await connection.query("SELECT id, name, permissions FROM roles WHERE name IN ('Administrador', 'Supervisor')");
            for (const role of roles) {
                try {
                    const perms = role.permissions ? JSON.parse(role.permissions) : {};
                    const isAdmin = role.name === 'Administrador';
                    perms.insurance = { ...(perms.insurance || {}), view: true, create: true, edit: true, delete: isAdmin, export: true };
                    perms.summary2 = { ...(perms.summary2 || {}), view: true, create: true, edit: true, delete: isAdmin, export: true };
                    await connection.query('UPDATE roles SET permissions = ? WHERE id = ?', [JSON.stringify(perms), role.id]);
                } catch {
                    // Ignorar si permissions no es JSON válido
                }
            }
        }
    },
    {
        version: '006_admin_cut_delete_permissions',
        description: 'Asegurar permisos explícitos create/edit/delete en summary2 e insurance para Administrador',
        run: async (connection) => {
            const [roles] = await connection.query("SELECT id, name, permissions FROM roles WHERE name IN ('Administrador', 'Supervisor')");
            for (const role of roles) {
                try {
                    const perms = role.permissions ? JSON.parse(role.permissions) : {};
                    const isAdmin = role.name === 'Administrador';
                    perms.insurance = { ...(perms.insurance || {}), view: true, create: true, edit: true, delete: isAdmin, export: true };
                    perms.summary2 = { ...(perms.summary2 || {}), view: true, create: true, edit: true, delete: isAdmin, export: true };
                    await connection.query('UPDATE roles SET permissions = ? WHERE id = ?', [JSON.stringify(perms), role.id]);
                } catch {
                    // Ignorar si permissions no es JSON válido
                }
            }
        }
    },
    {
        version: '007_align_cuts_and_versions_schema',
        description: 'Alinear columnas de cortes (title, customerName, warehouseName, DTE) y compatibilidad de tabla versions',
        run: async (connection) => {
            const addColIfMissing = async (table, colDef, colName) => {
                const [cols] = await connection.query(`SHOW COLUMNS FROM ${table} LIKE ?`, [colName]);
                if (cols.length === 0) {
                    await connection.query(`ALTER TABLE ${table} ADD COLUMN ${colDef}`);
                }
            };

            await addColIfMissing('daily_cuts', 'title VARCHAR(255) DEFAULT NULL AFTER id', 'title');
            await addColIfMissing('insurance_cuts', 'title VARCHAR(255) DEFAULT NULL AFTER id', 'title');
            await addColIfMissing('insurance_cuts', "customerName VARCHAR(255) DEFAULT 'AVICOLA SALVADOREÑA S.A. DE C.V.' AFTER title", 'customerName');
            await addColIfMissing('insurance_cuts', "warehouseName VARCHAR(255) DEFAULT 'ALMACENADORA LIL' AFTER customerName", 'warehouseName');

            const dteCols = [
                ['sipe_sale_id', 'sipe_sale_id INT DEFAULT NULL'],
                ['dte_codigo_generacion', 'dte_codigo_generacion VARCHAR(60) DEFAULT NULL'],
                ['dte_numero_control', 'dte_numero_control VARCHAR(60) DEFAULT NULL'],
                ['dte_sello_recepcion', 'dte_sello_recepcion VARCHAR(100) DEFAULT NULL'],
                ['dte_status', "dte_status VARCHAR(40) DEFAULT 'UNBILLED'"],
                ['dte_emitted_at', 'dte_emitted_at DATETIME DEFAULT NULL'],
                ['dte_payload', 'dte_payload LONGTEXT DEFAULT NULL']
            ];

            for (const table of ['daily_cuts', 'insurance_cuts']) {
                for (const [colName, colDef] of dteCols) {
                    await addColIfMissing(table, colDef, colName);
                }
            }

            await addColIfMissing('versions', 'date DATE NULL AFTER version', 'date');
            await addColIfMissing('versions', 'changes LONGTEXT NULL AFTER description', 'changes');
            await addColIfMissing('versions', "author VARCHAR(50) DEFAULT 'Sistema' AFTER changes", 'author');
        }
    },
    {
        version: '008_email_imap_smtp_module',
        description: 'Tablas y permisos para el módulo de Correo Corporativo IMAP/SMTP y envío de cortes/movimientos',
        run: async (connection) => {
            const addColIfMissing = async (table, colDef, colName) => {
                const [cols] = await connection.query(`SHOW COLUMNS FROM ${table} LIKE ?`, [colName]);
                if (cols.length === 0) {
                    await connection.query(`ALTER TABLE ${table} ADD COLUMN ${colDef}`);
                }
            };

            await connection.query(`
                CREATE TABLE IF NOT EXISTS user_email_accounts (
                    id VARCHAR(36) PRIMARY KEY,
                    userId INT NOT NULL,
                    email VARCHAR(150) NOT NULL,
                    password TEXT NOT NULL,
                    imap_host VARCHAR(150) DEFAULT 'box5644.bluehost.com',
                    imap_port INT DEFAULT 993,
                    imap_secure TINYINT(1) DEFAULT 1,
                    smtp_host VARCHAR(150) DEFAULT 'box5644.bluehost.com',
                    smtp_port INT DEFAULT 465,
                    smtp_secure TINYINT(1) DEFAULT 1,
                    created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
                    updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                    INDEX idx_userId (userId)
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
            `);

            await addColIfMissing('user_email_accounts', 'display_name VARCHAR(150) NULL AFTER email', 'display_name');
            await addColIfMissing('user_email_accounts', 'default_to VARCHAR(500) NULL AFTER smtp_secure', 'default_to');
            await addColIfMissing('user_email_accounts', 'default_cc VARCHAR(500) NULL AFTER default_to', 'default_cc');
            await addColIfMissing('user_email_accounts', 'signature TEXT NULL AFTER default_cc', 'signature');

            await connection.query(`
                CREATE TABLE IF NOT EXISTS email_send_history (
                    id VARCHAR(36) PRIMARY KEY,
                    userId INT NOT NULL,
                    username VARCHAR(100) NULL,
                    from_email VARCHAR(150) NOT NULL,
                    to_emails TEXT NOT NULL,
                    cc_emails TEXT NULL,
                    subject VARCHAR(255) NOT NULL,
                    entity_type VARCHAR(50) NULL,
                    entity_id VARCHAR(64) NULL,
                    attachments_meta LONGTEXT NULL,
                    message_id VARCHAR(255) NULL,
                    status VARCHAR(30) DEFAULT 'SENT',
                    error_message TEXT NULL,
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    INDEX idx_email_history_user (userId, created_at),
                    INDEX idx_email_history_entity (entity_type, entity_id)
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
            `);

            const [roles] = await connection.query(
                "SELECT id, name, permissions FROM roles WHERE name IN ('Administrador', 'Supervisor', 'Almacenista')"
            );
            for (const role of roles) {
                try {
                    const perms = role.permissions ? JSON.parse(role.permissions) : {};
                    if (perms.email === undefined) {
                        const isWarehouse = role.name === 'Almacenista';
                        perms.email = {
                            view: true,
                            create: true,
                            edit: true,
                            delete: !isWarehouse
                        };
                        await connection.query('UPDATE roles SET permissions = ? WHERE id = ?', [JSON.stringify(perms), role.id]);
                    }
                } catch {
                    // Ignorar si permissions no es JSON válido
                }
            }
        }
    },
    {
        version: '009_email_full_settings',
        description: 'Configuración avanzada de correo (auth_username, reply_to, TLS, CCO, firma HTML, preferencias, plantillas y contactos)',
        run: async (connection) => {
            const addColIfMissing = async (table, colDef, colName) => {
                const [cols] = await connection.query(`SHOW COLUMNS FROM ${table} LIKE ?`, [colName]);
                if (cols.length === 0) {
                    await connection.query(`ALTER TABLE ${table} ADD COLUMN ${colDef}`);
                }
            };

            await addColIfMissing('user_email_accounts', 'auth_username VARCHAR(150) NULL AFTER display_name', 'auth_username');
            await addColIfMissing('user_email_accounts', 'reply_to VARCHAR(150) NULL AFTER auth_username', 'reply_to');
            await addColIfMissing('user_email_accounts', 'imap_tls_reject_unauthorized TINYINT(1) DEFAULT 1 AFTER imap_secure', 'imap_tls_reject_unauthorized');
            await addColIfMissing('user_email_accounts', 'smtp_tls_reject_unauthorized TINYINT(1) DEFAULT 1 AFTER smtp_secure', 'smtp_tls_reject_unauthorized');
            await addColIfMissing('user_email_accounts', 'default_bcc VARCHAR(500) NULL AFTER default_cc', 'default_bcc');
            await addColIfMissing('user_email_accounts', 'signature_html LONGTEXT NULL AFTER signature', 'signature_html');
            await addColIfMissing('user_email_accounts', 'preferences_json LONGTEXT NULL AFTER signature_html', 'preferences_json');
            await addColIfMissing('user_email_accounts', 'templates_json LONGTEXT NULL AFTER preferences_json', 'templates_json');
            await addColIfMissing('user_email_accounts', 'contacts_json LONGTEXT NULL AFTER templates_json', 'contacts_json');
        }
    },
    {
        version: '010_user_assigned_email_and_login',
        description: 'Asignación única de correo electrónico por usuario (users.email) y sincronización con cuentas IMAP/SMTP',
        run: async (connection) => {
            const [cols] = await connection.query("SHOW COLUMNS FROM users LIKE 'email'");
            if (cols.length === 0) {
                await connection.query('ALTER TABLE users ADD COLUMN email VARCHAR(150) NULL AFTER username');
            }

            await connection.query("UPDATE users SET email = NULL WHERE email = ''");

            // Vincular automáticamente el correo configurado en user_email_accounts al usuario propietario si aún no tiene email asignado
            try {
                const [existingUsers] = await connection.query('SELECT id, email FROM users');
                const usedEmails = new Set(
                    (existingUsers || [])
                        .map((u) => String(u.email || '').trim().toLowerCase())
                        .filter(Boolean)
                );
                const usersWithoutEmail = new Set(
                    (existingUsers || [])
                        .filter((u) => !String(u.email || '').trim())
                        .map((u) => Number(u.id))
                );

                const [emailAccounts] = await connection.query(
                    'SELECT userId, email FROM user_email_accounts ORDER BY updated_at DESC'
                );
                for (const acc of emailAccounts || []) {
                    const uid = Number(acc.userId);
                    const clean = String(acc.email || '').trim().toLowerCase();
                    if (!clean || !usersWithoutEmail.has(uid) || usedEmails.has(clean)) continue;
                    await connection.query(
                        "UPDATE users SET email = ? WHERE id = ? AND (email IS NULL OR email = '')",
                        [clean, uid]
                    );
                    usedEmails.add(clean);
                    usersWithoutEmail.delete(uid);
                }
            } catch {
                // Continuar si user_email_accounts aún está vacía o en mocks de pruebas
            }

            const [userEmailIdx] = await connection.query("SHOW INDEX FROM users WHERE Key_name = 'idx_users_email'");
            if (userEmailIdx.length === 0) {
                try {
                    await connection.query('CREATE UNIQUE INDEX idx_users_email ON users (email)');
                } catch {
                    try {
                        await connection.query('CREATE INDEX idx_users_email ON users (email)');
                    } catch {
                        // Ignorar si ya existe otro índice sobre email
                    }
                }
            }

            try {
                const [accEmailIdx] = await connection.query("SHOW INDEX FROM user_email_accounts WHERE Key_name = 'idx_user_email_accounts_email'");
                if (accEmailIdx.length === 0) {
                    await connection.query('CREATE INDEX idx_user_email_accounts_email ON user_email_accounts (email)');
                }
            } catch {
                // Ignorar en entornos sin tabla user_email_accounts
            }
        }
    },
    {
        version: '011_enterprise_schema_integrity_and_reads',
        description: 'Formalización de esquema operativo, idempotency request_hash, notification_reads, effectiveDate en ajustes y unicidad en user_email_accounts',
        run: async (connection) => {
            const addColIfMissing = async (table, colName, colDef) => {
                const [cols] = await connection.query(`SHOW COLUMNS FROM ${table} LIKE ?`, [colName]);
                if (cols.length === 0) {
                    await connection.query(`ALTER TABLE ${table} ADD COLUMN ${colName} ${colDef}`);
                }
            };

            const hasIndex = async (table, indexName) => {
                const [rows] = await connection.query(
                    `SELECT 1 FROM INFORMATION_SCHEMA.STATISTICS
                     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?
                     LIMIT 1`,
                    [table, indexName]
                );
                return rows.length > 0;
            };

            await addColIfMissing('products', 'updated_at', 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP');
            await addColIfMissing('movements', 'updated_at', 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP');
            await addColIfMissing('inventory_adjustments', 'effectiveDate', 'DATE NULL');

            await connection.query(`
                CREATE TABLE IF NOT EXISTS system_config (
                    config_key VARCHAR(100) PRIMARY KEY,
                    config_value JSON NOT NULL,
                    updated_by VARCHAR(100) DEFAULT 'Sistema',
                    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
                )
            `);

            const { DEFAULT_CONTRACT_RATES } = await import('./utils/helpers.js');
            await connection.query(
                `INSERT IGNORE INTO system_config (config_key, config_value, updated_by) VALUES ('contract_rates', ?, 'Sistema')`,
                [JSON.stringify(DEFAULT_CONTRACT_RATES)]
            );

            await connection.query(`
                CREATE TABLE IF NOT EXISTS audit_logs (
                    id VARCHAR(50) PRIMARY KEY,
                    user_id INT NULL,
                    username VARCHAR(50) NOT NULL,
                    action VARCHAR(100) NOT NULL,
                    module VARCHAR(50) NOT NULL,
                    details TEXT NOT NULL,
                    metadata JSON DEFAULT NULL,
                    ip_address VARCHAR(50) DEFAULT NULL,
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    INDEX idx_audit_logs_module (module),
                    INDEX idx_audit_logs_created (created_at)
                )
            `);

            await connection.query(`
                CREATE TABLE IF NOT EXISTS idempotency_keys (
                    idempotency_key VARCHAR(100) PRIMARY KEY,
                    user_id INT NOT NULL,
                    method VARCHAR(10) NOT NULL,
                    endpoint VARCHAR(255) NOT NULL,
                    status_code INT NOT NULL,
                    response_body JSON NULL,
                    request_hash VARCHAR(64) NULL,
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    INDEX idx_idempotency_user_created (user_id, created_at)
                )
            `);
            await addColIfMissing('idempotency_keys', 'request_hash', 'VARCHAR(64) NULL AFTER response_body');

            await connection.query(`
                CREATE TABLE IF NOT EXISTS sync_tombstones (
                    entity_type VARCHAR(50) NOT NULL,
                    entity_id VARCHAR(50) NOT NULL,
                    deleted_by VARCHAR(50) DEFAULT 'Sistema',
                    deleted_at TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP(3),
                    PRIMARY KEY (entity_type, entity_id),
                    INDEX idx_sync_tombstones_deleted (deleted_at)
                )
            `);

            await connection.query(`
                CREATE TABLE IF NOT EXISTS notification_reads (
                    notification_id VARCHAR(50) NOT NULL,
                    user_id INT NOT NULL,
                    read_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    PRIMARY KEY (notification_id, user_id),
                    INDEX idx_notification_reads_user (user_id, read_at)
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
            `);

            if (!(await hasIndex('movement_items', 'idx_movement_items_mov_prod'))) {
                await connection.query('CREATE INDEX idx_movement_items_mov_prod ON movement_items (movementId, productId)');
            }
            if (!(await hasIndex('active_sessions', 'idx_active_sessions_activity'))) {
                await connection.query('CREATE INDEX idx_active_sessions_activity ON active_sessions (last_activity)');
            }

            // Deduplicación segura de user_email_accounts (conservando el mayor id por userId y por LOWER(email))
            try {
                await connection.query(`
                    DELETE u1 FROM user_email_accounts u1
                    INNER JOIN user_email_accounts u2
                        ON u1.userId = u2.userId
                       AND u1.id < u2.id
                `);
                await connection.query(`
                    DELETE u1 FROM user_email_accounts u1
                    INNER JOIN user_email_accounts u2
                        ON LOWER(u1.email) = LOWER(u2.email)
                       AND u1.id < u2.id
                `);

                if (!(await hasIndex('user_email_accounts', 'uq_user_email_accounts_userId'))) {
                    await connection.query('CREATE UNIQUE INDEX uq_user_email_accounts_userId ON user_email_accounts (userId)');
                }
                if (!(await hasIndex('user_email_accounts', 'uq_user_email_accounts_email'))) {
                    await connection.query('CREATE UNIQUE INDEX uq_user_email_accounts_email ON user_email_accounts (email)');
                }
            } catch (emailDedupErr) {
                if (emailDedupErr?.code !== 'ER_NO_SUCH_TABLE' && emailDedupErr?.errno !== 1146) {
                    throw emailDedupErr;
                }
            }
        }
    }
];

// Ejecutor formal de migraciones versionadas con bloqueo distribuido GET_LOCK
export const ensureSchema = async () => {
    let connection;
    let lockAcquired = false;
    try {
        connection = await pool.getConnection();

        const [lockRows] = await connection.query("SELECT GET_LOCK('inventario_schema_migration', 10) AS acquired");
        lockAcquired = Number(lockRows?.[0]?.acquired) === 1;
        if (!lockAcquired) {
            throw new Error('No se pudo adquirir el bloqueo de migraciones (inventario_schema_migration).');
        }

        // 1. Asegurar tabla de control de migraciones
        await connection.query(`
            CREATE TABLE IF NOT EXISTS schema_migrations (
                version VARCHAR(50) PRIMARY KEY,
                description VARCHAR(255),
                applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        `);

        // 2. Obtener migraciones ya aplicadas
        const [appliedRows] = await connection.query('SELECT version FROM schema_migrations');
        const appliedSet = new Set(appliedRows.map(r => r.version));

        // 3. Ejecutar migraciones pendientes en orden
        for (const migration of MIGRATIONS) {
            if (!appliedSet.has(migration.version)) {
                await migration.run(connection);
                await connection.query(
                    'INSERT IGNORE INTO schema_migrations (version, description) VALUES (?, ?)',
                    [migration.version, migration.description]
                );
            }
        }

        return true;
    } catch (err) {
        console.error('[Migrations] Migration failed:', err);
        throw err;
    } finally {
        if (connection) {
            if (lockAcquired) {
                try {
                    await connection.query("SELECT RELEASE_LOCK('inventario_schema_migration')");
                } catch {
                    // Ignorar error al liberar bloqueo de migración
                }
            }
            connection.release();
        }
    }
};
