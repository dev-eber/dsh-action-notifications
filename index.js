/**
 * DSH action notifications.
 *
 * Watches the two Host seams that block a Session on a person:
 *   - `approval/request` (tool and application confirmations),
 *   - `user-questions/request` (ask_user_question, approvals, plan review).
 *
 * Pages report whether they are visible and focused, and which Session they
 * show:
 *   - an attended page showing another Session receives an in-app toast;
 *   - no attended page means a native desktop notification: on Windows the
 *     Electron renderer shows it under DSH's own app identity, while Linux is
 *     delivered from the Host through notify-send;
 *   - a bare Session match produces no notification, because its normal
 *     confirmation UI is already on screen.
 *
 * In-app toasts arrive on a Server-Sent Events stream and open the target
 * Session through the page's own workspace navigation. Native notifications
 * open the page with `?dsh_action_session=<id>`, which the browser half turns
 * into the same Session navigation.
 *
 * The browser half uses only the client module table. The Host declares its
 * schemastery peer so DSH's profile runtime resolves the same installation
 * copy for its Config schema.
 */

import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import Schema from '@deepseek-ai/schemastery'

const PLUGIN_NAME = 'dsh-action-notifications'
const ROUTE_BASE = '/action-notifications'
const EVENTS_ROUTE = `${ROUTE_BASE}/events`
const PRESENCE_ROUTE = `${ROUTE_BASE}/presence`
const CLICK_ROUTE = `${ROUTE_BASE}/click`
const DEEP_LINK_PARAM = 'dsh_action_session'
const APP_NAME = 'DeepSeek Harness'
const ICON_PATH = fileURLToPath(new URL('./icon.svg', import.meta.url))
const MAX_BODY_BYTES = 16 * 1024
const HEARTBEAT_MS = 15_000
const NATIVE_FALLBACK_GRACE_MS = 1_500
const PRESENCE_LEASE_MS = 90_000
const PRESENCE_SWEEP_MS = 15_000

const DEFAULT_CONFIG = {
  enabled: true,
  inApp: true,
  native: true,
  completion: true,
  delayMs: 700,
  toastTimeoutMs: 15_000,
  nativeTimeoutMs: 20_000,
  language: 'auto',
}

/**
 * Every field is volatile, so the Settings window can edit it without
 * replacing the running plugin. The Host updates its live behavior from the
 * Loader's volatile reference updates.
 */
export const Config = Schema.object({
  enabled: Schema.boolean().default(DEFAULT_CONFIG.enabled).volatile(),
  inApp: Schema.boolean().default(DEFAULT_CONFIG.inApp).volatile(),
  native: Schema.boolean().default(DEFAULT_CONFIG.native).volatile(),
  completion: Schema.boolean().default(DEFAULT_CONFIG.completion).volatile(),
  delayMs: Schema.number().step(1).min(0).max(10_000).default(DEFAULT_CONFIG.delayMs).volatile(),
  toastTimeoutMs: Schema.number().step(1).min(3_000).max(120_000).default(DEFAULT_CONFIG.toastTimeoutMs).volatile(),
  nativeTimeoutMs: Schema.number().step(1).min(3_000).max(600_000).default(DEFAULT_CONFIG.nativeTimeoutMs).volatile(),
  language: Schema.union(['auto', 'en', 'ru']).default(DEFAULT_CONFIG.language).volatile(),
})

/** The Host must provide its HTTP carrier before this plugin can register routes. */
export const inject = ['webServer']

const TEXTS = {
  en: {
    approval: 'Approval required',
    question: 'Your answer is needed',
    'plan-review': 'Plan ready to review',
    finished: 'Agent finished',
    blocked: 'Agent stopped',
    error: 'Agent failed',
    untitled: 'Untitled session',
    open: 'Open',
  },
  ru: {
    approval: 'Требуется подтверждение',
    question: 'Нужен ваш ответ',
    'plan-review': 'План готов к проверке',
    finished: 'Агент завершил работу',
    blocked: 'Агент остановился',
    error: 'Ошибка агента',
    untitled: 'Сессия без названия',
    open: 'Открыть',
  },
}

/** Thin logger that never lets a logging problem reach a request listener. */
function makeLogger(ctx) {
  return {
    warn(message) {
      try {
        const logger = ctx.logger
        if (logger !== undefined && typeof logger.warn === 'function') logger.warn(message)
        else console.warn(`[${PLUGIN_NAME}] ${message}`)
      } catch {
        /* Logging must not affect approval or question dispatch. */
      }
    },
  }
}

/** Resolve the configured language, or follow the process locale in auto mode. */
function resolveLanguage(configured) {
  const value = typeof configured === 'string' ? configured.toLowerCase() : 'auto'
  if (value === 'ru' || value === 'en') return value
  let runtimeLocale = ''
  try {
    runtimeLocale = Intl.DateTimeFormat().resolvedOptions().locale
  } catch {
    /* Fall back to the process environment alone. */
  }
  const locale = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANGUAGE || process.env.LANG || runtimeLocale || ''
  return locale.toLowerCase().startsWith('ru') ? 'ru' : 'en'
}

/** Normalize hand-edited config values and apply safe bounds. */
function normalizeConfig(raw) {
  const input = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const boolean = (key, fallback) => (typeof input[key] === 'boolean' ? input[key] : fallback)
  const number = (key, fallback, min, max) => {
    const value = Number(input[key])
    if (!Number.isFinite(value)) return fallback
    return Math.min(max, Math.max(min, Math.round(value)))
  }
  return {
    enabled: boolean('enabled', DEFAULT_CONFIG.enabled),
    inApp: boolean('inApp', DEFAULT_CONFIG.inApp),
    native: boolean('native', DEFAULT_CONFIG.native),
    completion: boolean('completion', DEFAULT_CONFIG.completion),
    delayMs: number('delayMs', DEFAULT_CONFIG.delayMs, 0, 10_000),
    toastTimeoutMs: number('toastTimeoutMs', DEFAULT_CONFIG.toastTimeoutMs, 3_000, 120_000),
    nativeTimeoutMs: number('nativeTimeoutMs', DEFAULT_CONFIG.nativeTimeoutMs, 3_000, 600_000),
    language: resolveLanguage(input.language),
  }
}

/** Read a Loader config with volatile references, or a plain config in local tests. */
function readConfig(raw) {
  const input = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const value = (key, fallback) => {
    const field = input[key]
    if (field !== null && typeof field === 'object' && typeof field.get === 'function') {
      const resolved = field.get()
      return resolved === undefined ? fallback : resolved
    }
    return field === undefined ? fallback : field
  }
  return normalizeConfig({
    enabled: value('enabled', DEFAULT_CONFIG.enabled),
    inApp: value('inApp', DEFAULT_CONFIG.inApp),
    native: value('native', DEFAULT_CONFIG.native),
    completion: value('completion', DEFAULT_CONFIG.completion),
    delayMs: value('delayMs', DEFAULT_CONFIG.delayMs),
    toastTimeoutMs: value('toastTimeoutMs', DEFAULT_CONFIG.toastTimeoutMs),
    nativeTimeoutMs: value('nativeTimeoutMs', DEFAULT_CONFIG.nativeTimeoutMs),
    language: value('language', DEFAULT_CONFIG.language),
  })
}

/** Flatten, trim, and bound text that will cross a process or protocol boundary. */
function clip(value, max) {
  const text = String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  const chars = Array.from(text)
  if (chars.length <= max) return text
  return `${chars.slice(0, Math.max(0, max - 1)).join('')}…`
}

/** Pick the requested locale from a localized DSH value, falling back to English. */
function localized(value, language) {
  if (typeof value === 'string') return value
  if (value !== null && typeof value === 'object') {
    const selected = value[language] ?? value.en
    if (typeof selected === 'string') return selected
  }
  return ''
}

/** Map a durable turn ending to the completion notification kind, if one is due. */
function completionKindOf(reason) {
  if (reason === null || typeof reason !== 'object') return 'finished'
  switch (reason.kind) {
    case 'aborted':
    case 'interrupted':
    case 'forked':
      return undefined
    case 'error':
      return 'error'
    case 'blocked':
      return 'blocked'
    default:
      return 'finished'
  }
}

/** The Session title for a live Agent, if the title service has folded one. */
function sessionTitleOf(ctx, agent) {
  try {
    const titles = ctx.get('sessionTitle')
    return titles?.get?.(agent.session)?.title ?? ''
  } catch {
    return ''
  }
}

/** Find the Agent currently driving an asynchronous chain for an answerer-less request. */
function currentInitiator(ctx) {
  try {
    return ctx.get('agents')?.currentInitiator?.()
  } catch {
    return undefined
  }
}

/** Classify structured user input by the decision it asks the person to make. */
function kindOfQuestions(questions) {
  const intents = Array.isArray(questions) ? questions : []
  if (intents.some(question => question?.intent?.kind === 'plan-review')) return 'plan-review'
  if (intents.some(question => question?.intent?.kind === 'approval')) return 'approval'
  return 'question'
}

/** First question text, preferring the caller's localized display copy. */
function questionTextOf(questions, language) {
  const first = Array.isArray(questions) ? questions[0] : undefined
  if (first === undefined) return ''
  const displayed = localized(first.intent?.display?.question, language)
  return displayed || first.question || ''
}

/** One-line desktop body: Session title plus the decision-facing detail. */
function desktopBody(action, strings) {
  const sessionTitle = action.sessionTitle || strings.untitled
  const base = action.kind === 'approval' ? action.toolName : action.question
  const detail = action.kind === 'approval' && action.reason
    ? (base ? `${base}: ${action.reason}` : action.reason)
    : base
  return clip(detail ? `${sessionTitle} — ${detail}` : sessionTitle, 240)
}

/** Open a URL in the desktop's default browser. */
function openInDefaultBrowser(url, logger) {
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer.exe' : 'xdg-open'
  try {
    const child = spawn(command, [url], { detached: true, stdio: 'ignore', windowsHide: true })
    child.once('error', (error) => {
      logger.warn(`Could not open ${DEEP_LINK_PARAM} URL with ${command}: ${error.message}`)
    })
    child.unref()
  } catch (error) {
    logger.warn(`Could not open ${DEEP_LINK_PARAM} URL: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * When the Host was spawned by an Electron desktop shell, its parent (or a
 * nearby ancestor) carries the executable and arguments needed to activate that
 * same shell. A second launch hits the app's single-instance lock and brings
 * the existing window forward.
 */
function detectLinuxDesktopLaunch() {
  if (process.platform !== 'linux') return undefined
  let pid = process.ppid
  for (let depth = 0; depth < 4; depth += 1) {
    let args
    try {
      args = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean)
    } catch {
      break
    }
    if (args.length > 0 && !args.some(arg => arg.startsWith('--type='))) {
      const name = args[0]
      const executable = name.split(/[\\/]/).pop() ?? ''
      const looksLikeDesktop = /^electron(?:\.exe)?$/i.test(executable)
        || /deepseek[-_ ]?harness/i.test(executable)
      if (looksLikeDesktop) {
        return { command: name, args: args.slice(1).filter(arg => arg !== '--hidden') }
      }
    }
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      const close = stat.lastIndexOf(')')
      const fields = stat.slice(close + 2).split(' ')
      const parent = Number(fields[1])
      if (!Number.isInteger(parent) || parent <= 1) break
      pid = parent
    } catch {
      break
    }
  }
  return undefined
}

/**
 * On KDE Plasma, a plain relaunch cannot overcome focus-stealing prevention
 * for an already visible but inactive window. KWin's scripting API can restore
 * and activate the existing window directly; the relaunch below still covers
 * windows hidden to the tray.
 */
function activateDesktopWindowKde() {
  if (process.platform !== 'linux') return false
  if (!/kde/i.test(String(process.env.XDG_CURRENT_DESKTOP ?? ''))) return false
  const name = `dsh-action-notifications-${process.pid}-${Date.now()}`
  const scriptPath = join(tmpdir(), `${name}.js`)
  const script = `
const target = workspace.windowList().find((window) => {
  const resourceClass = String(window.resourceClass || '');
  const resourceName = String(window.resourceName || '');
  const caption = String(window.caption || '');
  if (/deepseek[-_ ]?harness/i.test(resourceClass)) return true;
  return /^electron$/i.test(resourceName) && /deepseek harness/i.test(caption);
});
if (target) {
  if (target.minimized) target.minimized = false;
  workspace.activeWindow = target;
}
`
  try {
    writeFileSync(scriptPath, script, { mode: 0o600 })
  } catch {
    return false
  }
  for (const command of ['qdbus6', 'qdbus']) {
    try {
      execFileSync(command, [
        'org.kde.KWin', '/Scripting', 'org.kde.kwin.Scripting.loadScript', scriptPath, name,
      ], { stdio: 'ignore', timeout: 2000 })
      execFileSync(command, [
        'org.kde.KWin', '/Scripting', 'org.kde.kwin.Scripting.start',
      ], { stdio: 'ignore', timeout: 2000 })
      setTimeout(() => {
        try {
          spawn(command, [
            'org.kde.KWin', '/Scripting', 'org.kde.kwin.Scripting.unloadScript', name,
          ], { stdio: 'ignore' }).unref()
        } catch {
          /* KWin may have restarted. */
        }
        try {
          unlinkSync(scriptPath)
        } catch {
          /* The temporary script may already be gone. */
        }
      }, 3000).unref?.()
      return true
    } catch {
      /* Try the other qdbus binary. */
    }
  }
  try {
    unlinkSync(scriptPath)
  } catch {
    /* The temporary script may already be gone. */
  }
  return false
}

/** Best-effort activation of an installed Electron desktop shell on Windows. */
function focusDesktopAppWindows() {
  if (process.platform !== 'win32') return false
  const script = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$p = Get-CimInstance Win32_Process -Filter 'ProcessId = ${process.ppid}'
if ($null -eq $p) { exit 2 }
$exe = $p.ExecutablePath
if ([string]::IsNullOrWhiteSpace($exe)) { exit 3 }
$name = [IO.Path]::GetFileNameWithoutExtension($exe)
if ($name -notmatch 'electron|deepseek.?harness') { exit 4 }
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class DshNotifyNative {
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
}
"@
$windowProcess = Get-Process -Id ${process.ppid} -ErrorAction SilentlyContinue
if ($windowProcess -and $windowProcess.MainWindowHandle -ne [IntPtr]::Zero) {
  [DshNotifyNative]::ShowWindowAsync($windowProcess.MainWindowHandle, 9) | Out-Null
  [DshNotifyNative]::SetForegroundWindow($windowProcess.MainWindowHandle) | Out-Null
}
$arguments = $p.CommandLine
$arguments = $arguments -replace '^"[^"]+"\s*', ''
$arguments = $arguments -replace '^\S+\s+', ''
$arguments = $arguments -replace '(^|\s)--hidden(\s|$)', '$1$2'
if ($arguments) { Start-Process -FilePath $exe -ArgumentList $arguments } else { Start-Process -FilePath $exe }
`
  try {
    execFileSync('powershell.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script,
    ], { stdio: 'ignore', windowsHide: true, timeout: 6000 })
    return true
  } catch {
    return false
  }
}

/** Linux desktop delivery, with one tracked child per pending action. */
class DesktopNotifier {
  constructor({ platform, language, timeoutMs, logger }) {
    this.platform = platform
    this.language = language
    this.timeoutMs = timeoutMs
    this.logger = logger
    this.children = new Map()
    this.warned = new Set()
  }

  warnOnce(key, message) {
    if (this.warned.has(key)) return
    this.warned.add(key)
    this.logger.warn(message)
  }

  notify(action, handlers) {
    if (this.platform === 'linux') return this.notifyLinux(action, handlers)
    this.warnOnce('unsupported', `Desktop notifications are not implemented for platform ${this.platform}; in-app toasts still work.`)
    return false
  }

  remember(id, child) {
    this.children.set(id, child)
    child.once('close', () => {
      if (this.children.get(id) === child) this.children.delete(id)
    })
    child.once('error', (error) => {
      if (this.children.get(id) === child) this.children.delete(id)
      this.warnOnce('spawn-error', `Desktop notification process failed: ${error.message}`)
    })
  }

  notifyLinux(action, handlers) {
    const strings = TEXTS[this.language]
    const title = strings[action.kind] ?? strings.approval
    const body = desktopBody(action, strings)
    const args = [
      '--app-name', APP_NAME,
      '--urgency', 'normal',
      '--expire-time', String(this.timeoutMs),
      '--action', `default=${strings.open}`,
      '--wait',
      '--icon', ICON_PATH,
      '--',
      title,
      body,
    ]
    let child
    try {
      child = spawn('notify-send', args, { stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      this.warnOnce('notify-send', `Could not start notify-send: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
    this.remember(action.id, child)
    if (child.pid === undefined) {
      this.warnOnce('notify-send', 'Could not start notify-send: no process was created.')
      return false
    }
    let clicked = false
    let spawned = true
    let stderr = ''
    child.once('error', () => { spawned = false })
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 1000) stderr += String(chunk)
    })
    child.once('close', (code) => {
      if (!spawned || child.killed || clicked || code === 0 || code === null) return
      const detail = stderr.trim().slice(0, 400)
      this.warnOnce('notify-send-exit', `notify-send exited with code ${code}${detail ? `: ${detail}` : ''}`)
    })
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk) => {
      if (clicked) return
      if (!String(chunk).split(/\s+/).includes('default')) return
      clicked = true
      try {
        handlers?.onClick?.()
      } catch (error) {
        this.logger.warn(`Native notification click failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    })
    return true
  }

  cancel(id) {
    const child = this.children.get(id)
    if (child === undefined) return
    this.children.delete(id)
    try {
      child.kill()
    } catch {
      /* The process may already be gone. */
    }
  }

  dispose() {
    for (const child of this.children.values()) {
      try {
        child.kill()
      } catch {
        /* The process may already be gone. */
      }
    }
    this.children.clear()
  }
}

/** Write one JSON response without leaking a body into an already-ended socket. */
function sendJson(response, status, value) {
  if (response.headersSent || response.destroyed) {
    try { response.end() } catch { /* The client is gone. */ }
    return
  }
  const text = JSON.stringify(value)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  })
  response.end(text)
}

/** Read a bounded JSON request body. */
function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    let size = 0
    let tooLarge = false
    const chunks = []
    request.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        tooLarge = true
        chunks.length = 0
        return
      }
      if (!tooLarge) chunks.push(chunk)
    })
    request.once('end', () => {
      if (tooLarge) {
        const error = new Error('request body is too large')
        error.statusCode = 413
        reject(error)
        return
      }
      try {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve(text.length === 0 ? {} : JSON.parse(text))
      } catch {
        const error = new Error('request body is not valid JSON')
        error.statusCode = 400
        reject(error)
      }
    })
    request.once('error', reject)
    request.once('aborted', () => reject(new Error('request was aborted')))
  })
}

/** Validate a browser presence report. */
function parsePresence(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const clientId = typeof value.clientId === 'string' ? value.clientId : ''
  if (clientId.length === 0 || clientId.length > 128) return undefined
  const visible = value.visible === true
  const sessionId = typeof value.sessionId === 'string' && value.sessionId.length > 0 && value.sessionId.length <= 256
    ? value.sessionId
    : null
  const kind = value.kind === 'desktop' || value.kind === 'browser' ? value.kind : undefined
  return { clientId, visible, sessionId, kind }
}

/** Parse the query of one EventSource-style connection. */
function parseStreamQuery(rawUrl) {
  let url
  try {
    url = new URL(rawUrl ?? '/', 'http://dsh.invalid')
  } catch {
    return undefined
  }
  const clientId = url.searchParams.get('clientId') ?? ''
  if (clientId.length === 0 || clientId.length > 128) return undefined
  const visibleValue = url.searchParams.get('visible')
  const sessionValue = url.searchParams.get('sessionId')
  const kindValue = url.searchParams.get('kind')
  return {
    clientId,
    visible: visibleValue === '1' || visibleValue === 'true',
    sessionId: sessionValue !== null && sessionValue.length > 0 && sessionValue.length <= 256 ? sessionValue : null,
    kind: kindValue === 'desktop' || kindValue === 'browser' ? kindValue : undefined,
  }
}

/**
 * Track blocking Host requests, correlate them with browser presence, and
 * route each notification to the right surface.
 * @param ctx - Host plugin context.
 * @param rawConfig - Patch row config.
 */
export function apply(ctx, rawConfig) {
  const config = readConfig(rawConfig)

  const logger = makeLogger(ctx)
  const notifier = new DesktopNotifier({
    platform: process.platform,
    language: config.language,
    timeoutMs: config.nativeTimeoutMs,
    logger,
  })
  const actions = new Map()
  const streams = new Map()
  const clickCodes = new Map()
  const lastTurnEnd = new Map()
  let fallbackTimer
  let disposed = false
  let desktopLaunchChecked = false
  let desktopLaunch

  ctx.on('loader/volatile-update', () => {
    const next = readConfig(rawConfig)
    Object.assign(config, next)
    notifier.language = config.language
    notifier.timeoutMs = config.nativeTimeoutMs
    if (!disposed) refreshFallback()
  })

  /**
   * A notification click must reach a browser on this machine. When the
   * listener is loopback-bound, prefer that origin over a possibly dev-only
   * advertised hostname; otherwise keep the advertised deployment URL.
   */
  const clickBase = () => {
    try {
      const origin = new URL(ctx.webServer.getOrigin())
      if (['localhost', '127.0.0.1', '[::1]', '::1'].includes(origin.hostname)) {
        return origin.href
      }
    } catch {
      /* Fall through to the advertised URL. */
    }
    try {
      const advertised = ctx.get('webApp')?.getAdvertisedUrl?.()
      if (typeof advertised === 'string' && advertised.length > 0) return advertised
    } catch {
      /* Fall through to the listener origin. */
    }
    try {
      return ctx.webServer.getOrigin()
    } catch {
      return 'http://127.0.0.1:8080/'
    }
  }

  /**
   * Prefer the same tokenized entry URL the Web App uses for its browser
   * handoff, so a native click can authenticate the default browser even when
   * it has no DSH cookie. The Session id rides as our own query parameter;
   * the `webserver/request` hook below moves it to a short-lived cookie before
   * the token exchange redirects to ./.
   */
  const sessionUrlFor = (sessionId) => {
    const base = clickBase()
    let target = base
    try {
      const entries = []
      ctx.emit(ctx.webServer, 'webserver/entry-url', base, entries)
      const chosen = entries.find(entry => entry?.open === true && typeof entry?.url === 'string' && entry.url.length > 0)
        ?? entries.find(entry => typeof entry?.url === 'string' && entry.url.length > 0)
      if (chosen !== undefined) target = chosen.url
    } catch {
      /* No entry URL provider: rely on the browser's existing DSH login. */
    }
    try {
      const url = new URL(target)
      url.searchParams.set(DEEP_LINK_PARAM, sessionId)
      return url.href
    } catch {
      return target
    }
  }

  const focusDesktopApp = () => {
    if (process.platform === 'win32') return focusDesktopAppWindows()
    if (process.platform !== 'linux') return false
    let activated = false
    try {
      activated = activateDesktopWindowKde()
    } catch (error) {
      logger.warn(`Could not activate the desktop window through KWin: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (!desktopLaunchChecked) {
      desktopLaunchChecked = true
      desktopLaunch = detectLinuxDesktopLaunch()
      if (desktopLaunch === undefined && !activated) {
        logger.warn('Could not detect the DeepSeek Harness desktop launcher; notification clicks will use the browser.')
      }
    }
    if (desktopLaunch === undefined) return activated
    try {
      const child = spawn(desktopLaunch.command, desktopLaunch.args, { detached: true, stdio: 'ignore' })
      child.once('error', (error) => {
        logger.warn(`Could not activate the desktop app: ${error.message}`)
      })
      child.unref()
      return true
    } catch (error) {
      logger.warn(`Could not activate the desktop app: ${error instanceof Error ? error.message : String(error)}`)
      return activated
    }
  }

  const payloadOf = (action) => ({
    id: action.id,
    kind: action.kind,
    sessionId: action.sessionId,
    sessionTitle: action.sessionTitle,
    toolName: action.toolName,
    reason: action.reason,
    question: action.question,
    questionCount: action.questionCount,
    ttlMs: config.toastTimeoutMs,
  })

  /**
   * A Windows toast shown by an Electron renderer carries the DeepSeek Harness
   * app identity. A NotifyIcon balloon is owned by powershell.exe instead, so
   * Windows notifications are never created by a helper process; they go to
   * the live DSH desktop renderer, which is present while its window is hidden
   * or minimized to the tray.
   */
  const desktopNotificationPayloadOf = (action) => {
    const strings = TEXTS[config.language] ?? TEXTS.en
    return {
      id: action.id,
      kind: action.kind,
      sessionId: action.sessionId,
      title: strings[action.kind] ?? strings.approval,
      body: desktopBody(action, strings),
      timeoutMs: config.nativeTimeoutMs,
      clickCode: action.clickCode,
    }
  }

  const sendNativeToDesktopRenderer = (action) => {
    const target = [...streams.values()]
      .filter(stream => stream.kind === 'desktop' && isFresh(stream))
      .sort((left, right) => right.lastSeen - left.lastSeen)[0]
    if (target === undefined) return false
    return writeEvent(target, {
      type: 'native',
      notification: desktopNotificationPayloadOf(action),
    })
  }

  const writeEvent = (stream, event) => {
    if (stream.closed || stream.response.destroyed || stream.response.writableEnded) return false
    try {
      stream.response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
      return true
    } catch (error) {
      logger.warn(`Could not write a notification event: ${error instanceof Error ? error.message : String(error)}`)
      closeStream(stream)
      return false
    }
  }

  const broadcast = (event) => {
    for (const stream of [...streams.values()]) writeEvent(stream, event)
  }

  const isFresh = (stream) => Date.now() - stream.lastSeen <= PRESENCE_LEASE_MS

  const isVisible = (stream) => stream.presence.visible && isFresh(stream)

  const anyVisible = () => {
    for (const stream of streams.values()) if (isVisible(stream)) return true
    return false
  }

  const sendAction = (stream, action) => {
    if (!config.enabled || !config.inApp || !isVisible(stream)) return
    if (stream.presence.sessionId === action.sessionId) return
    writeEvent(stream, { type: 'action', action: payloadOf(action) })
  }

  const syncClient = (stream) => {
    if (!config.enabled || !config.inApp || !isVisible(stream)) return
    for (const action of actions.values()) {
      if (action.ready) sendAction(stream, action)
    }
  }

  const chooseClickTarget = () => {
    const all = [...streams.values()]
    const attended = all.filter(isVisible).sort((left, right) => right.lastAttendedAt - left.lastAttendedAt)
    if (attended.length > 0) return attended[0]
    const previouslyAttended = all
      .filter(stream => stream.lastAttendedAt > 0)
      .sort((left, right) => right.lastAttendedAt - left.lastAttendedAt)
    if (previouslyAttended.length > 0) return previouslyAttended[0]
    return all.find(stream => stream.kind === 'desktop') ?? all[0]
  }

  const handleNotificationClick = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return
    const openInBrowser = () => {
      openInDefaultBrowser(sessionUrlFor(sessionId), logger)
    }
    const target = chooseClickTarget()
    if (target === undefined) {
      openInBrowser()
      return
    }
    const attended = isVisible(target)
    if (target.kind === 'desktop') {
      const delivered = writeEvent(target, { type: 'open', sessionId })
      if (attended) {
        if (!delivered) openInBrowser()
        return
      }
      const focused = focusDesktopApp()
      if (!delivered || !focused) openInBrowser()
      return
    }
    if (attended) {
      if (!writeEvent(target, { type: 'open', sessionId })) openInBrowser()
      return
    }
    openInBrowser()
  }

  const sendNative = (action) => {
    if (!config.enabled || !config.native || action.resolved || action.nativeAttempted) return
    action.nativeAttempted = true
    if (process.platform === 'win32') {
      const code = randomUUID()
      action.clickCode = code
      clickCodes.set(code, {
        sessionId: action.sessionId,
        expiresAt: Date.now() + Math.max(60_000, config.nativeTimeoutMs + 60_000),
      })
      if (sendNativeToDesktopRenderer(action)) return
      clickCodes.delete(code)
      action.clickCode = undefined
      notifier.warnOnce('windows-renderer', 'A Windows notification requires a live DeepSeek Harness desktop window; no native notification was sent.')
      return
    }
    notifier.notify(action, { onClick: () => handleNotificationClick(action.sessionId) })
  }

  /**
   * A completion notification is a one-shot event, not a blocking request:
   * deliver it now to the client in use, and do not replay it later.
   */
  const announceCompletion = (action) => {
    if (disposed || !config.enabled || !config.completion) return
    if (anyVisible()) {
      for (const stream of [...streams.values()]) sendAction(stream, action)
      return
    }
    sendNative(action)
  }

  function refreshFallback() {
    if (fallbackTimer !== undefined) {
      clearTimeout(fallbackTimer)
      fallbackTimer = undefined
    }
    if (disposed || !config.enabled || !config.native || anyVisible()) return
    let pending = false
    for (const action of actions.values()) {
      if (action.ready && !action.nativeAttempted) {
        pending = true
        break
      }
    }
    if (!pending) return
    fallbackTimer = setTimeout(() => {
      fallbackTimer = undefined
      if (disposed || !config.enabled || !config.native || anyVisible()) return
      for (const action of [...actions.values()]) {
        if (action.ready && !action.nativeAttempted) sendNative(action)
      }
    }, NATIVE_FALLBACK_GRACE_MS)
    fallbackTimer.unref?.()
  }

  function closeStream(stream) {
    if (stream.closed) return
    stream.closed = true
    if (stream.heartbeat !== undefined) clearInterval(stream.heartbeat)
    if (streams.get(stream.clientId) === stream) {
      streams.delete(stream.clientId)
      if (!disposed) refreshFallback()
    }
    try { stream.response.end() } catch { /* The client is already gone. */ }
  }

  const onActionReady = (action) => {
    if (disposed || action.resolved) return
    if (anyVisible()) {
      for (const stream of [...streams.values()]) sendAction(stream, action)
    } else {
      sendNative(action)
    }
    refreshFallback()
  }

  const finishAction = (action) => {
    if (action.resolved) return
    action.resolved = true
    if (action.timer !== undefined) {
      clearTimeout(action.timer)
      action.timer = undefined
    }
    if (action.signal !== undefined && action.onAbort !== undefined) {
      action.signal.removeEventListener('abort', action.onAbort)
    }
    if (action.clickCode !== undefined) {
      clickCodes.delete(action.clickCode)
      action.clickCode = undefined
    }
    actions.delete(action.id)
    notifier.cancel(action.id)
    broadcast({ type: 'resolve', id: action.id })
    if (!disposed) refreshFallback()
  }

  const startAction = (data) => {
    if (data.signal?.aborted) return undefined
    const action = {
      ...data,
      id: randomUUID(),
      createdAt: Date.now(),
      ready: false,
      resolved: false,
      nativeAttempted: false,
      clickCode: undefined,
      timer: undefined,
      onAbort: undefined,
    }
    actions.set(action.id, action)
    if (action.signal !== undefined) {
      action.onAbort = () => finishAction(action)
      action.signal.addEventListener('abort', action.onAbort, { once: true })
    }
    action.timer = setTimeout(() => {
      action.timer = undefined
      if (action.resolved || disposed) return
      action.ready = true
      onActionReady(action)
    }, config.delayMs)
    return action
  }

  const describeApproval = (request) => {
    const agent = request?.agent
    if (agent === undefined) return undefined
    const reason = localized(request.displayReason, config.language) || request.reason || ''
    return {
      kind: 'approval',
      sessionId: String(agent.id ?? agent.session?.id ?? ''),
      sessionTitle: clip(sessionTitleOf(ctx, agent), 140),
      toolName: clip(request.toolName, 60),
      reason: clip(reason, 220),
      question: '',
      questionCount: 0,
      signal: request.signal,
    }
  }

  const describeQuestion = (request) => {
    const agent = request?.agent ?? currentInitiator(ctx)
    if (agent === undefined) return undefined
    const questions = Array.isArray(request?.questions) ? request.questions : []
    return {
      kind: kindOfQuestions(questions),
      sessionId: String(agent.id ?? agent.session?.id ?? ''),
      sessionTitle: clip(sessionTitleOf(ctx, agent), 140),
      toolName: '',
      reason: '',
      question: clip(questionTextOf(questions, config.language), 400),
      questionCount: questions.length,
      signal: request?.signal,
    }
  }

  const observe = (eventName, describe) => {
    return ctx.on(eventName, async (request, next) => {
      let action
      try {
        if (config.enabled) {
          const data = describe(request)
          if (data !== undefined && data.sessionId !== '') action = startAction(data)
        }
      } catch (error) {
        logger.warn(`Could not prepare a notification for ${eventName}: ${error instanceof Error ? error.message : String(error)}`)
      }
      try {
        return await next()
      } finally {
        if (action !== undefined) finishAction(action)
      }
    }, { prepend: true })
  }

  observe('approval/request', describeApproval)
  observe('user-questions/request', describeQuestion)

  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'turn/end') return
    if (session?.header?.origin === 'subagent') return
    const sessionId = String(session?.id ?? '')
    if (sessionId.length > 0) lastTurnEnd.set(sessionId, event.data?.reason)
  }, { prepend: true })

  ctx.on('agent/status', (payload) => {
    if (payload?.status !== 'idle') return
    const agent = payload.agent
    const sessionId = String(agent?.id ?? agent?.session?.id ?? '')
    if (sessionId.length === 0) return
    const reason = lastTurnEnd.get(sessionId)
    lastTurnEnd.delete(sessionId)
    if (agent?.session?.header?.origin === 'subagent') return
    if (!config.enabled || !config.completion) return
    const kind = completionKindOf(reason)
    if (kind === undefined) return
    try {
      const detail = kind === 'error' && typeof reason?.error?.message === 'string'
        ? reason.error.message
        : ''
      const action = {
        id: randomUUID(),
        kind,
        sessionId,
        sessionTitle: clip(sessionTitleOf(ctx, agent), 140),
        toolName: '',
        reason: '',
        question: clip(detail, 240),
        questionCount: 0,
        signal: undefined,
        createdAt: Date.now(),
        ready: true,
        resolved: false,
        nativeAttempted: false,
        clickCode: undefined,
      }
      announceCompletion(action)
    } catch (error) {
      logger.warn(`Could not announce agent completion: ${error instanceof Error ? error.message : String(error)}`)
    }
  })

  ctx.on('agent/disposed', (payload) => {
    const sessionId = String(payload?.agent?.id ?? payload?.agent?.session?.id ?? '')
    if (sessionId.length > 0) lastTurnEnd.delete(sessionId)
  })

  /*
   * A notification click opens the tokenized entry URL carrying our session
   * query parameter. Move that parameter into a short-lived cookie before the
   * token exchange redirects to ./, so the Session survives a flow that drops
   * the query. The browser then loads the clean page and the client reads the
   * cookie. This listener must run before token-auth's own request hook.
   */
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.on('webserver/request', async (request, response, next) => {
      if (request.method === 'GET') {
        let url
        try {
          url = new URL(request.url ?? '/', 'http://dsh.invalid')
        } catch {
          await next()
          return
        }
        if (url.pathname === '/' && url.searchParams.has(DEEP_LINK_PARAM)) {
          const sessionId = url.searchParams.get(DEEP_LINK_PARAM) ?? ''
          url.searchParams.delete(DEEP_LINK_PARAM)
          if (sessionId.length > 0 && sessionId.length <= 256 && !/[\u0000-\u001f\u007f]/.test(sessionId)) {
            response.setHeader(
              'set-cookie',
              `${DEEP_LINK_PARAM}=${encodeURIComponent(sessionId)}; Path=/; Max-Age=120; SameSite=Lax`,
            )
          }
          const search = url.searchParams.toString()
          response.writeHead(302, {
            'cache-control': 'no-store',
            location: search.length > 0 ? `?${search}` : './',
          })
          response.end()
          return
        }
      }
      await next()
    }, { prepend: true })
  })

  ctx.effect(() => {
    const disposeEvents = ctx.webServer.register({
      kind: 'exact',
      path: EVENTS_ROUTE,
      auth: 'required',
      handler: (request, response, peer) => {
        if (response.destroyed) return
        if (peer?.principal.kind !== 'owner') {
          sendJson(response, 403, { code: 'forbidden', message: 'owner access required' })
          return
        }
        if (request.method !== 'GET') {
          response.setHeader('allow', 'GET')
          sendJson(response, 405, { code: 'method-not-allowed', message: 'GET required' })
          return
        }
        const query = parseStreamQuery(request.url)
        if (query === undefined) {
          sendJson(response, 400, { code: 'bad-request', message: 'clientId is required' })
          return
        }
        const previous = streams.get(query.clientId)
        if (previous !== undefined) {
          streams.delete(query.clientId)
          if (previous.heartbeat !== undefined) clearInterval(previous.heartbeat)
          previous.closed = true
          try { previous.response.end() } catch { /* Already gone. */ }
        }
        response.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        })
        response.write(': connected\n\n')
        const now = Date.now()
        const kind = query.kind
          ?? (/Electron/i.test(String(request.headers['user-agent'] ?? '')) ? 'desktop' : 'browser')
        const stream = {
          clientId: query.clientId,
          response,
          kind,
          presence: { visible: query.visible, sessionId: query.sessionId },
          lastSeen: now,
          lastAttendedAt: query.visible ? now : 0,
          heartbeat: undefined,
          closed: false,
        }
        stream.heartbeat = setInterval(() => {
          if (stream.closed) return
          try { response.write(': ping\n\n') } catch { closeStream(stream) }
        }, HEARTBEAT_MS)
        stream.heartbeat.unref?.()
        streams.set(query.clientId, stream)
        const onPeerAbort = () => closeStream(stream)
        peer?.signal?.addEventListener('abort', onPeerAbort, { once: true })
        const cleanup = () => {
          peer?.signal?.removeEventListener('abort', onPeerAbort)
          closeStream(stream)
        }
        response.once('close', cleanup)
        response.once('error', cleanup)
        request.once('aborted', cleanup)
        if (peer?.signal?.aborted === true) {
          closeStream(stream)
          return
        }
        syncClient(stream)
        refreshFallback()
      },
    })

    const disposePresence = ctx.webServer.register({
      kind: 'exact',
      path: PRESENCE_ROUTE,
      auth: 'required',
      handler: async (request, response, peer) => {
        if (response.destroyed) return
        if (peer?.principal.kind !== 'owner') {
          sendJson(response, 403, { code: 'forbidden', message: 'owner access required' })
          return
        }
        if (request.method !== 'POST') {
          response.setHeader('allow', 'POST')
          sendJson(response, 405, { code: 'method-not-allowed', message: 'POST required' })
          return
        }
        let body
        try {
          body = await readJsonBody(request)
        } catch (error) {
          sendJson(response, error.statusCode ?? 400, { code: 'bad-request', message: error.message })
          return
        }
        const update = parsePresence(body)
        if (update === undefined) {
          sendJson(response, 400, { code: 'bad-request', message: 'clientId and visible are required' })
          return
        }
        const stream = streams.get(update.clientId)
        if (stream !== undefined) {
          const now = Date.now()
          const wasFresh = now - stream.lastSeen <= PRESENCE_LEASE_MS
          stream.lastSeen = now
          if (update.visible) stream.lastAttendedAt = now
          if (update.kind !== undefined) stream.kind = update.kind
          const previous = stream.presence
          const changed = previous.visible !== update.visible || previous.sessionId !== update.sessionId
          stream.presence = { visible: update.visible, sessionId: update.sessionId }
          if ((changed || !wasFresh) && !disposed) {
            if (update.visible) syncClient(stream)
            refreshFallback()
          }
        }
        sendJson(response, 200, { ok: true })
      },
    })

    const disposeClick = ctx.webServer.register({
      kind: 'exact',
      path: CLICK_ROUTE,
      auth: 'anonymous',
      handler: (request, response) => {
        if (response.destroyed) return
        if (request.method !== 'GET') {
          response.setHeader('allow', 'GET')
          sendJson(response, 405, { code: 'method-not-allowed', message: 'GET required' })
          return
        }
        let code = ''
        try {
          code = new URL(request.url ?? '/', 'http://dsh.invalid').searchParams.get('code') ?? ''
        } catch {
          sendJson(response, 400, { code: 'bad-request', message: 'invalid request' })
          return
        }
        const entry = code.length > 0 ? clickCodes.get(code) : undefined
        if (entry === undefined) {
          sendJson(response, 404, { code: 'not-found', message: 'unknown notification click' })
          return
        }
        clickCodes.delete(code)
        if (entry.expiresAt <= Date.now()) {
          sendJson(response, 404, { code: 'expired', message: 'notification click expired' })
          return
        }
        handleNotificationClick(entry.sessionId)
        sendJson(response, 200, { ok: true })
      },
    })

    const leaseTimer = setInterval(() => {
      const now = Date.now()
      for (const stream of [...streams.values()]) {
        if (now - stream.lastSeen > PRESENCE_LEASE_MS) closeStream(stream)
      }
      for (const [code, entry] of clickCodes) {
        if (entry.expiresAt <= now) clickCodes.delete(code)
      }
    }, PRESENCE_SWEEP_MS)
    leaseTimer.unref?.()

    return () => {
      disposed = true
      clearInterval(leaseTimer)
      if (fallbackTimer !== undefined) {
        clearTimeout(fallbackTimer)
        fallbackTimer = undefined
      }
      for (const action of actions.values()) {
        if (action.timer !== undefined) clearTimeout(action.timer)
        if (action.signal !== undefined && action.onAbort !== undefined) {
          action.signal.removeEventListener('abort', action.onAbort)
        }
      }
      actions.clear()
      clickCodes.clear()
      for (const stream of [...streams.values()]) closeStream(stream)
      streams.clear()
      notifier.dispose()
      disposeEvents()
      disposePresence()
      disposeClick()
    }
  }, 'action-notifications: streams, presence, and cleanup')
}
