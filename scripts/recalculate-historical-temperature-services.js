import 'dotenv/config';
import mysql from 'mysql2/promise';
import { applyDynamicContractRates, calculateTemperatureService } from '../src/utils/contractRates.js';

const TEMP_SERVICE_RE = /^temperatura/i;

const toDateOnly = (val) => {
  if (!val) return '';
  if (val instanceof Date) {
    if (Number.isNaN(val.getTime())) return '';
    return val.toISOString().slice(0, 10);
  }
  const match = String(val).trim().match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : String(val).slice(0, 10);
};

async function run() {
  const pool = mysql.createPool({
    host: process.env.DB_HOST,
    user: process.env.DB_USER,
    password: process.env.DB_PASS,
    database: process.env.DB_NAME,
    port: process.env.DB_PORT || 3306,
    dateStrings: ['DATE'],
    timezone: 'Z'
  });

  const isDryRun = process.argv.includes('--dry-run');
  console.log(`\n======================================================`);
  console.log(`Recalculando Servicios de Temperatura Retroactivamente (${isDryRun ? 'DRY RUN - Solo Consulta' : 'APLICANDO CAMBIOS'})`);
  console.log(`======================================================\n`);

  try {
    // 0. Cargar tarifas dinámicas contract_rates desde system_config
    try {
      const [cfgRows] = await pool.query(
        "SELECT config_value FROM system_config WHERE config_key = 'contract_rates' LIMIT 1"
      );
      if (cfgRows.length > 0 && cfgRows[0].config_value) {
        const parsedCfg = typeof cfgRows[0].config_value === 'string'
          ? JSON.parse(cfgRows[0].config_value)
          : cfgRows[0].config_value;
        applyDynamicContractRates(parsedCfg);
        console.log('✅ Tarifas dinámicas contract_rates cargadas desde system_config.');
      }
    } catch (cfgErr) {
      console.warn('⚠️ No se pudieron cargar contract_rates desde system_config (se usarán tarifas por defecto):', cfgErr.message);
    }

    // 1. Cargar períodos bloqueados o facturados para no alterar movimientos cerrados
    const [protectedDailyCuts] = await pool.query(
      `SELECT id, title, startDate, endDate, isLocked, dte_status
       FROM daily_cuts
       WHERE isLocked = 1 OR (dte_status IS NOT NULL AND UPPER(dte_status) != 'UNBILLED')`
    ).catch(() => [[]]);

    const [protectedInsuranceCuts] = await pool.query(
      `SELECT id, title, cutoffDate, isLocked, dte_status
       FROM insurance_cuts
       WHERE isLocked = 1 OR (dte_status IS NOT NULL AND UPPER(dte_status) != 'UNBILLED')`
    ).catch(() => [[]]);

    const findProtectingCut = (movDate) => {
      if (!movDate) return null;
      const dailyHit = (protectedDailyCuts || []).find((c) => {
        const s = toDateOnly(c.startDate);
        const e = toDateOnly(c.endDate);
        return s && e && movDate >= s && movDate <= e;
      });
      if (dailyHit) {
        return `corte diario protegido '${dailyHit.title || dailyHit.id}' (${toDateOnly(dailyHit.startDate)} al ${toDateOnly(dailyHit.endDate)})`;
      }
      const insHit = (protectedInsuranceCuts || []).find((c) => {
        const cut = toDateOnly(c.cutoffDate);
        return cut && movDate <= cut;
      });
      if (insHit) {
        return `corte de seguro protegido '${insHit.title || insHit.id}' (al ${toDateOnly(insHit.cutoffDate)})`;
      }
      return null;
    };

    // 2. Obtener todos los servicios de temperatura existentes (^Temperatura)
    const [allServices] = await pool.query('SELECT * FROM services');
    const tempServices = allServices.filter(s => TEMP_SERVICE_RE.test(String(s.description || '').trim()));
    const movIdsWithTempServices = [...new Set(tempServices.map(s => s.movementId))];

    console.log(`Movimientos con cobros de temperatura existentes: ${movIdsWithTempServices.length}`);

    let updatedCount = 0;
    let skippedCount = 0;

    for (const movId of movIdsWithTempServices) {
      const [items] = await pool.query('SELECT * FROM movement_items WHERE movementId = ?', [movId]);
      const [mov] = await pool.query('SELECT * FROM movements WHERE id = ?', [movId]);
      const movData = mov[0] || {};

      // Solo aplicar recálculo térmico a ingresos (type = 'in')
      if (movData.type !== 'in') {
        console.log(`⏭️ Movimiento ${movId} (${movData.refType} #${movData.refNumber}): Omitido por tipo '${movData.type || 'desconocido'}' (solo aplica a type = 'in').`);
        skippedCount++;
        continue;
      }

      const movDate = toDateOnly(movData.date);
      const protectedBy = findProtectingCut(movDate);
      if (protectedBy) {
        console.log(`🔒 Movimiento ${movId} (Fecha ${movDate}): Omitido por pertenecer a ${protectedBy}.`);
        skippedCount++;
        continue;
      }

      const itemsWithTemp = items.filter(it => it.temperature !== null && it.temperature !== '' && !isNaN(Number(it.temperature)));
      const totalPounds = items.reduce((sum, it) => sum + Number(it.qtyPounds || 0), 0);

      const oldServices = tempServices.filter(s => s.movementId === movId);
      const oldTotalVal = oldServices.reduce((sum, s) => sum + Number(s.value || 0), 0);

      if (itemsWithTemp.length === 0) {
        console.log(`⚠️ Movimiento ${movId} (${movData.refType} #${movData.refNumber}): No tiene temperaturas en items.`);
        continue;
      }

      const totalTemp = itemsWithTemp.reduce((sum, it) => sum + Number(it.temperature), 0);
      const avgTemp = totalTemp / itemsWithTemp.length;
      const roundedAvgTemp = Number(avgTemp.toFixed(1));

      console.log(`\n------------------------------------------------------`);
      console.log(`📦 Movimiento: ${movId} (${movData.refType} #${movData.refNumber} · Fecha: ${movDate})`);
      console.log(`   Items: ${items.length} (con temp: ${itemsWithTemp.length}) · Temperaturas: [${itemsWithTemp.map(i => i.temperature).join(', ')}]`);
      console.log(`   Promedio Temperatura: ${roundedAvgTemp}°C · Libras Totales: ${totalPounds.toLocaleString('en-US')} lbs`);
      console.log(`   Cobros anteriores (${oldServices.length}): Total $${oldTotalVal.toFixed(2)}`);
      oldServices.forEach(s => console.log(`     - [ID ${s.id}] ${s.description} -> $${s.value}`));

      if (avgTemp > -14 && totalPounds > 0) {
        const newService = calculateTemperatureService(avgTemp, totalPounds);
        if (!newService) continue;
        console.log(`   👉 NUEVO COBRO CONSOLIDADO:`);
        console.log(`     + ${newService.description} · Cant: ${newService.quantity} · Tarifa: $${newService.unitPrice} · Valor: $${newService.value.toFixed(2)}`);

        if (!isDryRun) {
          const conn = await pool.getConnection();
          try {
            await conn.beginTransaction();
            await conn.query("DELETE FROM services WHERE movementId = ? AND LOWER(TRIM(description)) LIKE 'temperatura%'", [movId]);
            await conn.query(
              'INSERT INTO services (movementId, description, quantity, unitPrice, value) VALUES (?, ?, ?, ?, ?)',
              [
                movId,
                newService.description,
                newService.quantity,
                newService.unitPrice,
                newService.value
              ]
            );
            await conn.commit();
          } catch (txErr) {
            await conn.rollback();
            throw txErr;
          } finally {
            conn.release();
          }
        }
        updatedCount++;
      } else {
        console.log(`   ❄️ El promedio (${roundedAvgTemp}°C) está dentro de rango (<= -14°C).`);
        if (!isDryRun) {
          const conn = await pool.getConnection();
          try {
            await conn.beginTransaction();
            await conn.query("DELETE FROM services WHERE movementId = ? AND LOWER(TRIM(description)) LIKE 'temperatura%'", [movId]);
            await conn.commit();
          } catch (txErr) {
            await conn.rollback();
            throw txErr;
          } finally {
            conn.release();
          }
        }
        updatedCount++;
      }
    }

    console.log(`\n======================================================`);
    console.log(`Proceso completado. ${updatedCount} movimientos actualizados, ${skippedCount} omitidos por protección/tipo.`);
    console.log(`======================================================\n`);
  } finally {
    await pool.end();
  }
}

run().catch(err => {
  console.error('Error al ejecutar recálculo:', err);
  process.exit(1);
});
