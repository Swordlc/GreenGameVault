/**
 * @module PotPlayerPlaylist
 * @description 把一批视频文件**写成一个 PotPlayer 能认的 `.dpl` 播放列表文件**。
 *
 * 2026-12-12 起口径收敛：**只生成播放列表文件，不启动/接管 PotPlayer**。
 * 之前那条「写完顺手交给 PotPlayer（`/add /current` 追加）」的链路已按主人要求删除。
 *
 * ---------------------------------------------------------------------------
 * `.dpl` 格式（2026-10-10 从本机 PotPlayer 26.08.19.0 的 `Playlist\*.dpl` 实测解出）：
 *
 *     EF BB BF                              ← UTF-8 BOM
 *     DAUMPLAYLIST\r\n
 *     topindex=0\r\n
 *     saveplaypos=0\r\n
 *     1*file*E:\...\a.mp4\r\n
 *     2*file*E:\...\b.mp4\r\n
 *
 * 是**纯文本**，不是二进制。PotPlayer 自己保存的列表还会多几个会话状态字段
 * （`playname` / `playtime` / `foldertype` / `workfolder` / `basefolder`），
 * 那些是"上次播到哪"的残留，不是加载列表的必需项 —— 本模块只写必需项。
 *
 * ---------------------------------------------------------------------------
 * 文件放哪：`<PotPlayer 安装目录>\Playlist\<列表名>.dpl`
 *
 * PotPlayer 的播放列表菜单直接读这个目录，所以写完就能在它的列表里看到，
 * 重启不丢、可原地刷新（同一批标签重复生成 = 覆盖同一份文件）。
 * **本模块不会启动 PotPlayer，也不会把路径交给它。**
 */

const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFile } = require('child_process')

/** `.dpl` 魔数（首行） */
const DPL_HEADER = 'DAUMPLAYLIST'

/** 生成的播放列表名最长字数（主人 2026-12-12：标签尽可能全显示，超过 20 字截断） */
const PLAYLIST_NAME_MAX_LENGTH = 20

/** 多个标签之间的分隔符（文件名安全，PotPlayer 里看着也自然） */
const TAG_SEPARATOR = '、'

/** 播放列表子目录名（PotPlayer 固定用它） */
const PLAYLIST_DIR_NAME = 'Playlist'

/** 探测时要找的可执行文件名（按优先级） */
const EXE_CANDIDATES = ['PotPlayerMini64.exe', 'PotPlayer64.exe', 'PotPlayerMini.exe', 'PotPlayer.exe']

/** 注册表里的卸载项键名（本机实测：HKLM\...\Uninstall\PotPlayer64） */
const REG_UNINSTALL_KEYS = [
  'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\PotPlayer64',
  'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\PotPlayer32',
  'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\PotPlayerMini64',
  'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\PotPlayer64',
  'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\PotPlayer32'
]

/* ------------------------------------------------------------------ */
/* 纯函数：命名与 .dpl 文本（这些是单测的主战场，不碰文件系统）          */
/* ------------------------------------------------------------------ */

/**
 * 把任意字符串收拾成合法的 Windows 文件名片段。
 * 去掉 `\ / : * ? " < > |`、控制字符、收尾的点与空格（Windows 不允许），并限长。
 * @param {string} raw
 * @param {number} [maxLength=80]
 * @returns {string}
 */
function sanitizePlaylistName(raw, maxLength = 80) {
  let name = String(raw == null ? '' : raw)
     
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '')
  if (name.length > maxLength) name = name.slice(0, maxLength).trim()
  return name
}

/**
 * 由「当前筛选用的标签」推出播放列表文件名。
 *
 * 主人 2026-12-12 定的口径：
 *   - **不再加 `GGV-` 前缀**（列表名干干净净，就是标签本身）；
 *   - 多个标签时**尽可能全列出来**（用 `、` 连接），不再收成「第一个等 N 个」；
 *   - 整个名字超过 **20 字**就截断，免得文件名长到没法看。
 * 没有标签（只有搜索词 / 什么都没筛）时用兜底名。
 *
 * @param {string[]} tagNames 当前 include 的标签
 * @param {string} [fallback='视频'] 无标签时的兜底词（例如「搜索结果」）
 * @returns {string} 例如 `拔作、3D.dpl`
 */
function buildNamedPlaylistFileName(tagNames, fallback = '视频') {
  const maxLength = PLAYLIST_NAME_MAX_LENGTH
  const tags = (Array.isArray(tagNames) ? tagNames : [])
    .map(tag => sanitizePlaylistName(tag, maxLength))
    .filter(Boolean)

  const raw = tags.length > 0
    ? tags.join(TAG_SEPARATOR)
    : (sanitizePlaylistName(fallback, maxLength) || '视频')

  // 截断后若正好停在分隔符/空格上，把它一起去掉（否则会出现「A、B、.dpl」这种尾巴）
  let stem = raw.trim()
  if (stem.length > maxLength) {
    stem = stem.slice(0, maxLength).replace(/[、,，\s]+$/, '').trim()
  }
  if (!stem) stem = '视频'

  return `${stem}.dpl`
}

/**
 * 生成 `.dpl` 文本。
 *
 * ⚠️ 编码与换行必须严格：**UTF-8 BOM + CRLF**（PotPlayer 自己的文件就是这样，
 * 少了 BOM 它可能按本地代码页解，中文路径直接烂掉）。
 *
 * @param {string[]} files 视频文件的绝对路径（调用方保证存在性）
 * @returns {string}
 */
function buildDplText(files) {
  const list = (Array.isArray(files) ? files : [])
    .map(file => String(file || '').trim())
    .filter(Boolean)

  const lines = [DPL_HEADER, 'topindex=0', 'saveplaypos=0']
  list.forEach((file, index) => {
    lines.push(`${index + 1}*file*${file}`)
  })

  // '\uFEFF' 经 'utf8' 编码后就是 EF BB BF
  return `\uFEFF${lines.join('\r\n')}\r\n`
}

/**
 * 反向解析 `.dpl`（探针与单测用：写完读回来核对，不信"写成功"三个字）。
 * @param {string} text
 * @returns {string[]}
 */
function parseDplPaths(text) {
  const raw = String(text == null ? '' : text).replace(/^\uFEFF/, '')
  const out = []
  for (const line of raw.split(/\r?\n/)) {
    const match = /^\d+\*file\*(.*)$/.exec(line)
    if (match) out.push(match[1])
  }
  return out
}

/**
 * 过滤出磁盘上真实存在的文件。
 * 视频页里有「丢失的文件（回收站）」和 `fileExists=false` 的记录 —— 拿它们去
 * 建播放列表或复制文件只会得到一堆打不开的条目，所以一律先筛掉。
 * @param {string[]} paths
 * @returns {{ files: string[], missing: string[] }}
 */
function collectExistingFiles(paths) {
  const files = []
  const missing = []
  for (const p of Array.isArray(paths) ? paths : []) {
    const file = String(p || '').trim()
    if (!file) continue
    let ok = false
    try {
      ok = fs.statSync(file).isFile()
    } catch (_) {
      ok = false
    }
    if (ok) files.push(file)
    else missing.push(file)
  }
  return { files, missing }
}

/* ------------------------------------------------------------------ */
/* 进程与注册表探测                                                     */
/* ------------------------------------------------------------------ */

/**
 * 跑一个子进程并收下输出。
 *
 * 编码坑：`reg.exe` / `tasklist.exe` 的输出跟随**系统 ANSI/OEM 代码页**（简中是 936），
 * 直接按 utf8 解会把路径里的中文变成乱码（GBK 双字节会被拆成两个替换字符），
 * 所以这里按 buffer 收、再用 GBK 解；显式要求 UTF-8 输出（PowerShell）时才用 utf8。
 *
 * @param {string} exe
 * @param {string[]} args
 * @param {{ encoding?: 'gbk'|'utf8', timeout?: number, env?: object }} [options]
 * @returns {Promise<{ ok: boolean, stdout: string, stderr: string, error?: Error }>}
 */
function runCapture(exe, args, options = {}) {
  const { encoding = 'gbk', timeout = 8000, env } = options
  return new Promise(resolve => {
    let settled = false
    const done = payload => {
      if (settled) return
      settled = true
      resolve(payload)
    }

    try {
      execFile(exe, args, {
        windowsHide: true,
        timeout,
        maxBuffer: 16 * 1024 * 1024,
        encoding: 'buffer',
        env: env || process.env
      }, (error, stdoutBuffer, stderrBuffer) => {
        done({
          ok: !error,
          stdout: decodeBuffer(stdoutBuffer, encoding),
          stderr: decodeBuffer(stderrBuffer, encoding),
          error: error || undefined
        })
      })
    } catch (error) {
      done({ ok: false, stdout: '', stderr: '', error })
    }
  })
}

/**
 * @param {Buffer|string|null} buffer
 * @param {'gbk'|'utf8'} encoding
 * @returns {string}
 */
function decodeBuffer(buffer, encoding) {
  if (!buffer) return ''
  if (typeof buffer === 'string') return buffer
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
  try {
    const label = encoding === 'gbk' ? 'gbk' : 'utf-8'
    return new TextDecoder(label, { fatal: false }).decode(bytes)
  } catch (_) {
    return bytes.toString('utf8')
  }
}

/**
 * 当前在跑的 PotPlayer 进程。
 * 用 `tasklist` 而不是 PowerShell：约 40ms vs 约 400ms，而这个查询每次操作都要做。
 * @returns {Promise<Array<{ pid: number, name: string }>>}
 */
async function listPotPlayerProcesses() {
  if (process.platform !== 'win32') return []
  const result = await runCapture('tasklist.exe', ['/FO', 'CSV', '/NH'])
  if (!result.stdout) return []

  const out = []
  for (const line of result.stdout.split(/\r?\n/)) {
    const match = /^"([^"]+)","(\d+)"/.exec(line.trim())
    if (!match) continue
    const name = match[1]
    if (!/^PotPlayer.*\.exe$/i.test(name)) continue
    // KillPot64.exe 之类的辅助进程不算"播放器在运行"
    if (/^(KillPot|PotIcons|DTDrop)/i.test(name)) continue
    out.push({ pid: Number(match[2]), name })
  }
  return out
}

/**
 * 从注册表的卸载项里找安装目录。
 * 本机实测：`UninstallString = D:\...\PotPlayer64\uninstall.exe` → 取父目录即可。
 * @returns {Promise<string|null>} exe 绝对路径
 */
async function findExeFromRegistry() {
  if (process.platform !== 'win32') return null

  for (const key of REG_UNINSTALL_KEYS) {
    const result = await runCapture('reg.exe', ['query', key])
    if (!result.ok || !result.stdout) continue

    const values = {}
    for (const line of result.stdout.split(/\r?\n/)) {
      const match = /^\s+(\S+)\s+REG_\w+\s+(.*)$/.exec(line)
      if (match) values[match[1]] = match[2].trim()
    }

    const seeds = [values.InstallLocation, values.UninstallString, values.DisplayIcon, values.InstallDir]
    for (const seed of seeds) {
      const exe = exeFromSeed(seed)
      if (exe) return exe
    }
  }
  return null
}

/**
 * 从「目录 / exe / 带参数的卸载命令」里解出 exe 路径。
 * @param {string} seed
 * @returns {string|null}
 */
function exeFromSeed(seed) {
  if (!seed) return null
  let candidate = String(seed).trim().replace(/^"|"$/g, '')
  // 带参数的命令行（"C:\...\uninstall.exe" /S）→ 只取可执行文件那一段
  const quoted = /^"([^"]+)"/.exec(String(seed).trim())
  if (quoted) candidate = quoted[1]
  else if (/\s+\//.test(candidate)) candidate = candidate.split(/\s+\//)[0]

  candidate = candidate.replace(/,\d+$/, '') // DisplayIcon 可能带 ",0" 图标序号

  try {
    if (!fs.existsSync(candidate)) return null
    const stat = fs.statSync(candidate)
    if (stat.isDirectory()) return findExeInDir(candidate)
    if (isPotPlayerExe(candidate)) return candidate
    // 卸载程序在安装目录里 → 同目录找播放器
    return findExeInDir(path.dirname(candidate))
  } catch (_) {
    return null
  }
}

/**
 * @param {string} dir
 * @returns {string|null}
 */
function findExeInDir(dir) {
  if (!dir) return null
  for (const name of EXE_CANDIDATES) {
    const candidate = path.join(dir, name)
    try {
      if (fs.statSync(candidate).isFile()) return candidate
    } catch (_) {
      // 继续找下一个
    }
  }
  return null
}

/**
 * @param {string} file
 * @returns {boolean}
 */
function isPotPlayerExe(file) {
  return /^PotPlayer.*\.exe$/i.test(path.basename(String(file || '')))
}

/**
 * 兜底：从正在运行的 PotPlayer 进程里问出 exe 路径。
 * 只在注册表查不到时用（PowerShell 慢，但这条路上的机器通常很少）。
 * @returns {Promise<string|null>}
 */
async function findExeFromRunningProcess() {
  if (process.platform !== 'win32') return null
  const script = [
    '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false',
    "Get-Process | Where-Object { $_.ProcessName -like 'PotPlayer*' } | " +
      'Select-Object -ExpandProperty Path -ErrorAction SilentlyContinue | Select-Object -First 1'
  ].join('; ')
  const result = await runCapture('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8'
  })
  const line = String(result.stdout || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean)[0]
  return line && fs.existsSync(line) ? line : null
}

/**
 * 解析出「装在哪 / 播放列表目录在哪 / 默认列表文件叫什么」。
 *
 * @param {string} [explicitPath] 设置页里主人手填的路径（exe 或目录都认；留空则自动探测）
 * @returns {Promise<{
 *   ok: boolean, message?: string, source: string, exePath: string,
 *   installDir: string, playlistDir: string, defaultPlaylistPath: string
 * }>}
 */
async function resolveInstall(explicitPath) {
  const explicit = String(explicitPath || '').trim()
  let exePath = null
  let source = ''

  if (explicit) {
    const fromExplicit = exeFromSeed(explicit)
    if (fromExplicit) {
      exePath = fromExplicit
      source = 'settings'
    } else {
      return {
        ok: false,
        source: 'settings',
        message: `设置里的 PotPlayer 路径不对：${explicit}`,
        exePath: '',
        installDir: '',
        playlistDir: '',
        defaultPlaylistPath: ''
      }
    }
  }

  if (!exePath) {
    exePath = await findExeFromRegistry()
    if (exePath) source = 'registry'
  }
  if (!exePath) {
    exePath = await findExeFromRunningProcess()
    if (exePath) source = 'process'
  }
  if (!exePath) {
    return {
      ok: false,
      source: 'none',
      message: '没有找到 PotPlayer：请在「设置 › 通用」里手动指定 PotPlayerMini64.exe 的路径',
      exePath: '',
      installDir: '',
      playlistDir: '',
      defaultPlaylistPath: ''
    }
  }

  const installDir = path.dirname(exePath)
  const playlistDir = path.join(installDir, PLAYLIST_DIR_NAME)
  const defaultPlaylistPath = path.join(playlistDir, `${path.basename(exePath, '.exe')}.dpl`)

  return { ok: true, source, exePath, installDir, playlistDir, defaultPlaylistPath }
}

/**
 * 给 UI 用的完整状态：装在哪 + 在不在跑 + 默认列表文件是哪个。
 * @param {string} [explicitPath]
 * @returns {Promise<object>}
 */
async function getInfo(explicitPath) {
  const [install, processes] = await Promise.all([
    resolveInstall(explicitPath),
    listPotPlayerProcesses()
  ])

  return {
    ...install,
    running: processes.length > 0,
    runningCount: processes.length,
    defaultPlaylistExists: Boolean(install.defaultPlaylistPath && fs.existsSync(install.defaultPlaylistPath))
  }
}

/* ------------------------------------------------------------------ */
/* 写文件                                                              */
/* ------------------------------------------------------------------ */

/**
 * 把视频列表写进 `.dpl`。
 *
 * 具名列表放在 `Playlist\` 目录里 —— 那正是 PotPlayer「保存播放列表」的落地处，
 * 所以写完就能在它的播放列表菜单里看到，不需要任何额外注册。
 *
 * @param {string} targetPath `.dpl` 的绝对路径
 * @param {string[]} files 视频绝对路径（调用方已筛过存在性）
 * @param {{ backup?: boolean }} [options] backup=true 时把被覆盖的原文件另存一份到临时目录
 * @returns {{ ok: boolean, path?: string, count?: number, backupPath?: string|null, message?: string }}
 */
function writePlaylistFile(targetPath, files, options = {}) {
  const target = String(targetPath || '').trim()
  if (!target) return { ok: false, message: '缺少播放列表路径' }

  const list = (Array.isArray(files) ? files : []).map(f => String(f || '').trim()).filter(Boolean)
  if (list.length === 0) return { ok: false, message: '没有可写入的视频文件' }

  try {
    fs.mkdirSync(path.dirname(target), { recursive: true })

    let backupPath = null
    if (options.backup && fs.existsSync(target)) {
      try {
        backupPath = path.join(os.tmpdir(), `ggv-playlist-backup-${Date.now()}.dpl`)
        fs.copyFileSync(target, backupPath)
      } catch (_) {
        backupPath = null
      }
    }

    fs.writeFileSync(target, buildDplText(list), 'utf8')
    return { ok: true, path: target, count: list.length, backupPath }
  } catch (error) {
    return { ok: false, message: error.message || String(error) }
  }
}

module.exports = {
  DPL_HEADER,
  PLAYLIST_NAME_MAX_LENGTH,
  PLAYLIST_DIR_NAME,
  sanitizePlaylistName,
  buildNamedPlaylistFileName,
  buildDplText,
  parseDplPaths,
  collectExistingFiles,
  listPotPlayerProcesses,
  resolveInstall,
  getInfo,
  writePlaylistFile,
  _internal: { exeFromSeed, findExeInDir, decodeBuffer, runCapture }
}
