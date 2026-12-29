/**
 * Utilidades compartidas de versionado semántico, detección de commits de bump
 * y generación/fusión limpia del historial de cambios (changelog).
 *
 * Compatible con navegador (Vite/React) y Node.js (scripts/update-version.js).
 */

export const isPlaceholderCommitHash = (hash) => {
  const normalized = String(hash || '').trim().toLowerCase();
  return !normalized || normalized === 'local' || normalized === 'pending' || normalized === 'unknown';
};

/**
 * Detecta commits automáticos de "bump" o sincronización de archivos de versión
 * que no representan un cambio funcional y deben excluirse del historial visible.
 */
export const isVersionBumpCommit = (subject = '') => {
  const text = String(subject || '').trim();
  if (!text) return false;
  return (
    /^chore\((?:release|version)\):/i.test(text) ||
    /^chore(?:\([^)]+\))?:\s*(?:bump\s+version|actualizar\s+versi[oó]n|sincronizar\s+(?:commit|versi[oó]n|changelog)|sync\s+public\/changelog\.json|automated\s+multi-remote\s+sync)/i.test(text) ||
    /^bump\s+version\s+to\s+v?\d/i.test(text) ||
    /^sync\s+public\/changelog\.json/i.test(text) ||
    /^actualizar\s+versi[oó]n(?:\s+v?\d|\s+y\s+build|\s*$)/i.test(text) ||
    /^sincronizar\s+commit\s+hash\s+y\s+build\b/i.test(text)
  );
};

export const parseSemver = (versionStr) => {
  const match = String(versionStr || '').trim().match(/^v?(\d+)\.(\d+)\.(\d+)$/i);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    build: Number(match[3])
  };
};

export const compareSemver = (versionA, versionB) => {
  const a = typeof versionA === 'object' && versionA !== null ? versionA : parseSemver(versionA);
  const b = typeof versionB === 'object' && versionB !== null ? versionB : parseSemver(versionB);
  if (!a || !b) return 0;
  if (a.major !== b.major) return a.major > b.major ? 1 : -1;
  if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1;
  if (a.build !== b.build) return a.build > b.build ? 1 : -1;
  return 0;
};

export const parseCommitType = (text) => {
  const lower = String(text || '').toLowerCase();
  if (lower.startsWith('feat') || lower.includes('nueva') || lower.includes('agregar') || lower.includes('implementar')) {
    return 'feature';
  }
  if (lower.startsWith('fix') || lower.includes('corregir') || lower.includes('reparar') || lower.includes('bloquear')) {
    return 'fix';
  }
  if (lower.startsWith('sec') || lower.includes('seguridad') || lower.includes('permiso') || lower.includes('auth')) {
    return 'security';
  }
  if (lower.startsWith('perf') || lower.startsWith('refactor') || lower.startsWith('style') || lower.startsWith('docs') || lower.includes('optimiz')) {
    return 'improvement';
  }
  return 'improvement';
};

export const formatCommitTitle = (subject) => {
  if (!subject) return 'Actualización del sistema';
  let cleaned = String(subject).replace(/^(feat|fix|perf|refactor|docs|style|security|chore|build|ci)(\([a-zA-Z0-9_,-]+\))?:\s*/i, '');
  if (cleaned.length > 0) {
    cleaned = cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
  }
  return cleaned || String(subject);
};

export const formatLocalDateAndTime = (dateInput) => {
  const parsed = dateInput ? new Date(dateInput) : new Date();
  const valid = !Number.isNaN(parsed.getTime()) ? parsed : new Date();
  const year = valid.getFullYear();
  const month = String(valid.getMonth() + 1).padStart(2, '0');
  const day = String(valid.getDate()).padStart(2, '0');
  const hours = String(valid.getHours()).padStart(2, '0');
  const minutes = String(valid.getMinutes()).padStart(2, '0');
  return {
    dateStr: `${year}-${month}-${day}`,
    timeStr: `${hours}:${minutes}`
  };
};

/**
 * Calcula la siguiente versión del sistema de forma determinista e idempotente.
 *
 * Reglas clave:
 * - En modo `--prepare` (ejecutado ANTES de crear el único commit de lanzamiento):
 *   prepara el número de versión y marca `commit: "pending"` con `baseCommit = HEAD`.
 *   Repetir `--prepare` sobre el mismo `HEAD` es idempotente (no suma +1 extra).
 * - En modo normal / build (ejecutado por `npm run build` en local o Vercel):
 *   1. Si `prevData.commit === envCommit` -> idempotente, conserva la versión actual.
 *   2. Si `prevData.commit === 'pending'` y `envCommit === prevData.baseCommit` ->
 *      el commit preparado aún no se ha confirmado (validación local pre-commit):
 *      preserva el estado preparado sin sobrescribir ni duplicar.
 *   3. Si `prevData.commit === 'pending'` y `prevData.baseCommit === parentCommit` ->
 *      este commit ES el lanzamiento preparado: conserva el número exacto y estampa el hash real.
 *   4. Si hay commits nuevos sin `--prepare` -> incrementa según commits reales desde el ancla
 *      (sin volver a crear commits de bump separados).
 */
export const computeNextVersion = ({
  prevData = {},
  envCommit = 'local',
  parentCommit = '',
  gitCount = 0,
  commitsSinceBase = null,
  isPrepare = false,
  bumpType = 'patch',
  explicitVersion = ''
} = {}) => {
  const prevMajor = Number.isInteger(Number(prevData.major)) ? Number(prevData.major) : 2;
  const prevMinor = Number.isInteger(Number(prevData.minor)) ? Number(prevData.minor) : 7;
  const prevBuild = Number.isFinite(Number(prevData.build)) ? Number(prevData.build) : 101;
  const prevCommit = String(prevData.commit || '').trim();
  const prevBaseCommit = String(prevData.baseCommit || '').trim();
  const normalizedEnvCommit = String(envCommit || 'local').trim().slice(0, 7) || 'local';
  const normalizedParent = String(parentCommit || '').trim().slice(0, 7);
  const normalizedBump = ['major', 'minor', 'patch'].includes(bumpType) ? bumpType : 'patch';

  const makeResult = (major, minor, build, commit, extra = {}) => {
    const version = `${major}.${minor}.${build}`;
    return {
      major,
      minor,
      build,
      version,
      displayVersion: `v${version}`,
      shortDisplay: `v${major}.${minor}`,
      commit,
      ...(extra.baseCommit ? { baseCommit: extra.baseCommit } : {}),
      isUncommittedRelease: Boolean(extra.isUncommittedRelease),
      mode: extra.mode || 'build'
    };
  };

  // 0. Versión explícita (--version X.Y.Z)
  if (explicitVersion) {
    const parsed = parseSemver(explicitVersion);
    if (!parsed) {
      throw new Error(`Versión explícita inválida: "${explicitVersion}". Use formato X.Y.Z (ej. 2.8.0).`);
    }
    if (isPrepare) {
      return makeResult(parsed.major, parsed.minor, parsed.build, 'pending', {
        baseCommit: normalizedEnvCommit,
        isUncommittedRelease: true,
        mode: 'prepare-explicit'
      });
    }
    return makeResult(parsed.major, parsed.minor, parsed.build, normalizedEnvCommit, {
      isUncommittedRelease: false,
      mode: 'build-explicit'
    });
  }

  // 1. Modo --prepare (antes de hacer git commit)
  if (isPrepare) {
    const alreadyPreparedOnHead =
      prevCommit === 'pending' &&
      Boolean(prevBaseCommit) &&
      prevBaseCommit === normalizedEnvCommit;

    if (alreadyPreparedOnHead && normalizedBump === 'patch') {
      return makeResult(prevMajor, prevMinor, prevBuild, 'pending', {
        baseCommit: prevBaseCommit,
        isUncommittedRelease: true,
        mode: 'prepare-idempotent'
      });
    }

    if (normalizedBump === 'major') {
      return makeResult(prevMajor + 1, 0, 0, 'pending', {
        baseCommit: normalizedEnvCommit,
        isUncommittedRelease: true,
        mode: 'prepare-major'
      });
    }

    if (normalizedBump === 'minor') {
      return makeResult(prevMajor, prevMinor + 1, 0, 'pending', {
        baseCommit: normalizedEnvCommit,
        isUncommittedRelease: true,
        mode: 'prepare-minor'
      });
    }

    // Incremento patch/build para el próximo commit real.
    // En la serie 2.7 heredada aseguramos superar el conteo de commits existente
    // (evitando retroceder respecto a versiones ya desplegadas como v2.7.204).
    const baseBuild = (prevMajor === 2 && prevMinor === 7)
      ? Math.max(prevBuild, Number(gitCount) || 0)
      : prevBuild;

    return makeResult(prevMajor, prevMinor, baseBuild + 1, 'pending', {
      baseCommit: normalizedEnvCommit,
      isUncommittedRelease: true,
      mode: 'prepare-patch'
    });
  }

  // 2. Modo build con salto explícito --major / --minor
  if (normalizedBump === 'major') {
    return makeResult(prevMajor + 1, 0, 0, normalizedEnvCommit, {
      isUncommittedRelease: false,
      mode: 'build-major'
    });
  }
  if (normalizedBump === 'minor') {
    return makeResult(prevMajor, prevMinor + 1, 0, normalizedEnvCommit, {
      isUncommittedRelease: false,
      mode: 'build-minor'
    });
  }

  // 3. Build idempotente sobre el mismo commit ya sellado
  if (!isPlaceholderCommitHash(normalizedEnvCommit) && prevCommit === normalizedEnvCommit) {
    return makeResult(prevMajor, prevMinor, prevBuild, normalizedEnvCommit, {
      isUncommittedRelease: false,
      mode: 'build-idempotent'
    });
  }

  // 4. Manejo de lanzamiento preparado con --prepare
  if (prevCommit === 'pending') {
    // 4a. Validación local antes de confirmar el commit preparado (HEAD sigue siendo baseCommit)
    if (prevBaseCommit && normalizedEnvCommit === prevBaseCommit) {
      return makeResult(prevMajor, prevMinor, prevBuild, 'pending', {
        baseCommit: prevBaseCommit,
        isUncommittedRelease: true,
        mode: 'build-preserve-pending'
      });
    }

    // 4b. Este commit es exactamente el lanzamiento preparado (parent === baseCommit)
    if (!prevBaseCommit || (normalizedParent && prevBaseCommit === normalizedParent)) {
      return makeResult(prevMajor, prevMinor, prevBuild, normalizedEnvCommit, {
        isUncommittedRelease: false,
        mode: 'build-finalize-prepared'
      });
    }

    // 4c. Se crearon commits adicionales después del lanzamiento preparado sin volver a correr --prepare
    const delta = Number.isInteger(commitsSinceBase) && commitsSinceBase >= 1
      ? Math.max(1, commitsSinceBase - 1)
      : 1;

    return makeResult(prevMajor, prevMinor, prevBuild + delta, normalizedEnvCommit, {
      isUncommittedRelease: false,
      mode: 'build-after-prepared'
    });
  }

  // 5. Commit nuevo sin --prepare (flujo directo): calcular delta real desde prevCommit
  if (Number.isInteger(commitsSinceBase)) {
    const delta = Math.max(0, commitsSinceBase);
    return makeResult(prevMajor, prevMinor, prevBuild + delta, normalizedEnvCommit, {
      isUncommittedRelease: false,
      mode: delta === 0 ? 'build-no-functional-delta' : 'build-direct-delta'
    });
  }

  // Fallback cuando git no tiene el ancla disponible (ej. clon superficial sin baseCommit)
  const fallbackBuild = (prevMajor === 2 && prevMinor === 7)
    ? Math.max(Number(gitCount) || 0, prevBuild + 1)
    : prevBuild + 1;

  return makeResult(prevMajor, prevMinor, fallbackBuild, normalizedEnvCommit, {
    isUncommittedRelease: false,
    mode: 'build-fallback-increment'
  });
};

const parseGitCommitBlock = (block) => {
  const parts = block.trim().split('|||');
  if (parts.length < 6) return null;

  const [fullHash, shortHash, authorName, authorEmail, isoDate, subject, body = ''] = parts;
  if (!subject || isVersionBumpCommit(subject)) return null;

  const { dateStr, timeStr } = formatLocalDateAndTime(isoDate);
  const authorFormatted = authorEmail?.toLowerCase()?.includes('raul')
    ? 'Ing. Raúl Sosa'
    : (authorName || 'Desarrollador');

  const changes = [];
  const rawSegments = subject.split(/,\s*(?=(?:feat|fix|perf|security|refactor|chore)(?:\([a-z0-9_,-]+\))?:)/i);

  if (rawSegments.length > 1) {
    rawSegments.forEach((seg) => {
      changes.push({
        type: parseCommitType(seg),
        text: formatCommitTitle(seg)
      });
    });
  } else {
    changes.push({
      type: parseCommitType(subject),
      text: formatCommitTitle(subject)
    });
  }

  if (body && body.trim()) {
    const bodyLines = body
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('Co-authored-by') && !l.startsWith('Signed-off-by'));

    bodyLines.forEach((line) => {
      if (line.startsWith('-') || line.startsWith('*')) {
        const cleanedLine = line.replace(/^[-*]\s*/, '');
        if (cleanedLine) {
          changes.push({
            type: parseCommitType(cleanedLine),
            text: cleanedLine
          });
        }
      }
    });
  }

  return {
    id: shortHash,
    commit: shortHash,
    fullCommit: fullHash,
    description: formatCommitTitle(subject),
    author: authorFormatted,
    date: dateStr,
    time: timeStr,
    isGitCommit: true,
    changes
  };
};

/**
 * Construye un changelog limpio:
 * - Excluye todos los commits de bump/sync de versión.
 * - Fusiona el git log reciente con el `public/changelog.json` existente para evitar
 *   truncamiento cuando CI/Vercel clona con shallow depth (ej. depth = 10).
 * - Preserva series semánticas anteriores (ej. v2.7.x tras pasar a v2.8.0).
 */
export const buildCleanChangelog = ({
  gitLogRaw = '',
  existingChangelog = [],
  major = 2,
  minor = 7,
  buildNumber = 101,
  displayVersion = `v${major}.${minor}.${buildNumber}`,
  envCommit = 'local',
  isUncommittedRelease = false,
  maxEntries = 150
} = {}) => {
  const existingClean = (Array.isArray(existingChangelog) ? existingChangelog : []).filter((entry) => {
    if (!entry || typeof entry !== 'object') return false;
    if (entry.isPlaceholder) return false;
    if (isVersionBumpCommit(entry.description)) return false;
    return true;
  });

  const existingByCommit = new Map();
  existingClean.forEach((entry) => {
    const key = String(entry.commit || entry.id || '').trim().toLowerCase();
    if (key) existingByCommit.set(key, entry);
  });

  const freshEntries = [];
  const seenCommits = new Set();

  if (gitLogRaw) {
    const commitBlocks = gitLogRaw.split('<<<COMMIT_END>>>').filter((b) => b.trim());
    commitBlocks.forEach((block) => {
      const parsed = parseGitCommitBlock(block);
      if (!parsed) return;
      const key = String(parsed.commit || '').trim().toLowerCase();
      if (!key || seenCommits.has(key)) return;
      seenCommits.add(key);
      freshEntries.push(parsed);
    });
  }

  // Preservar historial anterior que no vino en gitLogRaw (crucial en clones superficiales de Vercel)
  const mergedRaw = [...freshEntries];
  existingClean.forEach((entry) => {
    const key = String(entry.commit || entry.id || '').trim().toLowerCase();
    if (!key || seenCommits.has(key)) return;
    seenCommits.add(key);
    mergedRaw.push(entry);
  });

  const limited = mergedRaw.slice(0, maxEntries);

  const finalized = limited.map((entry, idx) => {
    const key = String(entry.commit || entry.id || '').trim().toLowerCase();
    const prevEntry = existingByCommit.get(key);
    const prevParsed = prevEntry ? parseSemver(prevEntry.version) : null;
    const hasDifferentSeries = Boolean(
      prevParsed && (prevParsed.major !== major || prevParsed.minor !== minor)
    );

    let versionTag;
    if (!isUncommittedRelease && idx === 0) {
      versionTag = `v${major}.${minor}.${buildNumber}`;
    } else if (hasDifferentSeries) {
      versionTag = prevEntry.version;
    } else {
      const computedBuild = isUncommittedRelease
        ? (buildNumber - 1 - idx)
        : (buildNumber - idx);

      if (computedBuild >= 0) {
        versionTag = `v${major}.${minor}.${computedBuild}`;
      } else if (prevEntry?.version) {
        versionTag = prevEntry.version;
      } else {
        versionTag = `v${major}.${minor}.0`;
      }
    }

    return {
      ...entry,
      id: entry.commit || entry.id || versionTag,
      version: versionTag,
      isOfficial: idx < 10,
      isGitCommit: entry.isGitCommit ?? true
    };
  });

  if (finalized.length === 0) {
    const { dateStr, timeStr } = formatLocalDateAndTime(new Date());
    finalized.push({
      id: displayVersion,
      version: displayVersion,
      commit: isPlaceholderCommitHash(envCommit) ? 'local' : envCommit,
      description: 'Actualización y estabilidad del sistema',
      author: 'Ing. Raúl Sosa',
      date: dateStr,
      time: timeStr,
      isOfficial: true,
      changes: [
        { type: 'feature', text: 'Control automático de versiones por lanzamiento' }
      ]
    });
  }

  return finalized;
};
