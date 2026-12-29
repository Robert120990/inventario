import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';

const runGit = (args, options = {}) =>
  execFileSync('git', args, { encoding: 'utf8', ...options });

const runVersionPrepareAndBuild = () => {
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  execFileSync(npmCmd, ['run', 'version:prepare'], { stdio: 'inherit', shell: process.platform === 'win32' });
  execFileSync(npmCmd, ['run', 'build'], { stdio: 'inherit', shell: process.platform === 'win32' });
};

/**
 * Automates multi-remote synchronization for Inventario Pro:
 * 1. Fetches remotes to prevent out-of-date pushes
 * 2. Commits ONLY explicitly staged changes (never runs `git add .`)
 * 3. Pushes HEAD to main and master on origin and upstream, failing on any push error
 * 4. Verifies production deployment on Vercel
 */
async function syncRemotes() {
  console.log('\n======================================================');
  console.log('🚀 INVENTARIO PRO: Sincronización Multi-Remoto y Vercel');
  console.log('======================================================\n');

  try {
    // 1. Actualizar referencias remotas antes de cualquier operación
    console.log('🔄 Ejecutando git fetch --all --prune...');
    runGit(['fetch', '--all', '--prune'], { stdio: 'inherit' });

    // 2. Verificar cambios en el árbol y en el índice (staged)
    const stagedFiles = runGit(['diff', '--cached', '--name-only']).trim();
    const status = runGit(['status', '--porcelain']).trim();

    if (stagedFiles) {
      console.log('📦 Cambios preparados (staged) detectados. Preparando versión integrada en este mismo lanzamiento...');
      runVersionPrepareAndBuild();

      const generatedFiles = [
        'src/config/version.json',
        'public/version.json',
        'public/changelog.json'
      ].filter((filePath) => fs.existsSync(filePath));

      if (generatedFiles.length > 0) {
        runGit(['add', '--', ...generatedFiles], { stdio: 'inherit' });
      }

      const commitMsg = process.argv.slice(2).join(' ').trim();
      if (!commitMsg) {
        console.error('❌ Debes indicar un mensaje descriptivo de lanzamiento (ej. "feat: nueva función ...").');
        process.exit(1);
      }
      runGit(['commit', '-m', commitMsg], { stdio: 'inherit' });
      console.log(`✅ Commit único creado: "${commitMsg}"\n`);
    } else if (status) {
      console.error('⚠️ Se detectaron cambios sin preparar (unstaged) y ningún archivo en staging.');
      console.error('   Por seguridad este script no ejecuta "git add .".');
      console.error('   Prepara explícitamente los archivos con "git add <rutas>" y vuelve a ejecutar.');
      process.exit(1);
    } else {
      console.log('ℹ️ No hay cambios pendientes por commitear. Procediendo con el push...\n');
    }

    // 3. Empujar HEAD a origin y upstream en master y main
    console.log('🔄 Enviando HEAD a origin y upstream...');

    const pushTargets = [
      { remote: 'origin', spec: 'HEAD:master' },
      { remote: 'upstream', spec: 'HEAD:master' },
      { remote: 'origin', spec: 'HEAD:main' },
      { remote: 'upstream', spec: 'HEAD:main' }
    ];

    const failedTargets = [];
    for (const target of pushTargets) {
      try {
        console.log(`  -> git push ${target.remote} ${target.spec}`);
        runGit(['push', target.remote, target.spec], { stdio: 'inherit' });
      } catch (pushErr) {
        failedTargets.push(`${target.remote} (${target.spec})`);
        console.error(`  ❌ Error al empujar a ${target.remote} (${target.spec}):`, pushErr.message);
      }
    }

    if (failedTargets.length > 0) {
      console.error(`\n❌ Falló la sincronización en ${failedTargets.length} destino(s): ${failedTargets.join(', ')}`);
      process.exit(1);
    }

    console.log('\n✨ Todos los repositorios han sido sincronizados exitosamente.');

    // 4. Verificar estado en Vercel
    console.log('⏳ Esperando 12s para consultar el despliegue en Vercel...');
    await new Promise(resolve => setTimeout(resolve, 12000));

    https.get('https://inventario-coldroom.vercel.app/version.json', (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        try {
          const v = JSON.parse(data);
          console.log('\n======================================================');
          console.log(`🟢 DESPLIEGUE EN VERCEL CONFIRMADO`);
          console.log(`   Versión activa: ${v.displayVersion || v.version}`);
          console.log(`   Build: #${v.build}`);
          console.log(`   Commit: ${v.commit}`);
          console.log(`   Fecha: ${v.updatedAt}`);
          console.log('======================================================\n');
        } catch {
          console.log('ℹ️ Despliegue en progreso en Vercel. Consulta https://inventario-coldroom.vercel.app/version.json en unos momentos.');
        }
      });
    }).on('error', (err) => {
      console.log('⚠️ No se pudo verificar Vercel:', err.message);
    });
  } catch (err) {
    console.error('\n❌ Error durante la sincronización:', err.message);
    process.exit(1);
  }
}

syncRemotes();
