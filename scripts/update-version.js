import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  buildCleanChangelog,
  computeNextVersion,
  isPlaceholderCommitHash,
  isVersionBumpCommit
} from '../src/utils/versioning.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const runGitSafe = (args, cwd = rootDir) => {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
  } catch {
    return '';
  }
};

export const parseCliFlags = (argv = []) => {
  const args = Array.isArray(argv) ? argv : [];
  let isPrepare = false;
  let bumpType = 'patch';
  let explicitVersion = '';

  for (let i = 0; i < args.length; i += 1) {
    const token = String(args[i] || '').trim();
    if (token === '--prepare' || token === '-p') {
      isPrepare = true;
    } else if (token === '--major') {
      bumpType = 'major';
    } else if (token === '--minor') {
      bumpType = 'minor';
    } else if (token === '--patch') {
      bumpType = 'patch';
    } else if (token === '--version' && args[i + 1]) {
      explicitVersion = String(args[i + 1]).trim();
      i += 1;
    } else if (token.startsWith('--version=')) {
      explicitVersion = token.slice('--version='.length).trim();
    }
  }

  return { isPrepare, bumpType, explicitVersion };
};

export const runVersionUpdate = (argv = process.argv.slice(2), cwd = rootDir) => {
  const versionFilePath = path.join(cwd, 'src', 'config', 'version.json');
  const publicVersionPath = path.join(cwd, 'public', 'version.json');
  const distVersionPath = path.join(cwd, 'dist', 'version.json');
  const publicChangelogJsonPath = path.join(cwd, 'public', 'changelog.json');

  const { isPrepare, bumpType, explicitVersion } = parseCliFlags(argv);

  let prevData = {
    major: 2,
    minor: 7,
    build: 101,
    commit: 'local',
    version: '2.7.101'
  };

  if (fs.existsSync(versionFilePath)) {
    try {
      prevData = JSON.parse(fs.readFileSync(versionFilePath, 'utf8'));
    } catch {}
  }

  let existingChangelog = [];
  if (fs.existsSync(publicChangelogJsonPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(publicChangelogJsonPath, 'utf8'));
      if (Array.isArray(parsed)) {
        existingChangelog = parsed;
      }
    } catch {}
  }

  const gitCommit = runGitSafe(['rev-parse', '--short', 'HEAD'], cwd);
  const parentCommit = runGitSafe(['rev-parse', '--short', 'HEAD~1'], cwd);
  const gitCountRaw = runGitSafe(['rev-list', '--count', 'HEAD'], cwd);
  const gitCount = parseInt(gitCountRaw, 10) || 0;
  const gitLogRaw = runGitSafe(
    ['log', '-n', '250', '--pretty=format:%H|||%h|||%an|||%ae|||%aI|||%s|||%b<<<COMMIT_END>>>'],
    cwd
  );

  const envCommit = (
    process.env.VERCEL_GIT_COMMIT_SHA ||
    process.env.GITHUB_SHA ||
    process.env.VITE_APP_VERSION ||
    gitCommit ||
    prevData.commit ||
    'local'
  ).slice(0, 7);

  // Contar commits reales desde el último ancla conocido para soportar commits sin --prepare
  const rawAnchor = prevData.commit === 'pending'
    ? prevData.baseCommit
    : (!isPlaceholderCommitHash(prevData.commit) ? prevData.commit : '');
  const anchorCommit = /^[a-f0-9]{7,40}$/i.test(String(rawAnchor || '').trim())
    ? String(rawAnchor).trim()
    : '';

  let commitsSinceBase = null;
  if (anchorCommit && anchorCommit !== envCommit) {
    try {
      const subjectsRaw = execFileSync(
        'git',
        ['log', `${anchorCommit}..HEAD`, '--pretty=format:%s'],
        { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
      );
      const subjects = subjectsRaw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      commitsSinceBase = subjects.filter((s) => !isVersionBumpCommit(s)).length;
    } catch {
      commitsSinceBase = null;
    }
  }

  const next = computeNextVersion({
    prevData,
    envCommit,
    parentCommit,
    gitCount,
    commitsSinceBase,
    isPrepare,
    bumpType,
    explicitVersion
  });

  const now = Date.now();
  const versionData = {
    major: next.major,
    minor: next.minor,
    build: next.build,
    version: next.version,
    displayVersion: next.displayVersion,
    shortDisplay: next.shortDisplay,
    commit: next.commit,
    ...(next.baseCommit ? { baseCommit: next.baseCommit } : {}),
    timestamp: now,
    updatedAt: new Date(now).toISOString()
  };

  fs.mkdirSync(path.dirname(versionFilePath), { recursive: true });
  fs.writeFileSync(versionFilePath, JSON.stringify(versionData, null, 2) + '\n', 'utf8');

  fs.mkdirSync(path.dirname(publicVersionPath), { recursive: true });
  fs.writeFileSync(publicVersionPath, JSON.stringify(versionData, null, 2) + '\n', 'utf8');

  if (fs.existsSync(path.join(cwd, 'dist'))) {
    fs.writeFileSync(distVersionPath, JSON.stringify(versionData, null, 2) + '\n', 'utf8');
  }

  const generatedChangelog = buildCleanChangelog({
    gitLogRaw,
    existingChangelog,
    major: next.major,
    minor: next.minor,
    buildNumber: next.build,
    displayVersion: next.displayVersion,
    envCommit: next.commit,
    isUncommittedRelease: next.isUncommittedRelease,
    maxEntries: 150
  });

  fs.mkdirSync(path.dirname(publicChangelogJsonPath), { recursive: true });
  fs.writeFileSync(publicChangelogJsonPath, JSON.stringify(generatedChangelog, null, 2) + '\n', 'utf8');

  const commitLabel = next.commit === 'pending'
    ? `pending (base #${next.baseCommit || 'head'})`
    : `#${next.commit}`;

  console.log(`[Version Sync:${next.mode}] ${next.displayVersion} (commit ${commitLabel}, build #${next.build})`);
  console.log(`[Changelog Sync] ${generatedChangelog.length} lanzamientos limpios en public/changelog.json (sin commits de bump).`);

  return { versionData, changelogCount: generatedChangelog.length, mode: next.mode };
};

const isDirectExecution = process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectExecution) {
  runVersionUpdate();
}
