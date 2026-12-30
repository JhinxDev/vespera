param(
  [string]$SshHost,
  [int]$CtId = 0,
  [string]$BindIp,
  [int]$Port = 0,
  [string]$StackDir,
  [string]$PublicHealthUrl,
  [string]$ImagePrefix,
  [string]$Timezone,
  [string]$SyncMediaPath,
  [switch]$SkipTests,
  [switch]$AllowDirty,
  [switch]$SkipPushCheck,
  [switch]$Rollback,
  # With -Rollback: do not wait for an upload that hangs, or for a post that is due.
  [switch]$Force
)

$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$LocalConfigPath = Join-Path $RepoRoot ".deploy.local.json"

$cfg = @{}
if (Test-Path $LocalConfigPath) {
  $cfg = Get-Content -Raw -Path $LocalConfigPath | ConvertFrom-Json -AsHashtable
}

if (-not $SshHost) { $SshHost = $cfg["sshHost"] }
if ($CtId -le 0 -and $cfg.ContainsKey("ctId")) { $CtId = [int]$cfg["ctId"] }
if (-not $BindIp) { $BindIp = $cfg["bindIp"] }
if ($Port -le 0) { $Port = if ($cfg.ContainsKey("port")) { [int]$cfg["port"] } else { 4660 } }
if (-not $StackDir) { $StackDir = if ($cfg["stackDir"]) { [string]$cfg["stackDir"] } else { "/opt/stacks/vespera" } }
if (-not $PublicHealthUrl) { $PublicHealthUrl = $cfg["publicHealthUrl"] }
if (-not $ImagePrefix) { $ImagePrefix = if ($cfg["imagePrefix"]) { [string]$cfg["imagePrefix"] } else { "release-" } }
if (-not $Timezone) { $Timezone = if ($cfg["timezone"]) { [string]$cfg["timezone"] } else { "UTC" } }

if (-not $SshHost -or $CtId -le 0 -or -not $BindIp) {
  throw "Missing deploy target. Set sshHost, ctId, and bindIp in .deploy.local.json or pass -SshHost, -CtId, -BindIp."
}

function Invoke-CtBash {
  param([Parameter(Mandatory = $true)][string]$Script)
  $lfScript = $Script.Replace("`r`n", "`n").Replace("`r", "`n")
  $b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($lfScript))
  $remoteCmd = "pct exec $CtId -- bash -lc `"echo $b64 | base64 -d | bash`""
  & ssh -o BatchMode=yes -o ConnectTimeout=15 $SshHost $remoteCmd
  if ($LASTEXITCODE -ne 0) {
    throw "Remote container command failed on $SshHost CT $CtId (exit $LASTEXITCODE)."
  }
}

function Run-LocalStep {
  param(
    [Parameter(Mandatory = $true)][string]$Label,
    [Parameter(Mandatory = $true)][scriptblock]$Action
  )
  Write-Host "=> $Label"
  & $Action
  if ($LASTEXITCODE -ne 0) {
    throw "$Label failed (exit $LASTEXITCODE)."
  }
}

if ($SyncMediaPath) {
  $resolvedMedia = (Resolve-Path $SyncMediaPath).Path
  if (-not (Test-Path $resolvedMedia -PathType Container)) {
    throw "SyncMediaPath is not a directory: $SyncMediaPath"
  }
  $parentDir = Split-Path -Parent $resolvedMedia
  $leafName = Split-Path -Leaf $resolvedMedia
  Write-Host "=> Syncing media directory '$leafName' to ${SshHost}:CT${CtId}:$StackDir/data/media/$leafName"
  Invoke-CtBash "set -euo pipefail; mkdir -p '$StackDir/data/media'"
  $pipeCmd = "tar -cf - -C `"$parentDir`" `"$leafName`" | ssh -o BatchMode=yes $SshHost `"pct exec $CtId -- tar -xf - -C '$StackDir/data/media'`""
  & cmd.exe /c $pipeCmd
  if ($LASTEXITCODE -ne 0) {
    throw "Media sync failed (exit $LASTEXITCODE)."
  }
  Write-Host "Media sync complete: $StackDir/data/media/$leafName"
  if (-not $Rollback -and -not $PSBoundParameters.ContainsKey("SkipTests")) {
    return
  }
}

# Bash for the deploy and the rollback. The here-string has single quotes, so PowerShell leaves it alone.
$guardScript = @'
# A restart during an upload leaves a post that may or may not be public.
wait_for_quiet() {
  local misses=0 health state
  for _ in $(seq 1 240); do
    if ! health=$(curl -fsS --max-time 10 "$HEALTH_URL" 2>/dev/null); then
      misses=$((misses + 1))
      # Nothing answers, so nothing is uploading.
      if [ "$misses" -ge 3 ]; then
        return 0
      fi
      sleep 5
      continue
    fi
    misses=0
    state=$(printf '%s' "$health" | docker exec -i vespera node -e '
      let text = "";
      process.stdin.on("data", chunk => (text += chunk));
      process.stdin.on("end", () => {
        const { scheduler = {}, summary = {} } = JSON.parse(text);
        if (scheduler.running || (summary.jobsByStatus || {}).running > 0) return console.log("busy");
        const soon = scheduler.enabled && Date.parse(scheduler.nextPublishAt) - Date.now() < 300000;
        console.log(soon ? "soon " + scheduler.nextPublishAt : "free");
      });
    ') || state="unknown"
    case "$state" in
      free) return 0 ;;
      soon*)
        echo "A post is due at ${state#soon }. Nothing was changed. Run this again once it has gone out." >&2
        return 1
        ;;
      busy) echo "An upload is running. Waiting for it to end." ;;
      *) echo "Could not read the health answer. Trying again." ;;
    esac
    sleep 5
  done
  echo "Still not safe to restart after 20 minutes. Nothing was changed. Run this again later." >&2
  return 1
}
'@

if ($Rollback) {
  Write-Host "=> Rolling back Vespera on ${SshHost} CT ${CtId} ($StackDir)"
  $rollbackScript = @"
set -euo pipefail
HEALTH_URL="http://${BindIp}:${Port}/api/health"
$guardScript
latest_backup=`$(ls -1t "$StackDir/releases"/compose.before-*.yaml 2>/dev/null | head -n 1 || true)
if [ -z "`$latest_backup" ]; then
  echo "No rollback compose backup found in $StackDir/releases" >&2
  exit 1
fi
$(if ($Force) { "" } else { "wait_for_quiet" })
cp "`$latest_backup" "$StackDir/compose.yaml"
wanted=`$(awk '/image:/ {print `$2; exit}' "`$latest_backup")
# Only an answer from the container of that release counts.
started=1
docker compose -f "$StackDir/compose.yaml" up -d --remove-orphans || started=0
ok=0
for _ in `$(seq 1 30); do
  if [ "`$started" -eq 0 ]; then
    break
  fi
  if [ "`$(docker inspect -f '{{.Config.Image}}' vespera 2>/dev/null)" = "`$wanted" ] && curl -fsS "http://${BindIp}:${Port}/api/health" >/dev/null 2>&1; then
    ok=1
    break
  fi
  sleep 1.5
done
if [ "`$ok" -ne 1 ]; then
  docker logs --tail 60 vespera || true
  exit 1
fi
echo "Rolled back cleanly using `$latest_backup"
curl -fsS "http://${BindIp}:${Port}/api/health"
echo
"@
  Invoke-CtBash $rollbackScript
  return
}

Set-Location $RepoRoot

if (-not $AllowDirty) {
  $dirty = git status --porcelain
  if ($dirty) {
    throw "Working tree has uncommitted changes. Commit or pass -AllowDirty before deploying.`n$dirty"
  }
}

if (-not $SkipPushCheck) {
  $upstream = git rev-parse --abbrev-ref --symbolic-full-name "@{u}" 2>$null
  if ($LASTEXITCODE -eq 0 -and $upstream) {
    $ahead = [int](git rev-list --count "$upstream..HEAD")
    if ($ahead -gt 0) {
      throw "Local branch is $ahead commit(s) ahead of $upstream. Push first or pass -SkipPushCheck."
    }
  }
}

if (-not $SkipTests) {
  Run-LocalStep "Typecheck" { npm run typecheck }
  Run-LocalStep "Tests (including hygiene)" { npm test }
  Run-LocalStep "Build server" { npm run build:server }
  Run-LocalStep "Build web" { npm run build:web }
}

$sha = (git rev-parse --short=12 HEAD).Trim()
$fullSha = (git rev-parse HEAD).Trim()
$imageTag = "vespera:${ImagePrefix}$sha"
$buildDir = "$StackDir/build/$sha"

Write-Host "=> Preparing CT $CtId directories and verifying channels.local.json"
$prepScript = @"
set -euo pipefail
mkdir -p "$StackDir/data/profiles" "$StackDir/data/evidence" "$StackDir/data/media" "$StackDir/releases" "$StackDir/build"
if [ ! -f "$StackDir/channels.local.json" ]; then
  echo "Missing $StackDir/channels.local.json on CT $CtId" >&2
  exit 1
fi
rm -rf "$buildDir"
mkdir -p "$buildDir"
"@
Invoke-CtBash $prepScript

Write-Host "=> Streaming git archive ($sha) to ${SshHost}:CT${CtId}:$buildDir"
$archiveRef = if ($AllowDirty) { "HEAD" } else { $fullSha }
$archiveCmd = "git -C `"$RepoRoot`" archive --format=tar $archiveRef | ssh -o BatchMode=yes $SshHost `"pct exec $CtId -- tar -xf - -C '$buildDir'`""
& cmd.exe /c $archiveCmd
if ($LASTEXITCODE -ne 0) {
  throw "Failed to stream source archive (exit $LASTEXITCODE)."
}

$publicBaseUrl = ""
if ($PublicHealthUrl) {
  try {
    $uri = [Uri]$PublicHealthUrl
    $publicBaseUrl = "$($uri.Scheme)://$($uri.Authority)"
  } catch {
    $publicBaseUrl = ""
  }
}

$publicBaseEnvLine = if ($publicBaseUrl) { "`n      VESPERA_PUBLIC_BASE_URL: `"$publicBaseUrl`"" } else { "" }

$composeYaml = @"
name: vespera
services:
  vespera:
    image: $imageTag
    container_name: vespera
    hostname: vespera
    restart: unless-stopped
    shm_size: "1gb"
    ports:
      - "${BindIp}:${Port}:4660"
    environment:
      NODE_ENV: production
      TZ: "$Timezone"
      VESPERA_DOCKER: "1"
      VESPERA_HOST: "0.0.0.0"
      VESPERA_PORT: "4660"
      VESPERA_DATA_DIR: "/data"
      VESPERA_CHANNELS_FILE: "/app/channels.local.json"
      VESPERA_BROWSER_PATH: "/usr/bin/google-chrome-stable"$publicBaseEnvLine
    env_file:
      - path: "$StackDir/.env"
        required: false
    volumes:
      - "$StackDir/data:/data"
      - "$StackDir/channels.local.json:/app/channels.local.json:ro"
    labels:
      com.centurylinklabs.watchtower.enable: "false"
    logging:
      driver: json-file
      options:
        max-size: "10m"
        max-file: "3"
"@
$composeB64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($composeYaml.Replace("`r`n", "`n")))

Write-Host "=> Building $imageTag on CT $CtId and deploying with automatic rollback guard"
# Also plain Bash: a copy of the database as it was before this release.
$backupScript = @'
backup_database() {
  if ! curl -fsS --max-time 10 "$HEALTH_URL" >/dev/null 2>&1; then
    echo "Vespera does not answer, so this release has no database copy." >&2
    return 0
  fi
  docker exec vespera node -e '
    const { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } = require("node:fs");
    const { DatabaseSync } = require("node:sqlite");
    const folder = "/data/backups";
    mkdirSync(folder, { recursive: true });
    // Another try of the same release adds a copy. The one from before the first try stays.
    const first = folder + "/" + process.argv[1];
    const target = existsSync(first) ? first.replace(/[.]sqlite$/, "-" + Date.now() + ".sqlite") : first;
    rmSync(target + ".tmp", { force: true });
    const db = new DatabaseSync("/data/vespera.sqlite");
    db.exec("PRAGMA busy_timeout = 10000");
    db.prepare("VACUUM INTO ?").run(target + ".tmp");
    db.close();
    renameSync(target + ".tmp", target);
    readdirSync(folder)
      .filter(name => /^vespera-before-.*[.]sqlite$/.test(name))
      .map(name => folder + "/" + name)
      .filter(file => file !== first)
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
      .slice(target === first ? 1 : 2)
      .forEach(old => rmSync(old));
  ' "vespera-before-$RELEASE.sqlite" </dev/null || {
    echo "The database could not be copied. Nothing was changed." >&2
    return 1
  }
}
'@

$deployScript = @"
set -euo pipefail
HEALTH_URL="http://${BindIp}:${Port}/api/health"
RELEASE="$sha"
$guardScript
$backupScript
docker build -t "$imageTag" "$buildDir"
wait_for_quiet
backup_database
# The copy took a moment, and an upload can have started meanwhile.
wait_for_quiet
backup_file="$StackDir/releases/compose.before-$sha.yaml"
# Deployed again, a release must not become its own way back.
if [ -f "$StackDir/compose.yaml" ] && ! grep -q "image: $imageTag`$" "$StackDir/compose.yaml"; then
  cp "$StackDir/compose.yaml" "`$backup_file"
fi
echo "$composeB64" | base64 -d > "$StackDir/compose.yaml"
# If this fails, the check below brings the release before back. The old container may still answer then,
# so only the container of this release counts.
started=1
docker compose -f "$StackDir/compose.yaml" up -d --remove-orphans || started=0

ok=0
for _ in `$(seq 1 30); do
  if [ "`$started" -eq 0 ]; then
    break
  fi
  if [ "`$(docker inspect -f '{{.Config.Image}}' vespera 2>/dev/null)" = "$imageTag" ] && curl -fsS "http://${BindIp}:${Port}/api/health" >/dev/null 2>&1; then
    ok=1
    break
  fi
  sleep 1.5
done

if [ "`$ok" -ne 1 ]; then
  echo "Health check failed for $imageTag; logs follow:" >&2
  docker logs --tail 60 vespera >&2 || true
  if [ -f "`$backup_file" ]; then
    echo "Restoring previous compose from `$backup_file" >&2
    cp "`$backup_file" "$StackDir/compose.yaml"
    docker compose -f "$StackDir/compose.yaml" up -d --remove-orphans || true
  fi
  rm -rf "$buildDir"
  exit 1
fi

rm -rf "$buildDir"
# Only the two newest rollback files stay.
ls -1t "$StackDir/releases"/compose.before-*.yaml 2>/dev/null | tail -n +3 | xargs -r rm -f || true

prev_img=""
if [ -f "`$backup_file" ]; then
  prev_img=`$(awk '/image:/ {print `$2; exit}' "`$backup_file" || true)
fi
for img in `$(docker images --format '{{.Repository}}:{{.Tag}}' vespera | grep "^vespera:${ImagePrefix}" || true); do
  if [ "`$img" != "$imageTag" ] && [ "`$img" != "`$prev_img" ]; then
    docker image rm "`$img" >/dev/null 2>&1 || true
  fi
done

echo "DEPLOY_SUCCESS image=$imageTag commit=$fullSha"
curl -fsS "http://${BindIp}:${Port}/api/health"
echo
"@
Invoke-CtBash $deployScript

if ($PublicHealthUrl) {
  Write-Host "=> Verifying $PublicHealthUrl"
  $code = & curl.exe -sS --max-time 10 -o NUL -w "%{http_code}" $PublicHealthUrl
  Write-Host "Public health HTTP code: $code"
}
