/**
 * Browser half of the action notifications plugin.
 *
 * It negotiates the two pieces of context the Host cannot know: whether this
 * page is attended (visible and focused) and which Session it shows. A long-lived fetch stream carries
 * in-app toast payloads and their resolution; a small POST channel updates
 * presence on visibility and navigation changes. Clicking a toast or opening
 * a push deep link uses the page's own workspace navigation, so the target
 * Session is retained and displayed exactly like a sidebar selection.
 */
window.__ModuleLoader__.load({
  id: 'dsh-action-notifications',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'actionNotifications'
    const DEEP_LINK_PARAM = 'dsh_action_session'
    const EVENTS_PATH = 'action-notifications/events'
    const PRESENCE_PATH = 'action-notifications/presence'
    const PRESENCE_REFRESH_MS = 15_000
    const MAX_TOASTS = 4
    const SETTINGS_ENTRY_ID = 'dsh-action-notifications'

    const EN = {
      'heading.approval': 'Approval required',
      'heading.question': 'Your answer is needed',
      'heading.planReview': 'Plan ready to review',
      'heading.finished': 'Agent finished',
      'heading.blocked': 'Agent stopped',
      'heading.error': 'Agent failed',
      'settings.title': 'Notifications',
      'settings.description': 'Choose where DSH tells you about approvals, questions, plan reviews, and finished agent work.',
      'settings.groupGeneral': 'General',
      'settings.groupAdvanced': 'Timing and language',
      'settings.enabled': 'Enable notifications',
      'settings.enabledHelp': 'Turn all notifications from this plugin on or off.',
      'settings.inApp': 'In-app toasts',
      'settings.inAppHelp': 'Show a toast while you are viewing another session.',
      'settings.native': 'System notifications',
      'settings.nativeHelp': 'Notify you when DSH is hidden, minimized, unfocused, or closed.',
      'settings.completion': 'Notify when an agent finishes',
      'settings.completionHelp': 'Announce finished work in another session. Subagent sessions and turns you cancel are skipped.',
      'settings.delay': 'Action delay (seconds)',
      'settings.delayHelp': 'How long to wait before announcing a blocking action. If it is resolved first, no notification is shown.',
      'settings.toastTimeout': 'Toast duration (seconds)',
      'settings.toastTimeoutHelp': 'How long an in-app toast stays visible.',
      'settings.nativeTimeout': 'System notification lifetime (seconds)',
      'settings.nativeTimeoutHelp': 'How long a system notification can be clicked. The desktop may apply a shorter limit.',
      'settings.language': 'Notification language',
      'settings.languageHelp': 'Language for notification titles and details. Automatic follows the system locale.',
      'settings.languageAuto': 'Automatic',
      'settings.loading': 'Loading settings…',
      'settings.unavailable': 'These settings are unavailable in the current profile.',
      'settings.readOnly': 'Settings are read-only here.',
      'settings.saveFailed': 'Could not save the setting.',
      'settings.invalidRange': 'Enter a number in the allowed range.',
      'session.untitled': 'Untitled session',
      'action.dismiss': 'Dismiss notification',
      'hint.open': 'Open this session',
    }
    const RU = {
      'heading.approval': 'Требуется подтверждение',
      'heading.question': 'Нужен ваш ответ',
      'heading.planReview': 'План готов к проверке',
      'heading.finished': 'Агент завершил работу',
      'heading.blocked': 'Агент остановился',
      'heading.error': 'Ошибка агента',
      'settings.title': 'Уведомления',
      'settings.description': 'Выберите, где DSH сообщает о подтверждениях, вопросах, проверке плана и завершении работы агента.',
      'settings.groupGeneral': 'Основные',
      'settings.groupAdvanced': 'Время и язык',
      'settings.enabled': 'Включить уведомления',
      'settings.enabledHelp': 'Включает или отключает все уведомления плагина.',
      'settings.inApp': 'Тосты в приложении',
      'settings.inAppHelp': 'Показывать тост, когда вы смотрите другую сессию.',
      'settings.native': 'Системные уведомления',
      'settings.nativeHelp': 'Уведомлять, когда DSH свёрнут, не в фокусе или закрыт.',
      'settings.completion': 'Уведомлять о завершении агента',
      'settings.completionHelp': 'Сообщать о завершении работы в другой сессии. Подсессии и отменённые вами ходы пропускаются.',
      'settings.delay': 'Задержка действия (сек)',
      'settings.delayHelp': 'Сколько ждать перед уведомлением о блокирующем действии. Если оно успеет завершиться, уведомления не будет.',
      'settings.toastTimeout': 'Длительность тоста (сек)',
      'settings.toastTimeoutHelp': 'Сколько времени тост остаётся на экране.',
      'settings.nativeTimeout': 'Время жизни системного уведомления (сек)',
      'settings.nativeTimeoutHelp': 'Сколько времени системное уведомление можно кликнуть. Рабочий стол может ограничить его сильнее.',
      'settings.language': 'Язык уведомлений',
      'settings.languageHelp': 'Язык заголовков и текста уведомлений. Автоматически — по системной локали.',
      'settings.languageAuto': 'Автоматически',
      'settings.loading': 'Загрузка настроек…',
      'settings.unavailable': 'Эти настройки недоступны в текущем профиле.',
      'settings.readOnly': 'Настройки доступны только для чтения.',
      'settings.saveFailed': 'Не удалось сохранить настройку.',
      'settings.invalidRange': 'Введите число в допустимом диапазоне.',
      'session.untitled': 'Сессия без названия',
      'action.dismiss': 'Скрыть уведомление',
      'hint.open': 'Открыть эту сессию',
    }

    const CSS = `
.dsn-stack {
  position: fixed;
  top: 40px;
  left: 50%;
  z-index: 1100;
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 10px;
  width: min(560px, calc(100vw - 24px));
  transform: translateX(-50%);
  pointer-events: none;
}
.dsn-toast {
  position: relative;
  display: flex;
  align-items: flex-start;
  box-sizing: border-box;
  overflow: hidden;
  border-radius: var(--dsw-radius-lg, 12px);
  background: var(--dsw-alias-toast-bg, var(--dsw-alias-bg-overlay));
  color: var(--dsw-alias-toast-label, var(--dsw-alias-label-primary));
  box-shadow: var(--dsw-shadow-lv3, none);
  pointer-events: auto;
}
.dsn-main {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: flex-start;
  gap: 10px;
  box-sizing: border-box;
  margin: 0;
  padding: 12px 40px 12px 16px;
  border: 0;
  border-radius: var(--dsw-radius-lg, 12px);
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.dsn-main:hover {
  background: color-mix(in srgb, var(--dsw-alias-toast-label, var(--dsw-alias-label-primary)) 10%, transparent);
}
.dsn-main:focus-visible,
.dsn-close:focus-visible {
  outline: none;
  box-shadow: inset 0 0 0 2px var(--dsw-alias-toast-action, var(--dsw-alias-brand-primary));
}
.dsn-icon {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 24px;
  color: var(--dsw-alias-toast-action, var(--dsw-alias-brand-primary));
}
.dsn-toast--approval .dsn-icon {
  color: var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary));
}
.dsn-content {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}
.dsn-heading {
  font-size: 14px;
  font-weight: 600;
  line-height: 1.35;
}
.dsn-session {
  overflow: hidden;
  opacity: 0.72;
  font-size: 12px;
  line-height: 1.35;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsn-detail {
  display: -webkit-box;
  overflow: hidden;
  font-size: 14px;
  line-height: 1.4;
  overflow-wrap: anywhere;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 3;
}
.dsn-close {
  position: absolute;
  top: 6px;
  right: 6px;
  display: flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  width: 24px;
  height: 24px;
  margin: 0;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: inherit;
  opacity: 0.72;
  font: inherit;
  cursor: pointer;
}
.dsn-close:hover {
  background: color-mix(in srgb, var(--dsw-alias-toast-label, var(--dsw-alias-label-primary)) 12%, transparent);
  opacity: 1;
}
`

    const SETTINGS_CSS = `
.dsn-settings {
  display: flex;
  flex-direction: column;
  gap: 20px;
  max-width: 720px;
  color: var(--dsw-alias-label-primary);
}
.dsn-settings-title {
  margin: 0;
  font-size: 16px;
  font-weight: 500;
  line-height: 24px;
}
.dsn-settings-description {
  margin: -8px 0 0;
  font-size: 14px;
  line-height: 22px;
  color: var(--dsw-alias-label-secondary);
}
.dsn-settings-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.dsn-settings-section-title {
  margin: 0;
  font-size: 12px;
  font-weight: 500;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.dsn-settings-group {
  overflow: hidden;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 12px;
  background: var(--dsw-alias-bg-layer-1);
}
.dsn-setting-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 24px;
  padding: 14px 16px;
}
.dsn-setting-row + .dsn-setting-row {
  border-top: 1px solid var(--dsw-alias-border-l1);
}
.dsn-setting-text {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.dsn-setting-label {
  font-size: 14px;
  font-weight: 500;
  line-height: 20px;
}
.dsn-setting-help {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.dsn-switch {
  box-sizing: border-box;
  position: relative;
  flex: 0 0 auto;
  width: 36px;
  height: 20px;
  padding: 2px;
  border: 0;
  border-radius: 999px;
  corner-shape: round;
  background: var(--dsw-alias-border-l3);
  cursor: pointer;
}
.dsn-switch[aria-checked='true'] {
  background: var(--dsw-alias-brand-primary);
}
.dsn-switch-thumb {
  display: block;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  corner-shape: round;
  background: var(--dsw-alias-switch-thumb);
  transition: transform 120ms ease;
}
.dsn-switch[aria-checked='true'] .dsn-switch-thumb {
  background: var(--dsw-alias-label-primary-foreground);
  transform: translateX(16px);
}
.dsn-switch:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
}
.dsn-select:focus-visible,
.dsn-number:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: 2px;
}
.dsn-switch:disabled,
.dsn-select:disabled,
.dsn-number:disabled {
  cursor: default;
  opacity: 0.55;
}
.dsn-select,
.dsn-number {
  box-sizing: border-box;
  height: 32px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 8px;
  padding: 0 8px;
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 14px;
}
.dsn-select {
  min-width: 140px;
}
.dsn-number {
  width: 96px;
  text-align: right;
}
.dsn-settings-note {
  margin: 0;
  font-size: 14px;
  line-height: 22px;
  color: var(--dsw-alias-label-secondary);
}
.dsn-settings-error,
.dsn-setting-invalid {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-state-error-primary);
}
.dsn-setting-invalid {
  margin-top: 4px;
}
`

    function kindKey(kind) {
      if (kind === 'plan-review') return 'planReview'
      if (kind === 'approval') return 'approval'
      if (kind === 'finished' || kind === 'blocked' || kind === 'error') return kind
      return 'question'
    }

    function createClientId() {
      try {
        if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
      } catch {
        /* Fall through to the local identifier. */
      }
      return `page-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
    }

    function clamp(value, min, max, fallback) {
      const number = Number(value)
      if (!Number.isFinite(number)) return fallback
      return Math.min(max, Math.max(min, Math.round(number)))
    }

    function pathUrl(path) {
      try {
        return new URL(path, document.baseURI)
      } catch {
        return new URL(`/${path}`, window.location.origin)
      }
    }

    function currentSessionOf(uiSession) {
      try {
        const key = uiSession?.adapter?.current?.getSnapshot?.()?.key
        return typeof key === 'string' && key.length > 0 ? key : null
      } catch {
        return null
      }
    }

    function readCookie(name) {
      try {
        if (typeof document === 'undefined' || typeof document.cookie !== 'string') return null
        for (const part of document.cookie.split(';')) {
          const index = part.indexOf('=')
          if (index === -1) continue
          if (part.slice(0, index).trim() !== name) continue
          const value = part.slice(index + 1).trim()
          try {
            return decodeURIComponent(value)
          } catch {
            return value
          }
        }
      } catch {
        /* A malformed cookie jar must not break boot. */
      }
      return null
    }

    function readDeepLink() {
      try {
        const url = new URL(window.location.href)
        const query = url.searchParams.get(DEEP_LINK_PARAM)
        if (typeof query === 'string' && query.length > 0) return query
        if (url.hash.length > 1) {
          const fragment = new URLSearchParams(url.hash.slice(1))
          const value = fragment.get(DEEP_LINK_PARAM)
          if (typeof value === 'string' && value.length > 0) return value
        }
        const cookie = readCookie(DEEP_LINK_PARAM)
        if (typeof cookie === 'string' && cookie.length > 0) return cookie
        return null
      } catch {
        return null
      }
    }

    function clearDeepLink() {
      try {
        if (typeof document !== 'undefined') {
          document.cookie = `${DEEP_LINK_PARAM}=; Max-Age=0; Path=/; SameSite=Lax`
        }
        const url = new URL(window.location.href)
        let changed = false
        if (url.searchParams.has(DEEP_LINK_PARAM)) {
          url.searchParams.delete(DEEP_LINK_PARAM)
          changed = true
        }
        if (url.hash.length > 1) {
          const fragment = new URLSearchParams(url.hash.slice(1))
          if (fragment.has(DEEP_LINK_PARAM)) {
            fragment.delete(DEEP_LINK_PARAM)
            url.hash = fragment.toString()
            changed = true
          }
        }
        if (!changed) return
        window.history.replaceState(window.history.state, '', url.href)
      } catch {
        /* The URL is cosmetic here; a failed clean-up must not break navigation. */
      }
    }

    /**
     * The Host treats a page as attended only while it is both visible and
     * focused. Focus matters because a visible but backgrounded window cannot
     * show an in-app toast to someone working in another application.
     */
    function isPresent() {
      if (typeof document === 'undefined' || document.visibilityState !== 'visible') return false
      try {
        return typeof document.hasFocus !== 'function' || document.hasFocus()
      } catch {
        return true
      }
    }

    /** Distinguish the installed Electron shell from a regular browser page. */
    function detectClientKind() {
      try {
        return /Electron/i.test(String(navigator.userAgent)) ? 'desktop' : 'browser'
      } catch {
        return 'browser'
      }
    }

    function bellIcon(size = 18) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true,
      },
      h('path', {
        d: 'M6 9a6 6 0 1 1 12 0c0 4 1.5 5.5 2 6H4c.5-.5 2-2 2-6Z',
        stroke: 'currentColor', strokeWidth: 1.8, strokeLinejoin: 'round',
      }),
      h('path', {
        d: 'M10 19a2 2 0 0 0 4 0',
        stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round',
      }))
    }

    /** Navigation glyph for the Notifications settings section. */
    function SettingsSectionIcon({ size = 16 }) {
      return bellIcon(size)
    }

    function closeIcon() {
      return h('svg', {
        width: 14, height: 14, viewBox: '0 0 14 14', fill: 'none', 'aria-hidden': true,
      }, h('path', {
        d: 'M3 3l8 8M11 3l-8 8',
        stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round',
      }))
    }

    function apply(ctx) {
      const t = ctx.locale.bind(NS)
      ctx.effect(() => {
        const disposeEn = ctx.locale.register(NS, 'en', EN)
        const disposeRu = ctx.locale.register(NS, 'ru', RU)
        return () => {
          disposeEn()
          disposeRu()
        }
      }, 'action-notifications: dictionaries')

      const settingsForm = ctx.configForms.get(SETTINGS_ENTRY_ID)
      const subscribeSettings = (listener) => settingsForm.subscribe(listener)
      const getSettingsSnapshot = () => settingsForm.getSnapshot()

      function NumberSetting({ id, label, help, value, min, max, step, disabled, onSave, t: translate }) {
        const [text, setText] = React.useState(String(value))
        const [invalid, setInvalid] = React.useState(false)
        React.useEffect(() => {
          setText(String(value))
        }, [value])
        const commit = () => {
          const raw = String(text).trim()
          const parsed = raw.length === 0 ? Number.NaN : Number(raw.replace(',', '.'))
          if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
            setInvalid(true)
            return
          }
          setInvalid(false)
          void Promise.resolve().then(() => onSave(parsed)).then((accepted) => {
            if (accepted === false) setText(String(value))
          }, () => {
            setText(String(value))
          })
        }
        return h('div', { className: 'dsn-setting-row' },
          h('label', { className: 'dsn-setting-text', htmlFor: id },
            h('span', { className: 'dsn-setting-label' }, label),
            h('span', { className: 'dsn-setting-help' }, help),
            invalid
              ? h('span', { className: 'dsn-setting-invalid', role: 'alert' }, translate('settings.invalidRange'))
              : null),
          h('input', {
            id,
            className: 'dsn-number',
            type: 'number',
            min,
            max,
            step,
            value: text,
            disabled,
            onChange: (event) => {
              setText(event.target.value)
              setInvalid(false)
            },
            onBlur: commit,
            onKeyDown: (event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                event.currentTarget.blur()
              }
            },
          }))
      }

      function Switch({ id, checked, disabled, label, onChange }) {
        return h('button', {
          id,
          type: 'button',
          role: 'switch',
          'aria-checked': checked,
          'aria-label': label,
          className: 'dsn-switch',
          disabled,
          onClick: () => { onChange(!checked) },
        }, h('span', { className: 'dsn-switch-thumb' }))
      }

      function SettingsPage(props) {
        const translate = typeof props.t === 'function' ? props.t : t
        const form = React.useSyncExternalStore(subscribeSettings, getSettingsSnapshot)
        const [error, setError] = React.useState('')
        const saveSetting = (field, value) => {
          setError('')
          return Promise.resolve().then(() => settingsForm.set(field, value)).then((accepted) => {
            if (!accepted) setError(translate('settings.saveFailed'))
            return accepted
          }, () => {
            setError(translate('settings.saveFailed'))
            return false
          })
        }
        const shell = (body) => h('div', { className: 'dsn-settings' },
          h('style', null, SETTINGS_CSS),
          h('h2', { className: 'dsn-settings-title' }, translate('settings.title')),
          h('p', { className: 'dsn-settings-description' }, translate('settings.description')),
          body)
        if (form.status !== 'ready') {
          return shell(h('p', {
            className: 'dsn-settings-note',
            role: 'status',
          }, translate(form.status === 'loading' ? 'settings.loading' : 'settings.unavailable')))
        }
        const values = form.value ?? {}
        const disabled = !form.writable
        const secondsOf = (milliseconds, fallback) => {
          const numeric = Number(milliseconds)
          return Number.isFinite(numeric) ? numeric / 1000 : fallback
        }
        const toggle = (field, id, label, help) => {
          const checked = values[field] !== false
          return h('div', { className: 'dsn-setting-row' },
            h('div', { className: 'dsn-setting-text' },
              h('span', { className: 'dsn-setting-label' }, label),
              h('span', { className: 'dsn-setting-help' }, help)),
            h(Switch, {
              id,
              checked,
              disabled,
              label,
              onChange: (next) => { void saveSetting(field, next) },
            }))
        }
        return shell(h(React.Fragment, null,
          error.length > 0
            ? h('p', { className: 'dsn-settings-error', role: 'alert' }, error)
            : null,
          disabled
            ? h('p', { className: 'dsn-settings-note', role: 'status' }, translate('settings.readOnly'))
            : null,
          h('section', { className: 'dsn-settings-section' },
            h('h3', { className: 'dsn-settings-section-title' }, translate('settings.groupGeneral')),
            h('div', { className: 'dsn-settings-group' },
              toggle('enabled', 'dsn-action-enabled', translate('settings.enabled'), translate('settings.enabledHelp')),
              toggle('inApp', 'dsn-action-in-app', translate('settings.inApp'), translate('settings.inAppHelp')),
              toggle('native', 'dsn-action-native', translate('settings.native'), translate('settings.nativeHelp')),
              toggle('completion', 'dsn-action-completion', translate('settings.completion'), translate('settings.completionHelp')))),
          h('section', { className: 'dsn-settings-section' },
            h('h3', { className: 'dsn-settings-section-title' }, translate('settings.groupAdvanced')),
            h('div', { className: 'dsn-settings-group' },
              h(NumberSetting, {
                id: 'dsn-action-delay',
                label: translate('settings.delay'),
                help: translate('settings.delayHelp'),
                value: secondsOf(values.delayMs, 0.7),
                min: 0,
                max: 10,
                step: 0.1,
                disabled,
                onSave: (seconds) => saveSetting('delayMs', Math.round(seconds * 1000)),
                t: translate,
              }),
              h(NumberSetting, {
                id: 'dsn-action-toast-timeout',
                label: translate('settings.toastTimeout'),
                help: translate('settings.toastTimeoutHelp'),
                value: secondsOf(values.toastTimeoutMs, 15),
                min: 3,
                max: 120,
                step: 1,
                disabled,
                onSave: (seconds) => saveSetting('toastTimeoutMs', Math.round(seconds * 1000)),
                t: translate,
              }),
              h(NumberSetting, {
                id: 'dsn-action-native-timeout',
                label: translate('settings.nativeTimeout'),
                help: translate('settings.nativeTimeoutHelp'),
                value: secondsOf(values.nativeTimeoutMs, 20),
                min: 3,
                max: 600,
                step: 1,
                disabled,
                onSave: (seconds) => saveSetting('nativeTimeoutMs', Math.round(seconds * 1000)),
                t: translate,
              }),
              h('div', { className: 'dsn-setting-row' },
                h('label', { className: 'dsn-setting-text', htmlFor: 'dsn-action-language' },
                  h('span', { className: 'dsn-setting-label' }, translate('settings.language')),
                  h('span', { className: 'dsn-setting-help' }, translate('settings.languageHelp'))),
                h('select', {
                  id: 'dsn-action-language',
                  className: 'dsn-select',
                  value: values.language ?? 'auto',
                  disabled,
                  onChange: (event) => { void saveSetting('language', event.target.value) },
                },
                h('option', { value: 'auto' }, translate('settings.languageAuto')),
                h('option', { value: 'en' }, 'English'),
                h('option', { value: 'ru' }, 'Русский')))))))
      }

      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: SETTINGS_ENTRY_ID,
        order: 60,
        label: () => t('settings.title'),
        locale: NS,
      }, SettingsPage))
      ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
        name: 'settings.section.icon',
        id: SETTINGS_ENTRY_ID,
      }, SettingsSectionIcon))

      let toasts = []
      let snapshot = { toasts }
      const listeners = new Set()
      const toastTimers = new Map()
      const lastShown = new Map()
      const suppressed = new Set()
      const systemNotifications = new Map()

      /**
       * Close a native notification created by this renderer. Windows
       * attributes those notifications to DeepSeek Harness; no helper process
       * is involved.
       */
      const closeSystemNotification = (id) => {
        const entry = systemNotifications.get(id)
        if (entry === undefined) return
        systemNotifications.delete(id)
        if (entry.timer !== undefined) clearTimeout(entry.timer)
        try { entry.notification.close() } catch { /* The toast may already be gone. */ }
      }

      const subscribeSnapshot = (listener) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      }
      const getSnapshot = () => snapshot
      const publish = () => {
        snapshot = { toasts }
        for (const listener of [...listeners]) {
          try { listener() } catch { /* A subscriber cannot block other subscribers. */ }
        }
      }

      const rememberSuppression = (id) => {
        suppressed.add(id)
        if (suppressed.size > 1000) {
          const oldest = suppressed.values().next().value
          if (typeof oldest === 'string') suppressed.delete(oldest)
        }
      }

      const clearToastTimer = (id) => {
        const timer = toastTimers.get(id)
        if (timer !== undefined) {
          clearTimeout(timer)
          toastTimers.delete(id)
        }
      }

      const dismissToast = (id, explicit) => {
        clearToastTimer(id)
        const next = toasts.filter(toast => toast.id !== id)
        if (next.length !== toasts.length) {
          toasts = next
          publish()
        }
        if (explicit) rememberSuppression(id)
        if (explicit) closeSystemNotification(id)
      }

      const showToast = (action) => {
        if (action === null || typeof action !== 'object') return
        if (typeof action.id !== 'string' || action.id.length === 0) return
        if (typeof action.sessionId !== 'string' || action.sessionId.length === 0) return
        if (currentSessionOf(ctx.uiSession) === action.sessionId && isPresent()) return
        if (suppressed.has(action.id)) return
        if (toasts.some(toast => toast.id === action.id)) return
        const now = Date.now()
        const previous = lastShown.get(action.id) ?? 0
        if (now - previous < 1000) return
        lastShown.set(action.id, now)
        const kind = action.kind === 'approval'
          || action.kind === 'plan-review'
          || action.kind === 'finished'
          || action.kind === 'blocked'
          || action.kind === 'error'
          ? action.kind
          : 'question'
        const detail = kind === 'approval'
          ? [action.toolName, action.reason].filter(value => typeof value === 'string' && value.length > 0).join(' — ')
          : String(action.question ?? '')
        const toast = {
          id: action.id,
          kind,
          sessionId: action.sessionId,
          sessionTitle: typeof action.sessionTitle === 'string' ? action.sessionTitle : '',
          detail,
          ttlMs: clamp(action.ttlMs, 3000, 120000, 15000),
        }
        let next = [...toasts, toast]
        while (next.length > MAX_TOASTS) {
          const dropped = next.shift()
          if (dropped !== undefined) clearToastTimer(dropped.id)
        }
        toasts = next
        publish()
        const timer = setTimeout(() => {
          toastTimers.delete(toast.id)
          dismissToast(toast.id, false)
        }, toast.ttlMs)
        toastTimers.set(toast.id, timer)
      }

      const resolveAction = (id) => {
        rememberSuppression(id)
        dismissToast(id, false)
        closeSystemNotification(id)
      }

      const openToast = (id) => {
        const toast = toasts.find(candidate => candidate.id === id)
        if (toast === undefined) return
        try {
          ctx.uiWorkspace.openSession(toast.sessionId)
        } catch (error) {
          console.error('[action-notifications] could not open the session:', error)
          return
        }
        dismissToast(id, true)
      }

      const subscribeLocale = (listener) => ctx.locale.subscribe(listener)
      const getLocaleSnapshot = () => ctx.locale.getSnapshot()

      function ToastStack() {
        const state = React.useSyncExternalStore(subscribeSnapshot, getSnapshot)
        React.useSyncExternalStore(subscribeLocale, getLocaleSnapshot)
        return h(React.Fragment, null,
          h('style', null, CSS),
          h('div', {
            className: 'dsn-stack',
            'aria-live': 'polite',
            'aria-atomic': 'false',
          }, state.toasts.map((toast) => {
            const heading = t(`heading.${kindKey(toast.kind)}`)
            const sessionTitle = toast.sessionTitle || t('session.untitled')
            const label = toast.detail.length > 0
              ? `${heading}. ${sessionTitle}. ${toast.detail}`
              : `${heading}. ${sessionTitle}`
            return h('div', {
              key: toast.id,
              className: `dsn-toast dsn-toast--${toast.kind}`,
              role: 'group',
              'aria-label': label,
            },
            h('button', {
              type: 'button',
              className: 'dsn-main',
              title: t('hint.open'),
              onClick: () => openToast(toast.id),
            },
            h('span', { className: 'dsn-icon' }, bellIcon()),
            h('span', { className: 'dsn-content' },
              h('span', { className: 'dsn-heading' }, heading),
              h('span', { className: 'dsn-session', dir: 'auto' }, sessionTitle),
              toast.detail.length > 0
                ? h('span', { className: 'dsn-detail', dir: 'auto' }, toast.detail)
                : null)),
            h('button', {
              type: 'button',
              className: 'dsn-close',
              'aria-label': t('action.dismiss'),
              title: t('action.dismiss'),
              onClick: () => dismissToast(toast.id, true),
            }, closeIcon()))
          })))
      }

      ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay',
        id: 'dsh-action-notifications',
        order: 100,
      }, ToastStack))

      ctx.effect(() => {
        let stopped = false
        let socketAbort
        let retryTimer
        let retryDelay = 1000
        let presenceTimer
        let deepLinkTimer
        let presenceSending = false
        let presenceAgain = false
        const clientId = createClientId()
        const kind = detectClientKind()
        let currentSession = currentSessionOf(ctx.uiSession)
        const deepLinkSession = readDeepLink()
        let deepLinkHandled = deepLinkSession === null
        let deepLinkAttempts = 0

        function streamUrl() {
          const url = pathUrl(EVENTS_PATH)
          url.searchParams.set('clientId', clientId)
          url.searchParams.set('visible', isPresent() ? '1' : '0')
          url.searchParams.set('kind', kind)
          if (currentSession !== null) url.searchParams.set('sessionId', currentSession)
          return url
        }

        async function postPresence() {
          if (stopped) return
          if (presenceSending) {
            presenceAgain = true
            return
          }
          presenceSending = true
          try {
            do {
              presenceAgain = false
              const body = JSON.stringify({
                clientId,
                visible: isPresent(),
                kind,
                sessionId: currentSession,
              })
              try {
                await fetch(pathUrl(PRESENCE_PATH), {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  credentials: 'same-origin',
                  cache: 'no-store',
                  body,
                })
              } catch {
                /* A reconnect supplies the current presence in its query string. */
              }
            } while (presenceAgain && !stopped)
          } finally {
            presenceSending = false
          }
        }

        function handleServerEvent(type, raw) {
          let payload
          try {
            payload = JSON.parse(raw)
          } catch {
            return
          }
          if (type === 'action' && payload !== null && typeof payload === 'object') {
            showToast(payload.action)
          } else if (type === 'resolve' && payload !== null && typeof payload === 'object') {
            if (typeof payload.id === 'string') resolveAction(payload.id)
          } else if (type === 'open' && payload !== null && typeof payload === 'object') {
            if (typeof payload.sessionId === 'string' && payload.sessionId.length > 0) {
              openSessionWithRetry(payload.sessionId)
            }
          } else if (type === 'native' && payload !== null && typeof payload === 'object') {
            showSystemNotification(payload.notification)
          }
        }

        function openSessionWithRetry(sessionId, attempt = 0) {
          if (stopped) return
          try {
            ctx.uiWorkspace.openSession(sessionId)
          } catch (error) {
            if (attempt < 20) {
              setTimeout(() => { openSessionWithRetry(sessionId, attempt + 1) }, 500)
              return
            }
            console.error('[action-notifications] could not open the session from a notification:', error)
          }
        }

        function showSystemNotification(data) {
          if (stopped || data === null || typeof data !== 'object') return
          const id = typeof data.id === 'string' ? data.id : ''
          const sessionId = typeof data.sessionId === 'string' ? data.sessionId : ''
          if (id.length === 0 || sessionId.length === 0) return
          if (systemNotifications.has(id)) return
          let permission
          try {
            permission = Notification.permission
          } catch {
            return
          }
          const show = () => {
            if (stopped || systemNotifications.has(id)) return
            const title = typeof data.title === 'string' && data.title.length > 0
              ? data.title
              : t(`heading.${kindKey(data.kind)}`)
            const body = typeof data.body === 'string' ? data.body : ''
            let notification
            try {
              notification = new Notification(title, { body, tag: `dsh-action-${id}` })
            } catch (error) {
              console.error('[action-notifications] could not show a system notification:', error)
              return
            }
            const entry = { notification, timer: undefined }
            const forget = () => {
              if (systemNotifications.get(id) !== entry) return
              systemNotifications.delete(id)
              if (entry.timer !== undefined) clearTimeout(entry.timer)
            }
            systemNotifications.set(id, entry)
            entry.timer = setTimeout(forget, clamp(data.timeoutMs, 3000, 600000, 20000))
            notification.onclick = () => {
              forget()
              rememberSuppression(id)
              try { window.focus() } catch { /* The OS may still raise the app. */ }
              if (typeof data.clickCode === 'string' && data.clickCode.length > 0) {
                try {
                  void fetch(pathUrl(`action-notifications/click?code=${encodeURIComponent(data.clickCode)}`), {
                    method: 'GET',
                    credentials: 'same-origin',
                    cache: 'no-store',
                  }).catch(() => {
                    /* The local openSession below still changes the active Session. */
                  })
                } catch {
                  /* The local openSession below still changes the active Session. */
                }
              }
              openSessionWithRetry(sessionId)
            }
            notification.onclose = forget
            notification.onerror = () => {
              forget()
              console.error('[action-notifications] the system notification could not be shown')
            }
          }
          if (permission === 'granted') {
            show()
            return
          }
          if (permission === 'default' && typeof Notification.requestPermission === 'function') {
            try {
              const result = Notification.requestPermission((state) => {
                if (state === 'granted') show()
              })
              if (result !== null && typeof result?.then === 'function') {
                result.then((state) => { if (state === 'granted') show() }, () => {})
              }
            } catch {
              /* Without permission the regular in-app toast remains available. */
            }
          }
        }

        async function readStream(body) {
          const reader = body.getReader()
          const decoder = new TextDecoder()
          let buffer = ''
          let eventName = 'message'
          let dataLines = []
          const dispatch = () => {
            const type = eventName
            const lines = dataLines
            eventName = 'message'
            dataLines = []
            if (lines.length > 0) handleServerEvent(type, lines.join('\n'))
          }
          const onLine = (line) => {
            if (line === '') {
              dispatch()
              return
            }
            if (line.startsWith(':')) return
            const index = line.indexOf(':')
            const field = index === -1 ? line : line.slice(0, index)
            let value = index === -1 ? '' : line.slice(index + 1)
            if (value.startsWith(' ')) value = value.slice(1)
            if (field === 'event') eventName = value
            else if (field === 'data') dataLines.push(value)
          }
          try {
            while (true) {
              const { done, value } = await reader.read()
              if (done) break
              buffer += decoder.decode(value, { stream: true })
              let index
              while ((index = buffer.indexOf('\n')) !== -1) {
                let line = buffer.slice(0, index)
                buffer = buffer.slice(index + 1)
                if (line.endsWith('\r')) line = line.slice(0, -1)
                onLine(line)
              }
            }
            buffer += decoder.decode()
            if (buffer.endsWith('\r')) buffer = buffer.slice(0, -1)
            if (buffer.length > 0) onLine(buffer)
            dispatch()
          } finally {
            try { await reader.cancel() } catch { /* The stream is already closing. */ }
          }
        }

        async function connectStream() {
          if (stopped) return
          socketAbort = new AbortController()
          try {
            const response = await fetch(streamUrl(), {
              method: 'GET',
              headers: { accept: 'text/event-stream' },
              credentials: 'same-origin',
              cache: 'no-store',
              signal: socketAbort.signal,
            })
            if (!response.ok || response.body === null) throw new Error(`HTTP ${response.status}`)
            retryDelay = 1000
            await readStream(response.body)
          } catch {
            /* Aborts belong to cleanup; other failures reconnect below. */
          } finally {
            socketAbort = undefined
          }
          if (stopped) return
          retryTimer = setTimeout(() => {
            retryTimer = undefined
            void connectStream()
          }, retryDelay)
          retryDelay = Math.min(retryDelay * 2, 15000)
        }

        function attemptDeepLink(force) {
          if (deepLinkHandled || deepLinkSession === null || stopped) return
          if (!force && currentSession === null) return
          if (deepLinkTimer !== undefined) {
            clearTimeout(deepLinkTimer)
            deepLinkTimer = undefined
          }
          deepLinkAttempts += 1
          if (currentSession !== deepLinkSession) {
            try {
              ctx.uiWorkspace.openSession(deepLinkSession)
            } catch (error) {
              if (deepLinkAttempts >= 40) {
                console.error('[action-notifications] could not open the requested session:', error)
                deepLinkHandled = true
                clearDeepLink()
              } else {
                deepLinkTimer = setTimeout(() => {
                  deepLinkTimer = undefined
                  attemptDeepLink(true)
                }, 1000)
              }
              return
            }
          }
          deepLinkHandled = true
          clearDeepLink()
        }

        const unsubscribeCurrent = ctx.uiSession.adapter.current.subscribe(() => {
          const next = currentSessionOf(ctx.uiSession)
          if (next === currentSession) return
          currentSession = next
          if (next !== null) {
            for (const toast of [...toasts]) {
              if (toast.sessionId === next) dismissToast(toast.id, false)
            }
          }
          void postPresence()
          attemptDeepLink(false)
        })

        const onPresenceChange = () => { void postPresence() }
        document.addEventListener('visibilitychange', onPresenceChange)
        window.addEventListener('focus', onPresenceChange)
        window.addEventListener('blur', onPresenceChange)
        presenceTimer = setInterval(() => { void postPresence() }, PRESENCE_REFRESH_MS)
        attemptDeepLink(false)
        if (!deepLinkHandled) deepLinkTimer = setTimeout(() => attemptDeepLink(true), 5000)
        void connectStream()

        return () => {
          stopped = true
          if (socketAbort !== undefined) socketAbort.abort()
          if (retryTimer !== undefined) clearTimeout(retryTimer)
          if (presenceTimer !== undefined) clearInterval(presenceTimer)
          if (deepLinkTimer !== undefined) clearTimeout(deepLinkTimer)
          document.removeEventListener('visibilitychange', onPresenceChange)
          window.removeEventListener('focus', onPresenceChange)
          window.removeEventListener('blur', onPresenceChange)
          unsubscribeCurrent()
          for (const timer of toastTimers.values()) clearTimeout(timer)
          toastTimers.clear()
          for (const entry of systemNotifications.values()) {
            if (entry.timer !== undefined) clearTimeout(entry.timer)
            try { entry.notification.close() } catch { /* The toast may already be gone. */ }
          }
          systemNotifications.clear()
          toasts = []
          snapshot = { toasts }
        }
      }, 'action-notifications: presence, stream, and deep links')
    }

    return {
      inject: ['slots', 'locale', 'uiSession', 'uiWorkspace', 'configForms'],
      apply,
    }
  },
})
