<#
.SYNOPSIS
    Builds Hyper AI Terminal and installs it on this machine.

.DESCRIPTION
    1. Builds the native bridge, the image assets and the Stream Deck plugin.
    2. Links the plugin into the Stream Deck app (a link to this repository, no copy) and starts it.
    3. Installs the Claude Code hooks as a plugin folder under ~/.claude/skills.

    Everything is local. Run scripts\uninstall.ps1 to undo steps 2 and 3.

.PARAMETER SkipBuild
    Use what is already built.
.PARAMETER SkipStreamDeck
    Do not touch the Stream Deck app.
.PARAMETER SkipClaude
    Do not install the Claude Code hooks.
.PARAMETER WithStatusLine
    Also route the Claude Code status line through the bridge (adds context window, cost and
    rate limit data to the deck). Edits ~/.claude/settings.json; the previous status line
    command keeps running and is restored on uninstall.
#>
[CmdletBinding()]
param(
    [switch]$SkipBuild,
    [switch]$SkipStreamDeck,
    [switch]$SkipClaude,
    [switch]$WithStatusLine
)

$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
$uuid = 'pl.nieprzecietny.hyper-ai-terminal'
$sdPlugin = Join-Path $root "plugin\$uuid.sdPlugin"
$linked = Join-Path $env:APPDATA "Elgato\StreamDeck\Plugins\$uuid.sdPlugin"

function Invoke-Step {
    param([string]$Title, [scriptblock]$Action)
    Write-Host "==> $Title" -ForegroundColor Cyan
    $global:LASTEXITCODE = 0
    & $Action
    if ($LASTEXITCODE -ne 0) { throw "$Title failed (exit code $LASTEXITCODE)" }
}

function Test-Tool {
    param([string]$Name, [string]$Why)
    if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) { throw "$Name was not found on PATH. $Why" }
}

Push-Location $root
try {
    Test-Tool node 'Node.js 24 or newer is required.'
    Test-Tool npm 'npm is required.'
    $nodeMajor = [int]((node -v) -replace '^v(\d+)\..*$', '$1')
    if ($nodeMajor -lt 24) { throw "Node.js 24 or newer is required (found $(node -v))." }

    $wasLinked = Test-Path $linked

    if (-not $SkipBuild) {
        Test-Tool dotnet 'The .NET SDK is required to build the native bridge.'
        if (-not (Test-Path (Join-Path $root 'node_modules'))) {
            Invoke-Step 'Installing npm dependencies' { npm install --no-fund --no-audit }
        }
        if ($wasLinked -and -not $SkipStreamDeck) {
            # The running plugin keeps bin\bridge\hat-bridge.exe open; stop it before rebuilding.
            Write-Host '==> Stopping the running plugin' -ForegroundColor Cyan
            npx streamdeck stop $uuid | Out-Null
            Start-Sleep -Milliseconds 800
        }
        Invoke-Step 'Building the native bridge' { npm run build -w '@hat/terminal' }
        Invoke-Step 'Building image assets' { npm run build:assets -w '@hat/render' }
        Invoke-Step 'Building the Stream Deck plugin' { npm run build:strict -w '@hat/plugin' }
        Invoke-Step 'Copying the bridge into the Claude Code plugin' { node integrations/claude-code/scripts/copy-bridge.mjs }
    }

    if (-not $SkipStreamDeck) {
        if (-not (Test-Path (Join-Path $env:APPDATA 'Elgato\StreamDeck'))) {
            throw 'The Stream Deck app does not seem to be installed for this user.'
        }
        if (-not $wasLinked) {
            Invoke-Step 'Linking the plugin into Stream Deck' { npx streamdeck link $sdPlugin }
        }
        # Stream Deck accepts the plugin start/restart command only in developer mode
        # ("Feature only enabled in developer mode" in StreamDeck.log otherwise).
        Invoke-Step 'Enabling Stream Deck developer mode (undo: npx streamdeck dev --disable)' { npx streamdeck dev }
        Invoke-Step 'Starting the plugin' { npx streamdeck restart $uuid }
    }

    if (-not $SkipClaude) {
        Test-Tool claude 'Claude Code is required for the hooks.'
        Invoke-Step 'Installing the Claude Code hooks' { npx tsx packages/hub/src/cli.ts integration install --confirm }
        if ($WithStatusLine) {
            Invoke-Step 'Routing the status line through the bridge' { npx tsx packages/hub/src/cli.ts integration statusline-install --confirm }
        }
    }

    Write-Host ''
    Write-Host 'Done.' -ForegroundColor Green
    if (-not $SkipStreamDeck) {
        Write-Host ' - Stream Deck: to add the ready-made layout, double-click'
        Write-Host "   $sdPlugin\profiles\Agent Deck.streamDeckProfile"
        Write-Host '   or drag actions from the "Hyper AI Terminal" category onto your own profile.'
        Write-Host "   Plugin log: $sdPlugin\logs"
        Write-Host ' - Run the Claude sessions you want to control in a terminal that is NOT elevated:'
        Write-Host '   Stream Deck cannot type into or switch tabs of a terminal that runs as Administrator.'
    }
    if (-not $SkipClaude) {
        Write-Host ' - Claude Code: sessions started from now on report live events. Sessions that were already'
        Write-Host '   running show coarse state (busy / waiting / idle) until they are restarted or run /reload-plugins.'
    }
}
finally {
    Pop-Location
}
