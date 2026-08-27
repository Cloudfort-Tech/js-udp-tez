# Tez SDK - npm Publish Script
# Usage: .\publish-npm.ps1 [-Version <version>] [-Tag <tag>] [-DryRun]

param(
    [Parameter(Mandatory=$false)]
    [string]$Version,
    
    [Parameter(Mandatory=$false)]
    [ValidateSet("latest", "beta", "alpha", "next", "dev")]
    [string]$Tag = "latest",
    
    [Parameter(Mandatory=$false)]
    [switch]$DryRun,
    
    [Parameter(Mandatory=$false)]
    [switch]$SkipTests,
    
    [Parameter(Mandatory=$false)]
    [switch]$SkipBuild
)

$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $ScriptDir

# Colors for output
function Write-Info { param($Message) Write-Host "ℹ $Message" -ForegroundColor Cyan }
function Write-Success { param($Message) Write-Host "✓ $Message" -ForegroundColor Green }
function Write-Error { param($Message) Write-Host "✗ $Message" -ForegroundColor Red }
function Write-Warning { param($Message) Write-Host "⚠ $Message" -ForegroundColor Yellow }

# Check prerequisites
function Test-Prerequisites {
    Write-Info "Checking prerequisites..."
    
    # Check Node.js
    try {
        $nodeVersion = node --version
        Write-Success "Node.js $nodeVersion"
    } catch {
        Write-Error "Node.js not found! Please install Node.js 18.17+"
        exit 1
    }
    
    # Check npm
    try {
        $npmVersion = npm --version
        Write-Success "npm $npmVersion"
    } catch {
        Write-Error "npm not found!"
        exit 1
    }
    
    # Check if logged in to npm
    $npmUser = npm whoami 2>&1
    if ($LASTEXITCODE -ne 0) {
        Write-Error "Not logged in to npm! Run: npm login"
        exit 1
    }
    Write-Success "Logged in as: $npmUser"
    
    # Check if dist folder exists (if not skipping build)
    if (-not $SkipBuild) {
        if (-not (Test-Path "dist")) {
            Write-Warning "dist folder not found, will build"
        }
    }
}

# Update version in package.json
function Update-Version {
    param([string]$NewVersion)
    
    if ([string]::IsNullOrEmpty($NewVersion)) {
        return
    }
    
    Write-Info "Updating version to $NewVersion..."
    
    $packageJson = Get-Content "package.json" | ConvertFrom-Json
    $packageJson.version = $NewVersion
    $packageJson | ConvertTo-Json -Depth 100 | Set-Content "package.json"
    
    Write-Success "Version updated to $NewVersion"
}

# Build the project
function Build-Project {
    if ($SkipBuild) {
        Write-Warning "Skipping build"
        return
    }
    
    Write-Info "Building project..."
    npm run build
    
    if ($LASTEXITCODE -ne 0) {
        Write-Error "Build failed!"
        exit 1
    }
    
    Write-Success "Build completed"
}

# Run tests
function Test-Project {
    if ($SkipTests) {
        Write-Warning "Skipping tests"
        return
    }
    
    Write-Info "Running tests..."
    npm test
    
    if ($LASTEXITCODE -ne 0) {
        Write-Error "Tests failed!"
        exit 1
    }
    
    Write-Success "All tests passed"
}

# Publish to npm
function Publish-ToNpm {
    Write-Info "Publishing to npm..."
    
    $packageJson = Get-Content "package.json" | ConvertFrom-Json
    $packageName = $packageJson.name
    $packageVersion = $packageJson.version
    
    Write-Info "Package: $packageName@$packageVersion"
    Write-Info "Tag: $Tag"
    
    if ($DryRun) {
        Write-Warning "DRY RUN - No actual publish will occur"
        npm publish --tag $Tag --access public --dry-run
    } else {
        npm publish --tag $Tag --access public
        
        if ($LASTEXITCODE -ne 0) {
            Write-Error "Publish failed!"
            exit 1
        }
        
        Write-Success "Published $packageName@$packageVersion with tag '$Tag'"
    }
}

# Create git tag
function New-GitTag {
    if ($DryRun) {
        return
    }
    
    $packageJson = Get-Content "package.json" | ConvertFrom-Json
    $tagName = "v$($packageJson.version)"
    
    Write-Info "Creating git tag: $tagName"
    
    try {
        git tag -a $tagName -m "Release $tagName"
        git push origin $tagName
        Write-Success "Git tag created and pushed: $tagName"
    } catch {
        Write-Warning "Failed to create git tag (not a git repo or no remote?)"
    }
}

# Main execution
Write-Host ""
Write-Host "═══════════════════════════════════════════════════════" -ForegroundColor Magenta
Write-Host "  Tez SDK - npm Publish Script" -ForegroundColor Magenta
Write-Host "═══════════════════════════════════════════════════════" -ForegroundColor Magenta
Write-Host ""

try {
    Test-Prerequisites
    
    # Update version if specified
    if (-not [string]::IsNullOrEmpty($Version)) {
        Update-Version -NewVersion $Version
    }
    
    # Build
    Build-Project
    
    # Test
    Test-Project
    
    # Publish
    Publish-ToNpm
    
    # Git tag
    if (-not $DryRun) {
        New-GitTag
    }
    
    Write-Host ""
    Write-Host "═══════════════════════════════════════════════════════" -ForegroundColor Green
    Write-Host "  ✓ Publish completed successfully!" -ForegroundColor Green
    Write-Host "═══════════════════════════════════════════════════════" -ForegroundColor Green
    Write-Host ""
    
    if ($DryRun) {
        Write-Warning "This was a dry run. Remove -DryRun to actually publish."
    }
    
} catch {
    Write-Host ""
    Write-Error "Publish failed: $_"
    exit 1
}
