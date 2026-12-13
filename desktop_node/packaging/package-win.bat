@echo off
setlocal
cd /d "%~dp0.."

REM ============================================================
REM  Astrolabe (desktop_node) - Windows portable build
REM  Usage: double-click this file, or run it from desktop_node\
REM  Output: dist_electron\win-unpacked\Astrolabe.exe
REM  Requires: Node.js 20+ 64-bit (20/22 LTS recommended)
REM  No Python, no PyInstaller, no Visual Studio needed when prebuilds download.
REM  After build the exe is launched once for a smoke test.
REM  Retry after a failed install:  packaging\package-win.bat --clean
REM ============================================================

REM ---- clean a half-built tree from a previous failed run
if /i "%~1"=="--clean" (
  if exist "node_modules" (
    echo   .. removing node_modules ^(--clean^)
    rmdir /s /q "node_modules"
  )
)

REM ---- China mirrors (comment out if you have a private registry)
set ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
set npm_config_registry=https://registry.npmmirror.com

echo.
echo ============================================================
echo  Astrolabe - build ^(Node edition, portable^)
echo ============================================================
echo   workdir: %CD%
echo.

echo [1/6] Checking Node.js ...
where node >nul 2>&1
if errorlevel 1 goto :no_node
node -v

echo.
echo [2/6] Installing dependencies with Electron-ABI prebuilds ...
REM Node 24 has NO better-sqlite3 prebuild for the Node ABI, so its install
REM script falls back to node-gyp and fails without Visual Studio.
REM Force prebuild-install to fetch the Electron 31 binary (= ABI 125):
REM better-sqlite3 v11 ships electron-v125-win32-x64.tar.gz.
REM Keep npm_config_target in sync with devDependencies.electron.
set npm_config_runtime=electron
set npm_config_target=31.7.7
set npm_config_arch=x64
call npm install --no-audit --no-fund --foreground-scripts
if errorlevel 1 goto :fail

REM npm 11+ allowScripts gate may skip postinstall scripts
if not exist "node_modules\electron\dist\electron.exe" (
  echo   .. electron binary missing, running its install script
  node node_modules\electron\install.js
  if errorlevel 1 goto :no_electron
)
if not exist "node_modules\esbuild\esbuild.exe" (
  if exist "node_modules\esbuild\install.js" node node_modules\esbuild\install.js
)
echo   OK  node_modules

echo.
echo [3/6] Building frontend (vite) ...
call npm run build
if errorlevel 1 (
  echo   .. retry after allowing esbuild scripts
  call npm install-scripts approve esbuild >nul 2>&1
  call npm rebuild esbuild
  call npm run build
)
if errorlevel 1 goto :no_dist
if not exist "ui\dist\index.html" goto :no_dist
echo   OK  ui\dist

echo.
echo [4/6] Verifying runtime files (no native rebuild needed) ...
REM better-sqlite3: Electron-ABI prebuild downloaded in step [2/6].
REM Parser is pure WASM now - no .node, no ABI, no node-gyp.
REM npmRebuild=false keeps @electron/rebuild out of the build.
if not exist "node_modules\better-sqlite3\build\Release\better_sqlite3.node" goto :no_native
if not exist "node_modules\web-tree-sitter\web-tree-sitter.wasm" goto :no_native
if not exist "node_modules\@vscode\tree-sitter-wasm\wasm\tree-sitter-python.wasm" goto :no_native
echo   OK  better-sqlite3 ^(Electron ABI^) + WASM parser

echo.
echo [5/6] Packaging (electron-builder --win dir) ...
call npx electron-builder --win dir
if errorlevel 1 goto :fail
if not exist "dist_electron\win-unpacked\Astrolabe.exe" goto :no_exe
echo   OK  dist_electron\win-unpacked

echo.
echo [6/6] Launching Astrolabe.exe for a smoke test ...
start "" "dist_electron\win-unpacked\Astrolabe.exe"

echo.
echo ============================================================
echo  DONE
echo ============================================================
echo   output: %CD%\dist_electron\win-unpacked\
echo.
echo   self-check:
echo     1. a white window with project cards appears
echo     2. import a source directory, click "parse" in the node panel
echo     3. write a note, add board cards, open the graph page
echo     4. a data\ folder appears next to Astrolabe.exe
echo.
echo   ship: rename win-unpacked to Astrolabe, compress with 7-Zip
echo.
exit /b 0

:no_node
echo   [X] node not found - install Node.js 20+ from https://nodejs.org
goto :fail

:no_electron
echo   [X] electron binary download failed - check network or ELECTRON_MIRROR
goto :fail

:no_dist
echo   [X] frontend build failed or ui\dist\index.html missing
goto :fail

:no_native
echo   [X] native prebuild missing.
echo       a) rerun with --clean after checking github.com is reachable
echo          (better-sqlite3 prebuild comes from GitHub releases)
echo       b) do NOT run electron-builder install-app-deps here - it
echo          invokes node-gyp, which requires Visual Studio
goto :fail

:no_exe
echo   [X] Astrolabe.exe not produced under dist_electron\win-unpacked
goto :fail

:fail
echo.
echo ============================================================
echo  BUILD FAILED - read the last lines above
echo ============================================================
echo   common causes:
echo     - npm install interrupted   -^> delete node_modules and retry
echo     - electron download timeout -^> check npmmirror.com access
echo     - native prebuild missing   -^> rerun with --clean, check github.com
echo     - frontend white screen     -^> rerun step [3/6]
echo.
exit /b 1
