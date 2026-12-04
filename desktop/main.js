/**
 * ★★★ Astrolabe 个人版 · 桌面壳（绿色版）
 *
 * ## 为什么是这个架构
 *
 * ```\n * ⛔ 不起 HTTP 服务 —— 用户不会遇到「端口被占」「localhost 被公司策略封」\n * ⛔ 不装任何东西 —— 绿色版，双击 exe 就跑（数据在 exe 同目录）\n * ✅ 前端一行不改 —— 自定义协议 `app://local` 把 /api/* 转给 Python 边车\n * ✅ 后端只保留解析器 —— Django 那套 Web 层不进这个包\n * ```\n *
 * ## 三条关键实现
 *
 * 1. **自定义协议**（`app://local/app/...`）
 *    · 静态文件：映射到 `frontend/dist`
 *    · `/api/*`：转发给 Python 边车（stdio，不走网络）
 *    · 未知路径：回落 index.html（SPA 深链需要）
 *
 * 2. **绿色版**：`userData` 指到 exe 同目录的 `data/`
 *    · 拷走整个文件夹 = 搬家；卸载 = 删文件夹
 *    · ⚠ 必须在 `app.whenReady()` **之前**设置，否则 Electron 已经建好目录了
 *
 * 3. **边车通信**：换行分隔的 JSON（`{"id","method","path","body"}` ↔ `{"id","status","body"}`）
 *    · 不用 HTTP ⇒ 没有端口
 *    · 不用 socket 文件 ⇒ Windows 上不用处理命名管道差异
 */

const { app, BrowserWindow, Menu, protocol, ipcMain, shell, dialog } = require('electron')
const path = require('node:path')
const fs = require('node:fs')
const { spawn } = require('node:child_process')
const { pathToFileURL } = require('node:url')

// ---------------------------------------------------------------- 路径

const IS_PACKAGED = app.isPackaged
const EXE_DIR = path.dirname(app.getPath('exe'))

/** 前端构建产物目录：打包后在 resources/dist，开发时在 ui/dist
 *  ★★★ 2026-11-05：个人版前端已**完全独立**（desktop/ui），
 *      ⛔ 不再回退到 ../frontend（那是网页版，改了会影响这里）⚠ */
const DIST = IS_PACKAGED
  ? path.join(process.resourcesPath, 'dist')
  : path.join(__dirname, 'ui', 'dist')

/** 应用图标：开发时在 packaging/，打包后随 asar 一起（见 build.files）
 *  ⚠ exe 图标由 electron-builder 从 buildResources 取
 *    （Windows 用 icon.ico、Linux 用 icon.png）；这里给 BrowserWindow 统一用 png */
const APP_ICON = path.join(__dirname, 'packaging', 'icon.png')

/** 边车：打包后是 resources/sidecar/astrolabe-sidecar(.exe)，开发时是 python 脚本 */
const SIDECAR_CMD = IS_PACKAGED
  ? path.join(process.resourcesPath, 'sidecar', process.platform === 'win32' ? 'astrolabe-sidecar.exe' : 'astrolabe-sidecar')
  : process.platform === 'win32'
    ? 'python'
    : 'python3'
const SIDECAR_ARGS = IS_PACKAGED
  ? []
  : [path.join(__dirname, 'sidecar', 'core', 'main.py')]

/**
 * ★★ 绿色版的核心一行（`D…`）——
 * 默认 Electron 把 SQLite/缓存写到 `%APPDATA%/astrolabe-desktop`，
 * 那就不是绿色版了。指到 exe 同目录的 data/，拷走即搬家。
 * ⚠ 必须在 whenReady 之前调用。
 */
const DATA_DIR = path.join(EXE_DIR, 'data')
try {
  fs.mkdirSync(DATA_DIR, { recursive: true })
  app.setPath('userData', DATA_DIR)
} catch (e) {
  // ⚠ 目录不可写（比如放在只读盘）⇒ 退回默认位置，⛔ 不要让程序起不来
  console.error('[astrolabe] userData 设置失败，用默认路径：', e.message)
}

// ---------------------------------------------------------------- 边车

const SMOKE = !!process.env.ASTROLABE_SMOKE
const SMOKE_APIS = new Set()

let sidecar = null
let seq = 0
const pending = new Map()

const SIDECAR_LOG = path.join(DATA_DIR, 'sidecar.log')

function startSidecar() {
  sidecar = spawn(SIDECAR_CMD, SIDECAR_ARGS, {
    cwd: EXE_DIR,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ASTROLABE_DATA_DIR: DATA_DIR, PYTHONIOENCODING: 'utf-8' },
  })

  let buf = ''
  sidecar.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8')
    let idx
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      if (!line) continue
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        console.error('[sidecar] 非 JSON 输出：', line.slice(0, 200))
        continue
      }
      const p = pending.get(msg.id)
      if (!p) continue
      // ★★ 流式：同一 id 多条消息，event 字段区分；closed/error 才收尾
      if (msg.event) {
        if (p.onEvent) {
          try {
            p.onEvent(msg)
          } catch {
            /* 前端已断开也不能让主进程崩 */
          }
        }
        if (msg.event === 'closed' || msg.event === 'error') {
          pending.delete(msg.id)
          clearTimeout(p.timer)
          p.resolve(msg)
        }
        continue
      }
      pending.delete(msg.id)
      clearTimeout(p.timer)
      p.resolve(msg)
    }
  })

  // ★★ 边车 stderr 落盘：打包版没有终端，用户看不到日志就无从排查
  sidecar.stderr.on('data', (d) => {
    const text = d.toString()
    console.error('[sidecar]', text.slice(0, 400))
    try {
      fs.appendFileSync(SIDECAR_LOG, `[${new Date().toISOString()}] ${text}`)
    } catch {
      /* 日志写不了不影响主流程 */
    }
  })

  sidecar.on('exit', (code) => {
    // ⚠ 边车挂了 ⇒ 所有挂起的请求都要 reject，否则界面永远转圈
    for (const [, p] of pending) p.reject(new Error(`边车已退出 (code ${code})`))
    pending.clear()
    sidecar = null
  })
}

/** 调一次边车；超时 30s（解析大仓库会慢，但也不能无限等） */
function callSidecar(method, apiPath, body, onEvent) {
  return new Promise((resolve, reject) => {
    if (!sidecar) {
      reject(new Error('边车未启动'))
      return
    }
    const id = ++seq
    const entry = { resolve, reject, onEvent }
    pending.set(id, entry)
    sidecar.stdin.write(JSON.stringify({ id, method, path: apiPath, body }) + '\n')
    // ★ 流式（AI 生成）可能要几十秒，给更长的兜底；生成过程有消息就不断续期
    const ms = onEvent ? 90000 : 30000
    entry.timer = setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id)
        reject(new Error(onEvent ? '边车流式超时' : '边车超时'))
      }
    }, ms)
  })
}

// ---------------------------------------------------------------- 协议

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'app',
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
  },
])

const MIME = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.woff2': 'font/woff2', '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
}

function serveFile(file) {
  const ext = path.extname(file).toLowerCase()
  return new Response(fs.readFileSync(file), {
    headers: { 'content-type': MIME[ext] || 'application/octet-stream' },
  })
}

function registerProtocol() {
  protocol.handle('app', async (request) => {
    const url = new URL(request.url)
    // ⚠★ 必须带上 query（`?limit=&offset=` 这些参数全在 search 里）——
    //   只传 pathname 的话，边车收到的是"没有参数的路径"，分页/筛选全部失效
    const p = decodeURIComponent(url.pathname || '/') + (url.search || '')

    // ★ /api/* ⇒ 交给边车（⛔ 不走网络，没有端口）
    if (p.startsWith('/api/')) {
      if (SMOKE) SMOKE_APIS.add(`${request.method} ${p}`)
      let body = null
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        try {
          body = JSON.parse(await request.text())
        } catch {
          body = null
        }
      }
      // ★★ 流式端点：逐块转发（NDJSON），前端 getReader() 读
      // ★★★ 流式端点必须**逐个列全**：这里只认 /api/ai/stream 时，
      //   /ai/draft/ 与 /ai/ask/ 会走下面的「一次性响应」分支 ——
      //   边车回的多条 delta 全部被丢弃，只有 closed 被当成一整块 JSON 返回，
      //   前端读到的是一条空流 ⇒ 表现成「问了但没有任何回答、也没有报错」。
      if (
        p.startsWith('/api/ai/stream') ||
        /\/ai\/(ask|draft|questions)\/$/.test(p)  // ★ questions 也走 SSE
        ) {
          console.error('[stream] 走流式：', p)
        const enc = new TextEncoder()
        const stream = new ReadableStream({
          start(controller) {
            const push = (obj) => {
              // ★★ 每个流事件落盘：分清「后端没发」还是「前端没收到」
              try {
                fs.appendFileSync(
                  SIDECAR_LOG,
                  `[${new Date().toISOString()}] [forward] ${JSON.stringify(obj).slice(0, 500)}\n`,
                )
              } catch { /* ignore */ }
              try {
                controller.enqueue(enc.encode(JSON.stringify(obj) + '\n'))
              } catch {
                /* 已关闭 */
              }
            }
            callSidecar(request.method, p, body, (evt) => push(evt))
              .catch((e) => {
                push({ event: 'error', message: String((e && e.message) || e) })
                push({ event: 'closed' })
              })
              .finally(() => {
                try {
                  controller.close()
                } catch {
                  /* 已关闭 */
                }
              })
          },
        })
        return new Response(stream, {
          headers: {
            'content-type': 'application/x-ndjson; charset=utf-8',
            'cache-control': 'no-cache',
          },
        })
      }

      try {
        const r = await callSidecar(request.method, p, body)
        return new Response(JSON.stringify(r.body ?? {}), {
          status: r.status || 200,
          headers: { 'content-type': 'application/json; charset=utf-8' },
        })
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: String(e.message || e) }), {
          status: 500,
          headers: { 'content-type': 'application/json; charset=utf-8' },
        })
      }
    }

    // ★ 静态文件：/app/xxx → dist/xxx
    const rel = p.replace(/^\/app/, '')
    let file = path.join(DIST, rel)
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      // ⚠ SPA 深链（如 /app/p/xxx/notes/y）⇒ 回落 index.html，否则刷新 404
      file = path.join(DIST, 'index.html')
    }
    if (!fs.existsSync(file)) {
      return new Response('前端未构建：请先在 frontend 目录执行 npm run build', {
        status: 503,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      })
    }
    return serveFile(file)
  })
}

// ---------------------------------------------------------------- 窗口

function createWindow() {
  const win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 900,
    minHeight: 600,
    icon: APP_ICON,
    backgroundColor: '#ffffff', // ★ 个人版全白（见 POSITIONING / 主题 plain）
    // ★★ 自绘标题栏（Obsidian 口径）：原生标题栏与顶栏合并成一行，
    //    窗口按钮由前端画 —— ⛔ 不再有第二行、也不再显示构建时间戳
    frame: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // ⚠ 沙箱在部分 Linux 环境要关，Windows 上保持默认
      sandbox: false,
    },
  })

  // ★ 外部链接用系统浏览器打开，⛔ 不在应用内导航走
    // ★★★ 右键菜单（2026-11-17）
    //   所有者：「你这右键点击无法复制呀」
    //   Electron 默认**不提供**右键菜单 —— 选中文字后右键什么都不会发生。
    //   ⚠ 用中文 label + click（role 会显示英文 Copy/Paste）；
    //     只在「有选中 / 可编辑」时才出对应项，空白处右键不弹空菜单。
    win.webContents.on('context-menu', (_e, params) => {
      const items = []
      const hasSel = Boolean(params.selectionText && params.selectionText.trim())
      if (hasSel) {
        items.push({ label: '复制', click: () => win.webContents.copy() })
      }
      if (params.isEditable) {
        if (hasSel) items.push({ label: '剪切', click: () => win.webContents.cut() })
        items.push({ label: '粘贴', click: () => win.webContents.paste() })
      }
      if (hasSel || params.isEditable) {
        items.push({ type: 'separator' })
        items.push({ label: '全选', click: () => win.webContents.selectAll() })
      }
      if (!items.length) return
      Menu.buildFromTemplate(items).popup({ window: win })
    })

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })

  /**
   * ★★★ 白屏诊断：把渲染进程的加载失败/崩溃/console 错误写进 exe 旁的 ui.log
   *   · frame:false ⇒ 前端挂载失败时整窗全白，界面上看不到任何线索
   *   · 只追加、失败静默，不参与业务
   */
  const UI_LOG = path.join(EXE_DIR, 'ui.log')
  const logUi = (msg) => {
    try {
      fs.appendFileSync(UI_LOG, `${new Date().toISOString()} ${msg}\n`)
    } catch {
      /* 目录只读就算了 */
    }
  }
  logUi(`--- start | dist=${DIST} | index.html=${fs.existsSync(path.join(DIST, 'index.html'))}`)
  win.webContents.on('did-fail-load', (_e, code, desc, url) => {
    logUi(`did-fail-load code=${code} desc=${desc} url=${url}`)
  })
  win.webContents.on('render-process-gone', (_e, details) => {
    logUi(`render-process-gone ${JSON.stringify(details)}`)
  })
  win.webContents.on('preload-error', (_e, preloadPath, err) => {
    logUi(`preload-error ${preloadPath} ${err && err.message}`)
  })
  win.webContents.on('console-message', (...args) => {
    const a = args[0]
    if (a && typeof a === 'object' && 'message' in a) {
      logUi(`console[${a.level}] ${a.message} (${a.sourceId}:${a.lineNumber})`)
    } else {
      logUi(`console[${args[1]}] ${args[2]} (${args[4]}:${args[3]})`)
    }
  })

  win.loadURL('app://local/app/')

  // ★ 最大化状态回传：自绘的 □ 按钮要在最大化后变成「还原」图标
  const notifyMaximized = () => {
    if (!win.isDestroyed()) win.webContents.send('win:maximized', win.isMaximized())
  }
  win.on('maximize', notifyMaximized)
  win.on('unmaximize', notifyMaximized)
  win.webContents.once('did-finish-load', notifyMaximized)

  /**
   * ★ 自检模式（`ASTROLABE_SMOKE=1`）——
   *   在无头环境里验证三件事：页面加载、协议映射、边车通道。
   *   ⚠ 只读验证，不改任何数据；打包流水线以后也能直接用它当冒烟。
   */
  if (process.env.ASTROLABE_SMOKE) {
    win.webContents.once('did-finish-load', async () => {
      const probe = `(async () => {
        const r = await fetch('/api/ping')
        const j = await r.json()
        let scan = null
        try {
          const sr = await fetch('/api/fs/scan', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ path: ${JSON.stringify(process.env.ASTROLABE_SMOKE_SCAN || '')} }),
          })
          scan = (await sr.json()).data?.files ?? null
        } catch (e) { scan = 'ERR' }
        const t = document.title
        const root = !!document.querySelector('#root')?.children.length
        return { title: t, apiOk: j.ok === true, pong: j.data?.pong, rootRendered: root,
                 desktopFlag: !!window.astrolabe?.isDesktop,
                 text: (document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 80),
                 hasTopNav: !!document.querySelector('.topnav'),
                 hasSky: !!document.querySelector('canvas, .skyfx'), scanFiles: scan }
      })()`
      try {
        const out = await win.webContents.executeJavaScript(probe)
        console.log('SMOKE ' + JSON.stringify(out))
      } catch (e) {
        console.log('SMOKE ' + JSON.stringify({ error: String(e.message || e) }))
      }
      /**
       * ★ 自检动作脚本（`ASTROLABE_SMOKE_JS=<文件>`）——
       *   用来驱动真实交互（打字 / 点保存），跑完把结果打回主进程。
       *   ⚠ 仅自检用，普通启动不读这个变量。
       */
      if (process.env.ASTROLABE_SMOKE_JS) {
        const deep = process.env.ASTROLABE_SMOKE_PATH
        if (deep) {
          await win.loadURL('app://local/app' + deep)
          await new Promise((r) => setTimeout(r, 2200))
        }
        try {
          const src = fs.readFileSync(process.env.ASTROLABE_SMOKE_JS, 'utf8')
          const out = await win.webContents.executeJavaScript(src)
          console.log('SMOKE_ACTION ' + JSON.stringify(out))
        } catch (e) {
          console.log('SMOKE_ACTION ' + JSON.stringify({ error: String(e.message || e) }))
        }
      }

      const deepPath = process.env.ASTROLABE_SMOKE_JS ? null : process.env.ASTROLABE_SMOKE_PATH
      if (deepPath) {
        await win.loadURL('app://local/app' + deepPath)
        await new Promise((r) => setTimeout(r, 2500))
        try {
          const info = await win.webContents.executeJavaScript(
            `({ url: location.pathname + location.search,
                text: (document.body.innerText||'').replace(/\\s+/g,' ').slice(0,160) })`,
          )
          console.log('SMOKE_PAGE ' + JSON.stringify(info))
        } catch (e) {
          console.log('SMOKE_PAGE ' + JSON.stringify({ error: String(e.message || e) }))
        }
      }
      setTimeout(async () => {
        try {
          const img = await win.webContents.capturePage()
          fs.writeFileSync('/tmp/astrolabe-shell.png', img.toPNG())
        } catch (e) {
          console.log('SMOKE 截图失败 ' + String(e.message || e))
        }
        console.log('SMOKE_APIS ' + JSON.stringify([...SMOKE_APIS].sort()))
        app.quit()
      }, 1200)
    })
  }
  return win
}

// ---------------------------------------------------------------- IPC（只读事实）

ipcMain.handle('app:info', () => ({
  version: app.getVersion(),
  dataDir: DATA_DIR,
  distDir: DIST,
  packaged: IS_PACKAGED,
  // ★ 许可证声明：打包后在 resources/ 下，开发时在仓库根
  notices: IS_PACKAGED
    ? path.join(process.resourcesPath, 'THIRD-PARTY-NOTICES.txt')
    : path.join(__dirname, '..', 'THIRD-PARTY-NOTICES.txt'),
}))

ipcMain.handle('app:pick-dir', async () => {
  // ★ 自检用：`ASTROLABE_SMOKE_PICK` 指定目录就跳过原生对话框
  //   （无头环境点不了系统对话框；⚠ 普通启动不设这个变量）
  if (process.env.ASTROLABE_SMOKE_PICK) return process.env.ASTROLABE_SMOKE_PICK
  // ★ 原生目录对话框 —— 浏览器做不到这件事（安全限制），这也是要壳的原因之一
  const r = await dialog.showOpenDialog({
    title: '选择要读的代码目录',
    properties: ['openDirectory'],
  })
  return r.canceled ? null : r.filePaths[0] || null
})

ipcMain.handle('app:open-path', async (_e, target) => {
  // ★ 打开任意目录/文件（设置页里「打开笔记目录」「看第三方声明」用）
  if (!target || typeof target !== 'string') return false
  await shell.openPath(target)
  return true
})

ipcMain.handle('app:open-data-dir', async () => {
  await shell.openPath(DATA_DIR)
  return true
})

// ---------------------------------------------------------------- 自绘标题栏的窗口控制
//  ⚠ frame:false 后原生 — □ × 没了，全部由前端按钮经这里转发。
//    用 e.sender 定位窗口，不依赖模块级 win 变量（多窗口也安全）。

ipcMain.handle('win:minimize', (e) => {
  BrowserWindow.fromWebContents(e.sender)?.minimize()
  return true
})

ipcMain.handle('win:toggle-maximize', (e) => {
  const w = BrowserWindow.fromWebContents(e.sender)
  if (!w) return false
  if (w.isMaximized()) w.unmaximize()
  else w.maximize()
  return w.isMaximized()
})

ipcMain.handle('win:close', (e) => {
  BrowserWindow.fromWebContents(e.sender)?.close()
  return true
})

ipcMain.handle('win:is-maximized', (e) => {
  return !!BrowserWindow.fromWebContents(e.sender)?.isMaximized()
})

app.whenReady().then(() => {
  startSidecar()
  registerProtocol()
  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', () => {
  if (sidecar) {
    try {
      sidecar.kill()
    } catch {
      /* ignore */
    }
  }
})
