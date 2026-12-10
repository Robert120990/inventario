import 'dotenv/config';
import mysql from 'mysql2/promise';
import bcrypt from 'bcryptjs';

const { DB_HOST, DB_USER, DB_PASS, DB_NAME, DB_PORT } = process.env;

async function migratePasswords() {
    const pool = mysql.createPool({
        host: DB_HOST,
        user: DB_USER,
        password: DB_PASS,
        database: DB_NAME,
        port: DB_PORT || 3306,
    });

    console.log('[Migración] Conectando a la base de datos...');
    try {
        const [users] = await pool.query('SELECT id, username, password FROM users');
        console.log(`[Migración] Se encontraron ${users.length} usuarios.`);

        let count = 0;
        let skippedEmpty = 0;
        const bcryptRegex = /^\$2[aby]\$/;
        for (const user of users) {
            if (typeof user.password !== 'string' || user.password.length === 0) {
                console.warn(`[Migración] Omitiendo usuario '${user.username}' (ID ${user.id}): contraseña nula o vacía.`);
                skippedEmpty++;
                continue;
            }
            // Check if password is already hashed by bcrypt ($2a$, $2b$, $2y$)
            if (!bcryptRegex.test(user.password)) {
                console.log(`[Migración] Hasheando contraseña para el usuario: ${user.username}`);
                const hashedPassword = await bcrypt.hash(user.password, 10);
                await pool.query('UPDATE users SET password = ? WHERE id = ?', [hashedPassword, user.id]);
                count++;
            }
        }
        
        console.log(`[Migración] Finalizado. ${count} contraseñas actualizadas${skippedEmpty ? `, ${skippedEmpty} omitidas por valor vacío` : ''}.`);
    } catch (err) {
        console.error('[Migración] Error:', err);
    } finally {
        await pool.end();
    }
}

migratePasswords();
