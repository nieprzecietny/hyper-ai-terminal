<#
.SYNOPSIS
    Removes Hyper AI Terminal from the Stream Deck app and from Claude Code.

.DESCRIPTION
    - Removes the Claude Code hooks (the plugin folder under ~/.claude/skills) and, if it was
      installed, restores the original status line command.
    - Stops the Stream Deck plugin and removes its link from the Stream Deck app.

    The repository itself is left alone. Profiles that Stream Deck installed ("Agent Deck",
    "Agent Focus") stay in the app; delete them in Stream Deck preferences if you want.
#>
[CmdletBinding()]
param(
    [switch]$SkipStreamDeck,
    [switch]$SkipClaude
)

$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
$uuid = 'pl.nieprzecietny.hyper-ai-terminal'
$linked = Join-Path $env:APPDATA "Elgato\StreamDeck\Plugins\$uuid.sdPlugin"

Push-Location $root
try {
    if (-not $SkipClaude) {
        Write-Host '==> Removing the status line wrapper (if installed)' -ForegroundColor Cyan
        npx tsx packages/hub/src/cli.ts integration statusline-uninstall --confirm
        Write-Host '==> Removing the Claude Code hooks' -ForegroundColor Cyan
        npx tsx packages/hub/src/cli.ts integration uninstall --confirm
    }

    if (-not $SkipStreamDeck) {
        if (Test-Path $linked) {
            Write-Host '==> Stopping and unlinking the Stream Deck plugin' -ForegroundColor Cyan
            npx streamdeck stop $uuid
            Start-Sleep -Milliseconds 800
            npx streamdeck unlink $uuid
        }
        else {
            Write-Host 'The plugin is not linked into Stream Deck.'
        }
    }

    Write-Host 'Done.' -ForegroundColor Green
}
finally {
    Pop-Location
}
