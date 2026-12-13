@echo off
setlocal
cd /d "%~dp0.."

REM ============================================================
REM  Astrolabe personal edition - Windows portable build
REM  Usage: run from desktop\  (or double-click this file)
REM  Output: desktop\dist_electron\win-unpacked\
REM  Report: desktop\packaging\packaged-libs-report.txt
REM  Requires: Node.js 20+ , Python 3.12 64-bit (Add to PATH)
REM  Docs: desktop\BUILD.md
REM ============================================================

REM ---- China mirrors (comment out if you have a private registry)
set ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
set npm_config_registry=https://registry.npmmirror.com
set PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple

set REPORT=packaging\packaged-libs-report.txt
set PYILOG=packaging\pyinstaller-build.log

> "%REPORT%" (
  echo Astrolabe Windows build - packaged dependency report
  echo Generated: %DATE% %TIME%
  echo Workdir: %CD%
  echo.
  echo This report records declared dependencies and, where possible,
  echo the actual files/modules found in the final PyInstaller / Electron output.
)

echo.
echo ============================================================
echo  Astrolabe - build (portable)
echo ============================================================
echo   workdir: %CD%
echo   report:  %CD%\%REPORT%
echo.

echo [0/6] Checking toolchain...
where node >nul 2>&1
if errorlevel 1 goto :no_node
where python >nul 2>&1
if errorlevel 1 goto :no_python

>> "%REPORT%" echo.
>> "%REPORT%" echo ===== Toolchain =====
node -v >> "%REPORT%" 2>&1
python --version >> "%REPORT%" 2>&1
where python >> "%REPORT%" 2>&1
where node >> "%REPORT%" 2>&1
node -v
python --version

REM ---- 目录结构自检：个人版 sidecar 自带 codeparser/graph
REM      ⛔ 不再依赖仓库根 ../app/codeparser；web 后端与本打包脚本无关。
if not exist "sidecar\codeparser\scanner.py" (
  echo   [X] missing sidecar\codeparser\scanner.py
  goto :no_app
)
if not exist "sidecar\codeparser\registry.py" (
  echo   [X] missing sidecar\codeparser\registry.py
  goto :no_app
)
if not exist "sidecar\graph\identity.py" (
  echo   [X] missing sidecar\graph\identity.py
  goto :no_app
)
if not exist "sidecar\graph\kinds.py" (
  echo   [X] missing sidecar\graph\kinds.py
  goto :no_app
)
if not exist "ui\package.json" (
  echo   [X] missing ui\package.json - extract the full source archive again
  goto :no_graphdeps
)
findstr /C:"d3-force" "ui\package.json" >nul 2>&1
if errorlevel 1 (
  echo   [X] ui\package.json has no d3-force - wrong version of the source?
  goto :no_graphdeps
)
echo   OK  sidecar codeparser/graph + ui graph deps

echo.
echo [1/6] Installing UI deps (first run 2-3 min)...
pushd ui
call npm install --no-audit --no-fund --foreground-scripts
if errorlevel 1 goto :fail
popd

>> "%REPORT%" echo.
>> "%REPORT%" echo ===== UI npm runtime dependency tree (npm ls --omit=dev --all) =====
pushd ui
call npm ls --omit=dev --all >> "%REPORT%" 2>&1
popd

echo.
echo [2/6] Building UI (personal edition)...
pushd ui
call npm run build
if errorlevel 1 (
  echo   .. build failed, trying esbuild recovery (npm 11 allowScripts gate)
  call npm install-scripts approve esbuild >nul 2>&1
  call npm rebuild esbuild
  call npm run build
)
if errorlevel 1 (
  echo   .. still failing, clean reinstall of ui deps (node_modules will be removed)
  if exist "node_modules" rmdir /s /q "node_modules"
  call npm ci --no-audit --no-fund --foreground-scripts
  call npm run build
)
popd
if not exist "ui\dist\index.html" goto :no_dist
echo   OK  ui\dist

>> "%REPORT%" echo.
>> "%REPORT%" echo ===== UI dist files (sorted by size) =====
powershell -NoProfile -Command "Get-ChildItem -Path 'ui\dist' -Recurse -File | Sort-Object Length -Descending | Select-Object @{Name='Bytes';Expression={$_.Length}},FullName | Format-Table -AutoSize" >> "%REPORT%" 2>&1
if errorlevel 1 dir /s /b "ui\dist" >> "%REPORT%" 2>&1

echo.
echo [3/6] Installing desktop deps (electron ~110MB on first run)...
call npm install --no-audit --no-fund
if errorlevel 1 goto :fail
if not exist "node_modules\electron-builder" goto :no_eb
echo   OK  node_modules

>> "%REPORT%" echo.
>> "%REPORT%" echo ===== Desktop npm dependency tree (build shell; Electron runtime is not listed here) =====
call npm ls --all >> "%REPORT%" 2>&1

REM ---- npm 11+ blocks install scripts until approved (allowScripts).
REM      electron's postinstall downloads the binary; if blocked,
REM      node_modules\electron exists but dist\electron.exe does not.
REM      Run it explicitly so `npm start` works too.
if not exist "node_modules\electron\dist\electron.exe" (
  echo   .. electron binary missing, running its install script
  node node_modules\electron\install.js
  if errorlevel 1 goto :no_electron
)
echo   OK  electron binary

echo.
echo [4/6] Preparing isolated build venv (keeps Anaconda packages out)...
REM ★ PyInstaller 会在「当前解释器」的环境里分析依赖：直接拿 Anaconda 全局
REM   环境打包，pkg_resources 的 entry_points 会把 Jupyter / Sphinx / PyQt5
REM   (含 QtWebEngine) / MKL / scipy 全拉进来，产物能到 500MB+。
REM   用一个只装 requirements.txt 的干净 venv，体积能回到正常。
if not exist ".venv-build\Scripts\python.exe" (
  python -m venv .venv-build
  if errorlevel 1 goto :no_venv
)
call .venv-build\Scripts\python.exe -m pip install --upgrade pip --quiet
call .venv-build\Scripts\python.exe -m pip install -r packaging\requirements.txt
if errorlevel 1 goto :fail

>> "%REPORT%" echo.
>> "%REPORT%" echo ===== Python packages installed in isolated build venv (pip freeze) =====
call .venv-build\Scripts\python.exe -m pip freeze >> "%REPORT%" 2>&1

>> "%REPORT%" echo.
>> "%REPORT%" echo ===== sidecar.spec (hiddenimports / excludes / data collection) =====
type packaging\sidecar.spec >> "%REPORT%" 2>&1

echo.
echo [5/6] Packaging Python sidecar...
call .venv-build\Scripts\python.exe -m PyInstaller --clean --noconfirm --log-level DEBUG --distpath packaging\out --workpath packaging\work packaging\sidecar.spec > "%PYILOG%" 2>&1
if errorlevel 1 (
  echo   [X] PyInstaller failed; last log lines:
  if exist "%PYILOG%" powershell -NoProfile -Command "Get-Content '%PYILOG%' -Tail 40"
  goto :fail
)
if not exist "packaging\out\astrolabe-sidecar.exe" goto :no_sidecar
for %%f in (packaging\out\astrolabe-sidecar.exe) do echo   OK  %%~ff  %%~zf bytes

>> "%REPORT%" echo.
>> "%REPORT%" echo ===== PyInstaller DEBUG build log =====
type "%PYILOG%" >> "%REPORT%" 2>&1

>> "%REPORT%" echo.
>> "%REPORT%" echo ===== PyInstaller archive audit (actual CArchive / PYZ contents) =====
if exist "packaging\inspect_pyinstaller_archive.py" (
  call .venv-build\Scripts\python.exe packaging\inspect_pyinstaller_archive.py packaging\out\astrolabe-sidecar.exe >> "%REPORT%" 2>&1
) else (
  echo   [warn] packaging\inspect_pyinstaller_archive.py missing >> "%REPORT%" 2>&1
)

echo.
echo [6/6] Packaging desktop shell...
call npx electron-builder --win dir
if errorlevel 1 goto :fail

if exist "dist_electron\win-unpacked\resources\app.asar" (
  >> "%REPORT%" echo.
  >> "%REPORT%" echo ===== Electron app.asar entries =====
  call npx --no-install asar list "dist_electron\win-unpacked\resources\app.asar" >> "%REPORT%" 2>&1
  if errorlevel 1 echo   [warn] asar CLI unavailable; app.asar not listed >> "%REPORT%" 2>&1
)

if exist "dist_electron\win-unpacked\resources" (
  >> "%REPORT%" echo.
  >> "%REPORT%" echo ===== Final resources tree =====
  powershell -NoProfile -Command "Get-ChildItem -Path 'dist_electron\win-unpacked\resources' -Recurse -File | Sort-Object Length -Descending | Select-Object @{Name='Bytes';Expression={$_.Length}},FullName | Format-Table -AutoSize" >> "%REPORT%" 2>&1
  if errorlevel 1 dir /s /b "dist_electron\win-unpacked\resources" >> "%REPORT%" 2>&1
)

echo.
echo ============================================================
echo  DONE
echo ============================================================
echo   output: %CD%\dist_electron\win-unpacked\
echo   report: %CD%\%REPORT%
echo.
echo   self-check:
echo     1. open dist_electron\win-unpacked, run Astrolabe.exe
echo     2. a white window shows 'choose a source directory'
echo     3. a data\ folder appears next to the exe
echo.
echo   ship:
echo     rename win-unpacked to Astrolabe, compress with 7-Zip (.7z)
echo     tell friends: 'More info - Run anyway' if SmartScreen warns
echo.
exit /b 0

:no_node
echo   [X] node not found - install Node.js 20+ from https://nodejs.org
goto :fail

:no_python
echo   [X] python not found - install Python 3.12 64-bit and tick 'Add to PATH'
goto :fail

:no_venv
echo   [X] python -m venv failed - the interpreter has no venv module.
echo       Reinstall Python 3.12 64-bit (it ships venv), or delete
echo       .venv-build and rerun.
goto :fail

:no_dist
echo   [X] UI build missing: ui\dist\index.html
goto :fail

:no_eb
echo   [X] electron-builder not installed in desktop\node_modules
goto :fail

:no_electron
echo   [X] electron binary download failed - check network or ELECTRON_MIRROR
goto :fail

:no_sidecar
echo   [X] sidecar exe not produced: packaging\out\astrolabe-sidecar.exe
goto :fail

:no_app
echo   [X] sidecar\codeparser or sidecar\graph not found
echo       PyInstaller builds from desktop\sidecar only.
echo       Fix: restore desktop\sidecar\codeparser and desktop\sidecar\graph.
goto :fail

:no_graphdeps
echo   [X] ui\package.json missing or has no d3-force
echo       This copy of desktop\ui is not the D3 graph version.
goto :fail

:fail
echo.
echo ============================================================
echo  BUILD FAILED - read the last lines above
echo ============================================================
echo   report: %CD%\%REPORT%
echo   common causes:
echo     - tree-sitter packages missing  -^> rerun step [4/6]
echo     - npm install interrupted       -^> delete node_modules and retry
echo     - electron download timeout     -^> check access to npmmirror.com
echo.
exit /b 1
