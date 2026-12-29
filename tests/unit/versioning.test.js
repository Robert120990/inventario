import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCleanChangelog,
  compareSemver,
  computeNextVersion,
  isPlaceholderCommitHash,
  isVersionBumpCommit,
  parseSemver
} from '../../src/utils/versioning.js';
import { parseCliFlags } from '../../scripts/update-version.js';

describe('Sistema de versionado idempotente sin commits de bump', () => {
  it('detecta commits heredados de bump/version sync y preserva commits reales', () => {
    const bumpSubjects = [
      'chore(release): bump version to v2.7.203',
      'chore(release): sync public/changelog.json for v2.7.171',
      'chore(version): actualizar version v2.7.134 con commit 6fb3289',
      'chore(version): actualizar version y build tras compilacion',
      'chore(version): sincronizar commit hash y build 105 en version.json',
      'chore: automated multi-remote sync and version bump',
      'Bump version to v2.7.201',
      'Sync public/changelog.json for v2.7.171',
      'Actualizar version v2.7.134 con commit 6fb3289',
      'Sincronizar commit hash y build 105 en version.json'
    ];

    for (const subject of bumpSubjects) {
      assert.equal(isVersionBumpCommit(subject), true, `Debió detectar bump: ${subject}`);
    }

    const realSubjects = [
      'feat(email): habilitar notificaciones push para correos recibidos',
      'security(email): blindar visor anti-XSS SVG/CSP',
      'fix(version): remover etiqueta NUEVA y purgar cache en actualizacion',
      'refactor(versioning): eliminar commits de bump e integrar versionado por lanzamiento',
      'docs(changelog): registrar version v2.6.0 con rediseño UI',
      'perf(architecture): add /api/bootstrap and DB indexes'
    ];

    for (const subject of realSubjects) {
      assert.equal(isVersionBumpCommit(subject), false, `No debió filtrar commit real: ${subject}`);
    }
  });

  it('prepara un lanzamiento una sola vez (--prepare) y es idempotente si se repite en el mismo HEAD', () => {
    const prevData = { major: 2, minor: 7, build: 203, commit: '957dc73', version: '2.7.203' };

    const firstPrepare = computeNextVersion({
      prevData,
      envCommit: '71cab1e',
      gitCount: 204,
      isPrepare: true
    });

    assert.equal(firstPrepare.version, '2.7.205');
    assert.equal(firstPrepare.displayVersion, 'v2.7.205');
    assert.equal(firstPrepare.commit, 'pending');
    assert.equal(firstPrepare.baseCommit, '71cab1e');
    assert.equal(firstPrepare.isUncommittedRelease, true);

    // Repetir --prepare sobre el mismo HEAD no debe incrementar a 2.7.206
    const secondPrepare = computeNextVersion({
      prevData: firstPrepare,
      envCommit: '71cab1e',
      gitCount: 204,
      isPrepare: true
    });

    assert.equal(secondPrepare.version, '2.7.205');
    assert.equal(secondPrepare.commit, 'pending');
    assert.equal(secondPrepare.baseCommit, '71cab1e');
    assert.equal(secondPrepare.mode, 'prepare-idempotent');
  });

  it('preserva estado preparado durante validación local npm run build antes de hacer commit', () => {
    const prepared = {
      major: 2,
      minor: 7,
      build: 205,
      commit: 'pending',
      baseCommit: '71cab1e',
      version: '2.7.205'
    };

    const localBuildBeforeCommit = computeNextVersion({
      prevData: prepared,
      envCommit: '71cab1e',
      parentCommit: '957dc73',
      gitCount: 204,
      isPrepare: false
    });

    assert.equal(localBuildBeforeCommit.version, '2.7.205');
    assert.equal(localBuildBeforeCommit.commit, 'pending');
    assert.equal(localBuildBeforeCommit.baseCommit, '71cab1e');
    assert.equal(localBuildBeforeCommit.isUncommittedRelease, true);
    assert.equal(localBuildBeforeCommit.mode, 'build-preserve-pending');
  });

  it('sella el hash real en Vercel sin doble incremento (incluso con shallow clone depth=10) y es idempotente en rebuilds', () => {
    const prepared = {
      major: 2,
      minor: 7,
      build: 205,
      commit: 'pending',
      baseCommit: '71cab1e',
      version: '2.7.205'
    };

    // Vercel clona con depth=10 el nuevo commit único abc1234 cuyo padre es 71cab1e
    const vercelBuild = computeNextVersion({
      prevData: prepared,
      envCommit: 'abc1234',
      parentCommit: '71cab1e',
      gitCount: 10,
      commitsSinceBase: 1,
      isPrepare: false
    });

    assert.equal(vercelBuild.version, '2.7.205');
    assert.equal(vercelBuild.commit, 'abc1234');
    assert.equal(vercelBuild.baseCommit, undefined);
    assert.equal(vercelBuild.isUncommittedRelease, false);
    assert.equal(vercelBuild.mode, 'build-finalize-prepared');

    // Recompilar el mismo commit mantiene exactamente v2.7.205
    const repeatedBuild = computeNextVersion({
      prevData: vercelBuild,
      envCommit: 'abc1234',
      parentCommit: '71cab1e',
      gitCount: 10,
      isPrepare: false
    });

    assert.equal(repeatedBuild.version, '2.7.205');
    assert.equal(repeatedBuild.commit, 'abc1234');
    assert.equal(repeatedBuild.mode, 'build-idempotent');
  });

  it('incrementa correctamente cuando alguien empuja commits nuevos sin correr --prepare', () => {
    const committedPrepared = {
      major: 2,
      minor: 7,
      build: 205,
      commit: 'pending',
      baseCommit: '71cab1e',
      version: '2.7.205'
    };

    // Commit def5678 encima de abc1234 (2 commits reales después de baseCommit 71cab1e)
    const nextDirectBuild = computeNextVersion({
      prevData: committedPrepared,
      envCommit: 'def5678',
      parentCommit: 'abc1234',
      gitCount: 10,
      commitsSinceBase: 2,
      isPrepare: false
    });

    assert.equal(nextDirectBuild.version, '2.7.206');
    assert.equal(nextDirectBuild.commit, 'def5678');
    assert.equal(nextDirectBuild.mode, 'build-after-prepared');
  });

  it('soporta saltos semánticos --minor, --major y --version sin contaminarse con gitCount heredado', () => {
    const prev27 = { major: 2, minor: 7, build: 205, commit: 'abc1234', version: '2.7.205' };

    const minorPrep = computeNextVersion({
      prevData: prev27,
      envCommit: 'abc1234',
      gitCount: 205,
      isPrepare: true,
      bumpType: 'minor'
    });
    assert.equal(minorPrep.version, '2.8.0');
    assert.equal(minorPrep.commit, 'pending');

    // Siguiente patch tras v2.8.0 debe ser v2.8.1 (NO v2.8.207)
    const nextPatchAfterMinor = computeNextVersion({
      prevData: { ...minorPrep, commit: 'def5678', baseCommit: undefined },
      envCommit: 'def5678',
      gitCount: 206,
      isPrepare: true,
      bumpType: 'patch'
    });
    assert.equal(nextPatchAfterMinor.version, '2.8.1');

    const majorPrep = computeNextVersion({
      prevData: prev27,
      envCommit: 'abc1234',
      gitCount: 205,
      isPrepare: true,
      bumpType: 'major'
    });
    assert.equal(majorPrep.version, '3.0.0');

    const explicit = computeNextVersion({
      prevData: prev27,
      envCommit: 'abc1234',
      isPrepare: true,
      explicitVersion: 'v2.9.0'
    });
    assert.equal(explicit.version, '2.9.0');
    assert.equal(explicit.commit, 'pending');
  });

  it('buildCleanChangelog filtra bumps, fusiona shallow clone con historial previo y preserva series anteriores', () => {
    const shallowGitLog = [
      'aaa1111000|||aaa1111|||Raul|||raul@test.com|||2026-12-29T17:00:00Z|||refactor(versioning): versionado sin commits de bump|||<<<COMMIT_END>>>',
      '71cab1e000|||71cab1e|||Raul|||raul@test.com|||2026-12-29T16:50:00Z|||chore(release): bump version to v2.7.203|||<<<COMMIT_END>>>',
      '957dc73000|||957dc73|||Raul|||raul@test.com|||2026-12-29T16:46:00Z|||security(email): blindar visor anti-XSS|||<<<COMMIT_END>>>'
    ].join('\n');

    const existingChangelog = [
      { id: '957dc73', version: 'v2.7.204', commit: '957dc73', description: 'Blindar visor anti-XSS', date: '2026-12-29', time: '10:46', changes: [] },
      { id: 'a9f1a26', version: 'v2.7.202', commit: 'a9f1a26', description: 'Bump version to v2.7.201', date: '2026-12-29', time: '10:36', changes: [] },
      { id: '047eb9b', version: 'v2.7.203', commit: '047eb9b', description: 'Notificaciones nativas de escritorio', date: '2026-12-29', time: '10:36', changes: [] },
      { id: 'old1234', version: 'v2.6.99', commit: 'old1234', description: 'Rediseño inicial', date: '2026-10-01', time: '09:00', changes: [] }
    ];

    const result = buildCleanChangelog({
      gitLogRaw: shallowGitLog,
      existingChangelog,
      major: 2,
      minor: 7,
      buildNumber: 205,
      envCommit: 'aaa1111',
      isUncommittedRelease: false
    });

    assert.equal(result.length, 4);
    assert.deepEqual(
      result.map((r) => [r.commit, r.version]),
      [
        ['aaa1111', 'v2.7.205'],
        ['957dc73', 'v2.7.204'],
        ['047eb9b', 'v2.7.203'],
        ['old1234', 'v2.6.99']
      ]
    );
    assert.equal(result.some((r) => isVersionBumpCommit(r.description)), false);
  });

  it('parsea flags CLI y compara versiones semánticas correctamente', () => {
    assert.deepEqual(parseCliFlags(['--prepare', '--minor']), {
      isPrepare: true,
      bumpType: 'minor',
      explicitVersion: ''
    });
    assert.deepEqual(parseCliFlags(['--version=2.8.0']), {
      isPrepare: false,
      bumpType: 'patch',
      explicitVersion: '2.8.0'
    });
    assert.deepEqual(parseSemver('v2.7.205'), { major: 2, minor: 7, build: 205 });
    assert.equal(compareSemver('2.8.0', '2.7.205'), 1);
    assert.equal(compareSemver('2.7.205', '2.7.205'), 0);
    assert.equal(compareSemver('2.7.204', '2.7.205'), -1);
    assert.equal(isPlaceholderCommitHash('pending'), true);
    assert.equal(isPlaceholderCommitHash('local'), true);
    assert.equal(isPlaceholderCommitHash('abc1234'), false);
  });
});
