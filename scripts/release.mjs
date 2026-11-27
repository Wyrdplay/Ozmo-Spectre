#!/usr/bin/env node
/**
 * Release a gated commit: put it on the server, then publish it to GitHub.
 *
 * This is the LAST step of CI on the `release` branch, and it only runs after
 * scan, typecheck, build and the smoke suites passed on the same commit. It is
 * a script in this repository rather than steps in TeamCity so the release is
 * versioned with the thing it releases, and can be read and dry-run here.
 *
 *   node scripts/release.mjs --checkout D:\dev\Ozmo-Spectre
 *        [--commit <sha>]          default: HEAD of the tree this script is in
 *        [--remote hub]            where the server checkout fetches the commit
 *        [--publish origin]        the server checkout's remote for GitHub
 *        [--no-publish]            deploy only
 *        [--health http://127.0.0.1:4821]
 *        [--keep 10]               release backups to keep
 *        [--allow-rollback]        permit a commit that is not ahead of the server
 *        [--dry-run]               print what would change, change nothing
 *
 * ## The server is a CHECKOUT, not an artifact
 *
 * The board runs as `docker compose` in one checkout on the server, and its
 * vault is `./.docker/vault` RELATIVE TO THAT COMPOSE FILE. Running compose
 * from the build agent's own checkout would start the board on an empty vault
 * while the real one sat untouched. So a release moves the SERVER checkout to
 * the released commit and builds there; the agent's checkout only proves the
 * commit and names it.
 *
 * ## Order, and why
 *
 *  1. REFUSE EARLY. The server checkout must be clean, the commit must be on
 *     `main` (a release cannot ship work main never saw) and ahead of what is
 *     deployed. Nothing has changed yet if any of these fail.
 *  2. BUILD WHILE THE OLD BOARD STILL SERVES. The image build is the slow
 *     part and the likeliest to fail; the board stays up through it.
 *  3. STOP, BACK UP, START. The vault is archived with the board stopped, so
 *     the database and the markdown beside it are one moment in time. The
 *     archive is a tarball made INSIDE a container: vault paths are longer
 *     than Windows will copy.
 *  4. PROVE IT. The running container must be the image just built and must
 *     answer /api/health. If it does not, the previous image and commit are
 *     put back and the release fails — a red build never leaves a dead board.
 *  5. PUBLISH LAST. GitHub only ever receives a commit that is already
 *     serving. `main` and `release` there both move to it, fast-forward only.
 *
 * Exit: 0 only when the server is serving the commit and (unless
 * --no-publish) GitHub has it.
 */
import { spawnSync } from 'child_process'
import fs from 'fs'
import path from 'path'

const args = process.argv.slice(2)
const flag = (n, d) => {
  const i = args.indexOf(n)
  return i >= 0 && args[i + 1] ? args[i + 1] : d
}
const has = (n) => args.includes(n)

const REPO = path.resolve(path.join(import.meta.dirname, '..'))
const CHECKOUT = flag('--checkout', null) && path.resolve(flag('--checkout', null))
const REMOTE = flag('--remote', 'hub')
const PUBLISH = has('--no-publish') ? null : flag('--publish', 'origin')
const HEALTH = flag('--health', 'http://127.0.0.1:4821').replace(/\/$/, '')
const KEEP = Number(flag('--keep', '10'))
const DRY = has('--dry-run')
const ALLOW_ROLLBACK = has('--allow-rollback')

const IMAGE = 'ozmo-spectre:dev'
const PREVIOUS = 'ozmo-spectre:previous'
const BACKUP_PREFIX = 'vault-pre-release-'

const log = (m) => console.log(`[release] ${m}`)
const fail = (m) => {
  console.error(`[release] FAILED: ${m}`)
  process.exit(1)
}

/** Run and return trimmed stdout; a non-zero exit is fatal unless `soft`. */
function read(cmd, argv, { cwd, soft = false } = {}) {
  const r = spawnSync(cmd, argv, { cwd, encoding: 'utf8' })
  if (r.status !== 0) {
    if (soft) return null
    fail(`${cmd} ${argv.join(' ')}\n${(r.stderr || r.stdout || r.error?.message || '').trim()}`)
  }
  return (r.stdout ?? '').trim()
}

/** Run a command that CHANGES something. Printed always; skipped in a dry run. */
function run(cmd, argv, { cwd, env, soft = false } = {}) {
  console.log(`[release] ${DRY ? '[dry-run] ' : '> '}${cmd} ${argv.join(' ')}`)
  if (DRY) return true
  const r = spawnSync(cmd, argv, { cwd, stdio: 'inherit', env: { ...process.env, ...env } })
  if (r.status !== 0 && !soft) fail(`${cmd} ${argv.join(' ')} exited ${r.status ?? r.error?.message}`)
  return r.status === 0
}

const git = (argv, opts) => read('git', ['-C', CHECKOUT, ...argv], opts)
const compose = (argv, opts) => run('docker', ['compose', ...argv], { cwd: CHECKOUT, ...opts })
const imageId = (ref) => read('docker', ['image', 'inspect', ref, '--format', '{{.Id}}'], { soft: true })

async function healthy(timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs
  let last = 'no attempt yet'
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${HEALTH}/api/health`, { signal: AbortSignal.timeout(3000) })
      if (r.ok && (await r.json()).ok === true) return true
      last = `HTTP ${r.status}`
    } catch (e) {
      last = e?.message ?? String(e)
    }
    await new Promise((r) => setTimeout(r, 1000))
  }
  log(`no healthy answer from ${HEALTH}/api/health (last: ${last})`)
  return false
}

// ------------------------------------------------------------ 1. refuse early
if (!CHECKOUT) fail('--checkout <the server checkout that runs docker compose> is required')
if (!fs.existsSync(path.join(CHECKOUT, 'docker-compose.yml'))) fail(`${CHECKOUT} has no docker-compose.yml`)
if (!fs.existsSync(path.join(CHECKOUT, '.docker', 'vault'))) {
  fail(`${CHECKOUT} has no .docker/vault — this is not the checkout the board runs from`)
}

const commit = read('git', ['-C', REPO, 'rev-parse', '--verify', `${flag('--commit', 'HEAD')}^{commit}`])
const short = commit.slice(0, 10)

const dirty = git(['status', '--porcelain', '--untracked-files=no'])
if (dirty) fail(`the server checkout has local edits; a release will not overwrite them:\n${dirty}`)

run('git', ['-C', CHECKOUT, 'fetch', '--quiet', REMOTE])
const deployed = git(['rev-parse', 'HEAD'])
// A dry run has not fetched, so it can only judge a commit the checkout already holds.
if (!DRY || git(['cat-file', '-e', `${commit}^{commit}`], { soft: true }) !== null) {
  if (git(['merge-base', '--is-ancestor', commit, `${REMOTE}/main`], { soft: true }) === null) {
    fail(`${short} is not on ${REMOTE}/main — release a commit main already has`)
  }
  if (!ALLOW_ROLLBACK && git(['merge-base', '--is-ancestor', deployed, commit], { soft: true }) === null) {
    fail(`${short} is not ahead of the deployed ${deployed.slice(0, 10)} (pass --allow-rollback to go back on purpose)`)
  }
}
log(`releasing ${short} over ${deployed.slice(0, 10)} in ${CHECKOUT}`)

// A re-run after a failed publish finds the commit already serving: the board
// is not rebuilt or restarted a second time for a push that did not happen.
const receiptPath = path.join(CHECKOUT, '.docker', 'release.json')
const receipt = fs.existsSync(receiptPath) ? JSON.parse(fs.readFileSync(receiptPath, 'utf8')) : null
const alreadyServing = deployed === commit && receipt?.commit === commit && (await healthy(5000))

// --------------------------------------------- 2. build while the board serves
if (alreadyServing) {
  log(`${short} is already serving — not deploying it again`)
} else {
  const before = imageId(IMAGE)
  if (before) run('docker', ['image', 'tag', IMAGE, PREVIOUS])
  run('git', ['-C', CHECKOUT, 'checkout', '--quiet', '--detach', commit])

  /** Put the previous commit and image back, and start the board on them. */
  async function restore(why) {
    log(`${why} — restoring ${deployed.slice(0, 10)}`)
    run('git', ['-C', CHECKOUT, 'checkout', '--quiet', '--detach', deployed], { soft: true })
    if (before) run('docker', ['image', 'tag', PREVIOUS, IMAGE], { soft: true })
    compose(['up', '-d', '--no-build'], { soft: true })
    const back = DRY || (await healthy())
    fail(`${why}. The previous board is ${back ? 'serving again' : 'NOT ANSWERING — start it by hand'}.`)
  }

  // A root CA kept beside the vault, for a host whose HTTPS is re-signed.
  const extraCa = path.join(CHECKOUT, '.docker', 'extra-ca.pem')
  const buildEnv = !process.env.OZMO_EXTRA_CA && fs.existsSync(extraCa) ? { OZMO_EXTRA_CA: extraCa } : {}
  if (!compose(['build'], { env: buildEnv, soft: true })) await restore('the image did not build')

  // ------------------------------------------------- 3. stop, back up, start
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)
  const backups = path.join(CHECKOUT, '.docker', 'backups')
  const backupName = `${BACKUP_PREFIX}${stamp}-${short}.tgz`
  if (!DRY) fs.mkdirSync(backups, { recursive: true })

  compose(['stop'])
  const archived = run('docker', [
    'run', '--rm', '--user', '0', '--entrypoint', 'tar',
    '-v', `${path.join(CHECKOUT, '.docker', 'vault')}:/vault:ro`,
    '-v', `${backups}:/backups`,
    IMAGE, '-czf', `/backups/${backupName}.part`, '-C', '/vault', '.'
  ], { soft: true })
  if (!archived) await restore('the vault could not be backed up')
  if (!DRY) fs.renameSync(path.join(backups, `${backupName}.part`), path.join(backups, backupName))
  log(`vault backed up to ${path.join(backups, backupName)}`)

  if (!compose(['up', '-d', '--no-build'], { soft: true })) await restore('the new container did not start')

  // ------------------------------------------------------------- 4. prove it
  if (!DRY) {
    if (!(await healthy())) await restore('the new board did not become healthy')
    const built = imageId(IMAGE)
    const running = read('docker', ['inspect', 'spectre-dev', '--format', '{{.Image}}'], { soft: true })
    if (!built || running !== built) await restore(`the running container is not the image just built (${running} vs ${built})`)

    fs.writeFileSync(
      receiptPath,
      JSON.stringify({ commit, previous: deployed, image: built, backup: backupName, at: new Date().toISOString() }, null, 2)
    )
    log(`serving ${short} at ${HEALTH}`)

    // Old release backups go; anything a person made by hand is never touched.
    const old = fs.readdirSync(backups).filter((f) => f.startsWith(BACKUP_PREFIX) && f.endsWith('.tgz')).sort()
    for (const f of old.slice(0, Math.max(0, old.length - KEEP))) {
      fs.rmSync(path.join(backups, f))
      log(`pruned ${f}`)
    }
  }
}

// --------------------------------------------------------- 5. publish last
if (PUBLISH) {
  // Never prompt: on an agent a credential dialog is a build that hangs forever.
  const pushed = run('git', ['-C', CHECKOUT, 'push', PUBLISH, `${commit}:refs/heads/main`, `${commit}:refs/heads/release`], {
    env: { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
    soft: true
  })
  if (!pushed) fail(`the server is serving ${short} but the push to ${PUBLISH} failed — fix it and re-run; the deploy will not be repeated`)
  log(`published ${short} to ${PUBLISH} (main, release)`)
}
log(`${DRY ? 'dry run complete' : 'released'} ${short}`)
