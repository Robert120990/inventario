import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const SRC_DIR = path.join(ROOT, 'src');

const walkFiles = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  const full = path.join(dir, entry.name);
  return entry.isDirectory() ? walkFiles(full) : [full];
});

describe('Guardia Responsive Móvil y Pantallas Delgadas (320px - 768px)', () => {
  const jsxFiles = walkFiles(SRC_DIR).filter((f) => f.endsWith('.jsx'));
  const indexCss = fs.readFileSync(path.join(SRC_DIR, 'index.css'), 'utf8');

  it('1. Ninguna pantalla o modal declara minWidth rígido >= 160px en contenedores fuera de celdas de tabla', () => {
    const violations = [];
    for (const file of jsxFiles) {
      const rel = path.relative(SRC_DIR, file);
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
      lines.forEach((line, idx) => {
        const match = line.match(/minWidth\s*:\s*['"](\d+)px['"]/);
        if (!match) return;
        const px = Number(match[1]);
        if (px < 160) return;
        if (/<t[hd]\b|<table\b/.test(line)) return;
        violations.push(`${rel}:${idx + 1} -> ${line.trim()}`);
      });
    }
    assert.deepEqual(
      violations,
      [],
      `Se detectaron minWidth rígidos que desbordan pantallas delgadas (320px):\n${violations.join('\n')}`
    );
  });

  it('2. Todas las rejillas auto-fit con minmax >= 150px usan min(100%, ...) para nunca desbordar 320px', () => {
    const violations = [];
    for (const file of jsxFiles) {
      const rel = path.relative(SRC_DIR, file);
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
      lines.forEach((line, idx) => {
        if (!/gridTemplateColumns/.test(line)) return;
        const mm = line.match(/minmax\(\s*(\d+)px\s*,/);
        if (mm && Number(mm[1]) >= 150) {
          violations.push(`${rel}:${idx + 1} -> ${line.trim()}`);
        }
      });
    }
    assert.deepEqual(
      violations,
      [],
      `Se detectaron rejillas auto-fit sin min(100%, ...):\n${violations.join('\n')}`
    );
  });

  it('3. Ningún popover o menú fijo excede calc(100vw - ...) en pantallas delgadas', () => {
    const themeToggleSrc = fs.readFileSync(path.join(SRC_DIR, 'components/Theme/ThemeToggle.jsx'), 'utf8');
    assert.match(themeToggleSrc, /maxWidth:\s*['"]calc\(100vw - 1\.5rem\)['"]/);
    assert.match(indexCss, /\.calendar-popover[\s\S]*calc\(100vw - 0\.8rem\)/);
  });

  it('4. index.css define breakpoints dedicados para tablets, móviles (<=768px), compactos (<=480px) y ultra delgados (<=400px / 320px)', () => {
    assert.match(indexCss, /@media \(max-width: 900px\)/);
    assert.match(indexCss, /@media \(max-width: 768px\)/);
    assert.match(indexCss, /@media \(max-width: 640px\)/);
    assert.match(indexCss, /@media \(max-width: 480px\)/);
    assert.match(indexCss, /@media \(max-width: 400px\)/);
    assert.match(indexCss, /@media \(max-width: 400px\)[\s\S]*max-width:\s*100vw\s*!important/);
    assert.match(indexCss, /@media \(max-width: 400px\)[\s\S]*\.modal-kpi-grid[\s\S]*grid-template-columns:\s*1fr\s*!important/);
    assert.match(indexCss, /\.table-container[\s\S]*overflow-x:\s*auto\s*!important/);
    assert.match(indexCss, /\.email-card\.has-open-email \.email-list-pane[\s\S]*display:\s*none\s*!important/);
  });

  it('5. Todas las tablas principales de los 21 módulos están contenidas dentro de .table-container o overflow-x scrollable', () => {
    const tableScreens = [
      'components/Dashboard.jsx',
      'components/Products/ProductList.jsx',
      'components/Movements/MovementList.jsx',
      'components/Inventory/InventoryCount.jsx',
      'components/Summary/Summary.jsx',
      'components/Summary/Summary2.jsx',
      'components/Summary/DailyCutsHistoryModal.jsx',
      'components/Insurance/InsuranceReport.jsx',
      'components/Email/EmailClient.jsx',
      'components/Users/UserList.jsx',
      'components/Security/UserAccess/UserAccess.jsx',
      'components/Security/Roles/RoleForm.jsx',
      'components/Security/Audit/SystemLog.jsx',
      'components/Security/Sessions/ConnectedUsers.jsx'
    ];
    for (const rel of tableScreens) {
      const content = fs.readFileSync(path.join(SRC_DIR, rel), 'utf8');
      assert.ok(
        content.includes('table-container') || content.includes('overflowX'),
        `${rel} debe envolver sus tablas en .table-container o un contenedor con overflowX scrollable`
      );
    }
  });
});
