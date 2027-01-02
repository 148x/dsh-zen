window.__ModuleLoader__.load({
  id: 'dsh-zen-client',
  factory: function (require) {
    var module = { exports: {} }
    var exports = module.exports
    var React = require('react')
    var UI = require('@deepseek-ai/dsh-client-ui-primitives')

    var NS = 'dsh-zen-settings'
    var CONFIG_NS = 'zen-egress'
    var RESET_LABEL = { en: 'Reset', zh: '恢复默认' }

    var en = {
      title: 'dsh-zen Egress & Free Models',
      description: 'Direct/WARP/Tor egress, rotation, recovery, and managed free providers.',
      mode: 'Egress mode',
      modeHint: 'Direct uses the normal DSH connection. WARP and Tor are app-scoped to managed provider traffic.',
      warp: 'WARP',
      tor: 'Tor',
      rotation: 'Rotation & recovery',
      timeouts: 'Timeouts',
      providers: 'Free providers',
      endpoints: 'Endpoints & catalog',
      mode_direct: 'Direct',
      mode_warp: 'WARP',
      mode_tor: 'Tor',
      warpProtocol: 'WARP protocol',
      warpProtocol_masque: 'MASQUE',
      warpProtocol_wireguard: 'WireGuard',
      warpEndpoints: 'WARP endpoints (one per line)',
      warpEndpointsHint: 'Optional pinned WARP endpoints. Empty uses managed defaults.',
      warpUpstreamProxy: 'WARP upstream proxy',
      warpUpstreamProxyHint: 'Optional upstream proxy used only for WARP registration.',
      torBridges: 'Tor bridges (one per line)',
      torBridgesHint: 'Optional bridge lines or pluggable-transport bridge entries.',
      autoReset: 'Auto reset on free limit',
      autoSwitch: 'Auto-switch from Direct on free limit',
      autoSwitchHint: 'When Direct mode hits an OpenCode free limit, try WARP then Tor and save the working mode.',
      autoRotate: 'Auto rotate exit IP',
      autoContinue: 'Auto continue after recovery',
      maxRotationsPerHour: 'Max rotations per hour',
      maxAttemptsPerWave: 'Max attempts per wave',
      retryDelayMs: 'Retry delay (ms)',
      fallbackAfterLimits: 'Fallback after consecutive limits',
      fallbackAfterLimitsHint: 'Consecutive free-limit failures per session before trying the next lane in the fallback chain.',
      fallbackChain: 'Fallback chain',
      fallbackChainHint: 'Ordered native lanes for failover (warp, tor; direct only if listed).',
      identityRotation: 'Rotate session identity',
      fingerprintRotation: 'Rotate request fingerprint',
      rotatePoolCheck: 'Verify rotated exit against free pool',
      rotatePoolCheckHint: 'Probe the exact free-pool request after rotation; only working exits count.',
      impersonateTls: 'TLS impersonation transport',
      impersonateTlsHint: 'Use pinned Bun or curl-impersonate transport for managed provider requests.',
      transport: 'Transport & TLS',
      streamFirstByteMs: 'First byte timeout (ms)',
      streamIdleMs: 'Stream idle timeout (ms)',
      toolWaitMs: 'Tool wait timeout (ms)',
      opencodeZenEnabled: 'Enable OpenCode Zen free models',
      kiloFreeEnabled: 'Enable Kilo Free',
      opencodeZenBaseUrl: 'OpenCode Zen base URL',
      kiloFreeBaseUrl: 'Kilo Free base URL',
      catalogRefreshMinutes: 'Catalog refresh (minutes)',
      overridden: 'Overridden',
      invalid: 'Invalid value',
      reset: 'Reset',
      readOnly: 'This deployment stores settings read-only.',
      unavailable: 'This plugin is not loaded, so it cannot be configured right now.',
      save: 'Save',
      saving: 'Saving…',
      saveFailed: 'The deployment did not accept these values; they were left for you to correct.',
      statusTitle: 'Live egress status',
      statusDescription: 'Live tunnel state, active technique, exit IP, and quick actions. Updates every 2 seconds.',
      statusLoading: 'Loading egress status…',
      statusUnavailable: 'Live status unavailable',
      statusMode: 'Mode',
      statusPhase: 'Phase',
      statusTechnique: 'Active technique',
      statusExitIp: 'Exit IP',
      statusUnverified: 'Unverified',
      statusExitHealth: 'Exit health',
      exitHealth_ok: 'Healthy',
      exitHealth_limited: 'Limited',
      exitHealth_unknown: 'Unknown',
      statusFallback: 'Fallback chain',
      statusAutoSwitch: 'Auto-switch',
      statusReadiness: 'Readiness',
      statusReady: 'Ready',
      statusNotReady: 'Not ready',
      statusInstalling: 'Installing',
      statusError: 'Error',
      statusFixes: 'Needs attention',
      statusActions: 'Actions',
      statusRotate: 'Rotate exit IP',
      statusProbe: 'Verify exit IP',
      statusRetry: 'Retry tunnel',
      statusResetUsage: 'Reset usage counters',
      statusAutoSwitchOn: 'Turn auto-switch on',
      statusAutoSwitchOff: 'Turn auto-switch off',
      statusOn: 'On',
      statusOff: 'Off',
      statusBusy: 'Working…',
      statusDone: 'Done.',
    }
    var zh = {
      title: 'dsh-zen 出口与免费模型',
      description: '配置 Direct/WARP/Tor 出口、轮换、恢复，以及受管的免费提供商。',
      mode: '出口模式',
      modeHint: 'Direct 使用 DSH 的正常连接。WARP 和 Tor 仅作用于受管提供商的流量。',
      warp: 'WARP',
      tor: 'Tor',
      rotation: '轮换与恢复',
      timeouts: '超时',
      providers: '免费提供商',
      endpoints: '端点与目录',
      mode_direct: 'Direct',
      mode_warp: 'WARP',
      mode_tor: 'Tor',
      warpProtocol: 'WARP 协议',
      warpProtocol_masque: 'MASQUE',
      warpProtocol_wireguard: 'WireGuard',
      warpEndpoints: 'WARP 端点（每行一个）',
      warpEndpointsHint: '可选固定 WARP 端点；留空使用托管默认值。',
      warpUpstreamProxy: 'WARP 上游代理',
      warpUpstreamProxyHint: '可选上游代理，只用于 WARP 注册。',
      torBridges: 'Tor 网桥（每行一个）',
      torBridgesHint: '可选网桥行或可插拔传输网桥条目。',
      autoReset: '达到免费额度限制时自动重置',
      autoSwitch: 'Direct 达到免费限制时自动切换',
      autoSwitchHint: 'Direct 模式遇到 OpenCode 免费额度限制时，依次尝试 WARP 和 Tor，并保存可用的模式。',
      autoRotate: '自动轮换出口 IP',
      autoContinue: '恢复后自动继续',
      maxRotationsPerHour: '每小时最大轮换次数',
      maxAttemptsPerWave: '每轮最大尝试次数',
      retryDelayMs: '重试延迟（毫秒）',
      fallbackAfterLimits: '连续受限后切换回退线路',
      fallbackAfterLimitsHint: '每个会话连续遇到免费额度限制多少次后尝试回退链中的下一条线路。',
      fallbackChain: '回退链',
      fallbackChainHint: '按顺序排列的原生回退线路（warp、tor；仅当明确列出时才使用 direct）。',
      identityRotation: '轮换会话身份',
      fingerprintRotation: '轮换请求指纹',
      rotatePoolCheck: '轮换后验证免费池可用性',
      rotatePoolCheckHint: '轮换后发送精确的免费池探测请求，只接受可用的出口。',
      impersonateTls: 'TLS 指纹模拟传输',
      impersonateTlsHint: '对受管提供商请求使用固定的 Bun 或 curl-impersonate 传输。',
      transport: '传输与 TLS',
      streamFirstByteMs: '首字节超时（毫秒）',
      streamIdleMs: '流空闲超时（毫秒）',
      toolWaitMs: '工具等待超时（毫秒）',
      opencodeZenEnabled: '启用 OpenCode Zen 免费模型',
      kiloFreeEnabled: '启用 Kilo Free',
      opencodeZenBaseUrl: 'OpenCode Zen 基础 URL',
      kiloFreeBaseUrl: 'Kilo Free 基础 URL',
      catalogRefreshMinutes: '目录刷新（分钟）',
      overridden: '已覆盖',
      invalid: '无效值',
      reset: '恢复默认',
      readOnly: '本部署的设置为只读。',
      unavailable: '该插件当前未加载，暂时无法配置。',
      save: '保存',
      saving: '保存中…',
      saveFailed: '本部署没有接受这些值，已保留供你修改。',
      statusTitle: '实时出口状态',
      statusDescription: '实时显示隧道状态、当前技术、出口 IP 与快捷操作，每 2 秒刷新。',
      statusLoading: '正在加载出口状态…',
      statusUnavailable: '无法获取实时状态',
      statusMode: '模式',
      statusPhase: '阶段',
      statusTechnique: '当前技术',
      statusExitIp: '出口 IP',
      statusUnverified: '未验证',
      statusExitHealth: '出口健康',
      exitHealth_ok: '正常',
      exitHealth_limited: '受限',
      exitHealth_unknown: '未知',
      statusFallback: '回退链',
      statusAutoSwitch: '自动切换',
      statusReadiness: '就绪状态',
      statusReady: '就绪',
      statusNotReady: '未就绪',
      statusInstalling: '安装中',
      statusError: '错误',
      statusFixes: '需要处理',
      statusActions: '操作',
      statusRotate: '轮换出口 IP',
      statusProbe: '验证出口 IP',
      statusRetry: '重试隧道',
      statusResetUsage: '重置用量计数',
      statusAutoSwitchOn: '开启自动切换',
      statusAutoSwitchOff: '关闭自动切换',
      statusOn: '开',
      statusOff: '关',
      statusBusy: '处理中…',
      statusDone: '完成。',
    }

    var TEXT_FIELDS = [
      'warpEndpoints', 'warpUpstreamProxy', 'torBridges', 'warpEndpoints',
      'opencodeZenBaseUrl', 'kiloFreeBaseUrl',
    ]
    var NUMBER_FIELDS = [
      'maxRotationsPerHour', 'maxAttemptsPerWave', 'retryDelayMs', 'fallbackAfterLimits',
      'streamFirstByteMs', 'streamIdleMs', 'toolWaitMs', 'catalogRefreshMinutes',
    ]
    var BOOL_FIELDS = [
      'autoReset', 'autoSwitch', 'autoRotate', 'autoContinue', 'identityRotation',
      'fingerprintRotation', 'rotatePoolCheck', 'impersonateTls',
      'opencodeZenEnabled', 'kiloFreeEnabled',
    ]
    var FIELDS = [
      'mode', 'warpProtocol', 'warpEndpoints', 'warpUpstreamProxy', 'torBridges',
      'autoReset', 'autoSwitch', 'autoRotate', 'autoContinue', 'maxRotationsPerHour',
      'maxAttemptsPerWave', 'retryDelayMs', 'fallbackAfterLimits', 'fallbackChain',
      'identityRotation', 'fingerprintRotation', 'rotatePoolCheck', 'impersonateTls',
      'streamFirstByteMs', 'streamIdleMs', 'toolWaitMs', 'opencodeZenEnabled',
      'kiloFreeEnabled', 'opencodeZenBaseUrl', 'kiloFreeBaseUrl', 'catalogRefreshMinutes',
    ]
    var SCHEMA = [
      { field: 'mode', kind: 'enum', values: ['direct', 'warp', 'tor'] },
      { field: 'warpProtocol', kind: 'enum', values: ['masque', 'wireguard'] },
      { field: 'warpEndpoints', kind: 'array' },
      { field: 'warpUpstreamProxy', kind: 'string' },
      { field: 'torBridges', kind: 'array' },
      { field: 'autoReset', kind: 'boolean' },
      { field: 'autoSwitch', kind: 'boolean' },
      { field: 'autoRotate', kind: 'boolean' },
      { field: 'autoContinue', kind: 'boolean' },
      { field: 'maxRotationsPerHour', kind: 'number', min: 1, max: 1000 },
      { field: 'maxAttemptsPerWave', kind: 'number', min: 1, max: 20 },
      { field: 'retryDelayMs', kind: 'number', min: 0, max: 60000 },
      { field: 'fallbackAfterLimits', kind: 'number', min: 1, max: 100 },
      { field: 'fallbackChain', kind: 'array' },
      { field: 'identityRotation', kind: 'boolean' },
      { field: 'fingerprintRotation', kind: 'boolean' },
      { field: 'rotatePoolCheck', kind: 'boolean' },
      { field: 'impersonateTls', kind: 'boolean' },
      { field: 'streamFirstByteMs', kind: 'number', min: 1000, max: 600000 },
      { field: 'streamIdleMs', kind: 'number', min: 1000, max: 600000 },
      { field: 'toolWaitMs', kind: 'number', min: 1000, max: 600000 },
      { field: 'opencodeZenEnabled', kind: 'boolean' },
      { field: 'kiloFreeEnabled', kind: 'boolean' },
      { field: 'opencodeZenBaseUrl', kind: 'string' },
      { field: 'kiloFreeBaseUrl', kind: 'string' },
      { field: 'catalogRefreshMinutes', kind: 'number', min: 1, max: 1440 },
    ]

    function formatValue(kind, value) {
      if (kind === 'array') {
        if (!Array.isArray(value)) return ''
        return value.map(function (item) { return String(item) }).join('\n')
      }
      if (kind === 'boolean') return value === true ? 'true' : value === false ? 'false' : ''
      if (value === undefined || value === null) return ''
      return String(value)
    }

    function parseArray(text) {
      var trimmed = text.trim()
      if (trimmed === '') return { kind: 'clear' }
      if (trimmed.charAt(0) === '[') {
        try {
          var parsed = JSON.parse(trimmed)
          if (Array.isArray(parsed) && parsed.every(function (item) { return typeof item === 'string' })) {
            return { kind: 'set', value: parsed }
          }
          return undefined
        } catch (error) { return undefined }
      }
      return {
        kind: 'set',
        value: trimmed.split(/[\n,]+/).map(function (item) { return item.trim() }).filter(function (item) { return item.length > 0 }),
      }
    }

    function specFor(entry) {
      return {
        field: entry.field,
        format: function (value) { return formatValue(entry.kind, value) },
        parse: function (text) {
          var trimmed = text.trim()
          if (entry.kind === 'boolean') {
            if (trimmed === '') return { kind: 'clear' }
            if (trimmed === 'true') return { kind: 'set', value: true }
            if (trimmed === 'false') return { kind: 'set', value: false }
            return undefined
          }
          if (entry.kind === 'enum') {
            if (trimmed === '') return { kind: 'clear' }
            return entry.values.indexOf(trimmed) >= 0 ? { kind: 'set', value: trimmed } : undefined
          }
          if (entry.kind === 'array') return parseArray(text)
          if (entry.kind === 'number') {
            if (trimmed === '') return { kind: 'clear' }
            var number = Number(trimmed)
            if (!Number.isFinite(number)) return undefined
            if (entry.min !== undefined && number < entry.min) return undefined
            if (entry.max !== undefined && number > entry.max) return undefined
            return { kind: 'set', value: number }
          }
          if (trimmed === '') return { kind: 'clear' }
          return { kind: 'set', value: trimmed }
        },
      }
    }

    function controllerFor(scope) {
      var model = new UI.SettingsFormModel(scope, SCHEMA.map(specFor))
      var store = model.bind(function () {
        var values = {}
        for (var i = 0; i < FIELDS.length; i++) {
          values[FIELDS[i]] = model.field(FIELDS[i])
        }
        var shell = model.shell()
        return {
          available: shell.available,
          writable: shell.writable,
          dirty: shell.dirty,
          invalid: shell.invalid,
          saving: shell.saving,
          failed: shell.failed,
          values: values,
        }
      })
      return {
        store: store,
        inject: function () {
          var actions = model.actions()
          return {
            hooks: { zenSettings: store },
            edit: actions.edit,
            resetField: actions.resetField,
            save: actions.save,
            discard: actions.discard,
          }
        },
        dispose: function () { model.dispose() },
      }
    }

    var LABELS = {
      unavailable: 'unavailable', readOnly: 'readOnly', saveFailed: 'saveFailed', save: 'save', saving: 'saving',
    }

    function formLabels(t) {
      return {
        unavailable: t(LABELS.unavailable),
        readOnly: t(LABELS.readOnly),
        saveFailed: t(LABELS.saveFailed),
        save: t(LABELS.save),
        saving: t(LABELS.saving),
      }
    }

    function fieldHintKey(field) {
      if (field === 'mode') return 'modeHint'
      if (field === 'warpEndpoints') return 'warpEndpointsHint'
      if (field === 'warpUpstreamProxy') return 'warpUpstreamProxyHint'
      if (field === 'torBridges') return 'torBridgesHint'
      if (field === 'autoSwitch') return 'autoSwitchHint'
      if (field === 'fallbackAfterLimits') return 'fallbackAfterLimitsHint'
      if (field === 'fallbackChain') return 'fallbackChainHint'
      if (field === 'rotatePoolCheck') return 'rotatePoolCheckHint'
      if (field === 'impersonateTls') return 'impersonateTlsHint'
      return undefined
    }

    function renderReset(t, fieldState, disabled, resetField, field) {
      if (!fieldState.overridden) return null
      return React.createElement('button', {
        type: 'button',
        disabled: disabled,
        onClick: function () { resetField(field) },
        style: { marginLeft: '8px', fontSize: '12px' },
      }, t('reset'))
    }

    function renderField(entry, state, props) {
      var field = entry.field
      var t = props.t
      var fieldState = state.values[field]
      var disabled = !state.writable || state.saving
      var hintKey = fieldHintKey(field)
      var label = t(field)
      var hint = hintKey ? t(hintKey) : ''
      if (entry.kind === 'boolean') {
        var checked = fieldState.text === 'true'
        return React.createElement('div', { key: field, style: { padding: '8px 0' } },
          React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
            React.createElement(UI.Switch, {
              checked: checked,
              label: label,
              disabled: disabled,
              onChange: function (next) { props.edit(field, next ? 'true' : 'false') },
            }),
            React.createElement('span', null, label),
            fieldState.overridden ? React.createElement('span', { style: { fontSize: '12px', opacity: 0.7 } }, t('overridden')) : null,
            renderReset(t, fieldState, disabled, props.resetField, field)
          ),
          hint ? React.createElement('div', { style: { fontSize: '12px', opacity: 0.7, marginTop: '4px' } }, hint) : null
        )
      }
      if (entry.kind === 'enum') {
        var selected = fieldState.text
        if (entry.values.indexOf(selected) < 0) selected = fieldState.invalid ? '' : selected
        return React.createElement('div', { key: field, style: { padding: '8px 0' } },
          React.createElement('div', { style: { marginBottom: '4px' } }, label),
          React.createElement(UI.SegmentedControl, {
            id: 'dsh-zen-' + field,
            value: selected,
            options: entry.values.map(function (value) {
              return { value: value, label: t(field + '_' + value) }
            }),
            label: label,
            disabled: disabled,
            onChange: function (next) { props.edit(field, next) },
          }),
          fieldState.invalid ? React.createElement('div', { role: 'alert', style: { color: 'var(--dsw-alias-danger, #d33)', fontSize: '12px' } }, t('invalid')) : null,
          fieldState.overridden ? React.createElement('span', { style: { fontSize: '12px', opacity: 0.7 } }, t('overridden')) : null,
          renderReset(t, fieldState, disabled, props.resetField, field)
        )
      }
      return React.createElement(UI.SettingsValueField, {
        key: field,
        id: 'dsh-zen-' + field,
        label: label,
        hint: hint,
        overriddenLabel: t('overridden'),
        resetLabel: t('reset'),
        invalidLabel: t('invalid'),
        numeric: entry.kind === 'number',
        placeholder: entry.kind === 'array' ? 'one item per line' : '',
        disabled: disabled,
        text: fieldState.text,
        overridden: fieldState.overridden,
        invalid: fieldState.invalid,
        onEdit: function (text) { props.edit(field, text) },
        onReset: function () { props.resetField(field) },
      })
    }

    function group(titleKey, fieldNames, state, props) {
      var t = props.t
      var rows = []
      for (var i = 0; i < fieldNames.length; i++) {
        var name = fieldNames[i]
        var entry = null
        for (var j = 0; j < SCHEMA.length; j++) if (SCHEMA[j].field === name) { entry = SCHEMA[j]; break }
        if (entry !== null) rows.push(renderField(entry, state, props))
      }
      return React.createElement('section', { key: titleKey, style: { marginBottom: '14px' } },
        React.createElement('h3', { style: { margin: '8px 0 4px' } }, t(titleKey)),
        rows
      )
    }

    function ZenStatusPanel(props) {
      var t = props.t
      var statusState = React.useState(null)
      var status = statusState[0]
      var setStatus = statusState[1]
      var errorState = React.useState('')
      var error = errorState[0]
      var setError = errorState[1]
      var busyState = React.useState('')
      var busy = busyState[0]
      var setBusy = busyState[1]
      var noticeState = React.useState('')
      var notice = noticeState[0]
      var setNotice = noticeState[1]
      var actionErrorState = React.useState('')
      var actionError = actionErrorState[0]
      var setActionError = actionErrorState[1]
      var reloadRef = React.useRef(null)
      var mountedRef = React.useRef(true)

      React.useEffect(function () {
        mountedRef.current = true
        var alive = true
        var loading = false
        var controller = new AbortController()
        function load() {
          if (loading || !alive) return
          loading = true
          fetch('/api/zen/status', {
            method: 'GET',
            headers: { accept: 'application/json' },
            credentials: 'same-origin',
            signal: controller.signal,
          }).then(function (response) {
            return response.json().catch(function () { return null }).then(function (payload) {
              return { response: response, payload: payload }
            })
          }).then(function (result) {
            if (!alive) return
            var payload = result.payload
            if (!result.response.ok || !payload || payload.ok === false) {
              throw new Error((payload && (payload.error || payload.message)) || ('HTTP ' + result.response.status))
            }
            setStatus(payload)
            setError('')
          }).catch(function (err) {
            if (!alive || (err && err.name === 'AbortError')) return
            setError(err && err.message ? err.message : String(err))
          }).finally(function () {
            loading = false
          })
        }
        reloadRef.current = load
        load()
        var timer = setInterval(load, 2000)
        return function () {
          alive = false
          mountedRef.current = false
          clearInterval(timer)
          controller.abort()
          if (reloadRef.current === load) reloadRef.current = null
        }
      }, [])

      function act(action, extra) {
        if (busy) return
        setBusy(action)
        setActionError('')
        setNotice('')
        var body = { action: action }
        if (extra) {
          for (var key in extra) {
            if (Object.prototype.hasOwnProperty.call(extra, key)) body[key] = extra[key]
          }
        }
        fetch('/api/zen/action', {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify(body),
        }).then(function (response) {
          return response.json().catch(function () { return null }).then(function (payload) {
            return { response: response, payload: payload }
          })
        }).then(function (result) {
          if (!mountedRef.current) return
          var payload = result.payload
          if (payload && typeof payload === 'object' && payload.mode && payload.phase && payload.readiness && payload.snapshot) {
            setStatus(payload)
          }
          if (!result.response.ok || !payload || payload.ok === false) {
            throw new Error((payload && (payload.error || payload.message)) || ('HTTP ' + result.response.status))
          }
          setNotice(payload.message || t('statusDone'))
          if (reloadRef.current) reloadRef.current()
        }).catch(function (err) {
          if (!mountedRef.current) return
          setActionError(err && err.message ? err.message : String(err))
        }).finally(function () {
          if (mountedRef.current) setBusy('')
        })
      }

      function row(label, value) {
        return React.createElement('div', { key: label, style: { display: 'flex', gap: '8px', fontSize: '13px', padding: '2px 0' } },
          React.createElement('span', { style: { minWidth: '130px', opacity: 0.7 } }, label),
          React.createElement('span', { style: { wordBreak: 'break-word' } }, value)
        )
      }

      var cardStyle = {
        border: '1px solid var(--dsw-alias-border, rgba(127, 127, 127, 0.28))',
        borderRadius: '8px',
        padding: '12px',
        marginBottom: '14px',
      }
      var buttonStyle = {
        padding: '4px 10px',
        border: '1px solid var(--dsw-alias-border, rgba(127, 127, 127, 0.35))',
        borderRadius: '6px',
        background: 'transparent',
        color: 'inherit',
        cursor: 'pointer',
        fontSize: '12px',
      }
      var mutedStyle = { opacity: 0.75, fontSize: '12px' }
      var dangerStyle = { color: 'var(--dsw-alias-danger, #d33)', fontSize: '12px', marginTop: '6px' }
      var content
      if (!status) {
        content = React.createElement('div', { style: { fontSize: '13px' } },
          error ? t('statusUnavailable') + ': ' + error : t('statusLoading'))
      } else {
        var fixes = status.readiness && Array.isArray(status.readiness.items)
          ? status.readiness.items.filter(function (item) { return item && item.ok === false })
          : []
        var canRotate = status.mode !== 'direct' && (status.phase === 'ready' || status.phase === 'active')
        var canRetry = status.mode !== 'direct' && (status.phase === 'failed' || status.retryable === true)
        var disabled = busy !== ''
        content = React.createElement('div', null,
          row(t('statusMode'), t('mode_' + status.mode) + ' (' + status.phase + ')'),
          row(t('statusTechnique'), status.technique || '—'),
          row(t('statusExitIp'), status.exitIp || t('statusUnverified')),
          row(t('statusExitHealth'), status.exitHealth ? t('exitHealth_' + status.exitHealth) : t('exitHealth_unknown')),
          row(t('statusFallback'), Array.isArray(status.fallbackChain) && status.fallbackChain.length > 0
            ? status.fallbackChain.join(' -> ') + ' (' + (status.fallbackAfterLimits || '?') + ')'
            : '—'),
          row(t('statusAutoSwitch'), status.autoSwitch ? t('statusOn') : t('statusOff')),
          row(t('statusReadiness'), status.readiness && status.readiness.ready ? t('statusReady') : t('statusNotReady')),
          status.installing ? row(t('statusInstalling'), (status.installing.name || status.installing.id || '') + (status.installing.version ? ' ' + status.installing.version : '')) : null,
          status.error ? row(t('statusError'), status.error) : null,
          fixes.length > 0 ? React.createElement('div', { style: { marginTop: '6px' } },
            React.createElement('div', { style: mutedStyle }, t('statusFixes')),
            fixes.map(function (item) {
              return React.createElement('div', { key: item.id, style: { fontSize: '12px', marginTop: '2px' } },
                item.label + ': ' + item.detail + (item.hint ? ' — ' + item.hint : ''))
            })
          ) : null,
          React.createElement('div', { style: { marginTop: '10px' } },
            React.createElement('div', { style: mutedStyle }, t('statusActions')),
            React.createElement('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px', marginTop: '4px' } },
              ['direct', 'warp', 'tor'].map(function (mode) {
                var style = status.mode === mode
                  ? Object.assign({}, buttonStyle, { fontWeight: 600, background: 'var(--dsw-alias-bg-hover, rgba(127, 127, 127, 0.12))' })
                  : buttonStyle
                return React.createElement('button', {
                  key: 'mode-' + mode,
                  type: 'button',
                  disabled: disabled,
                  onClick: function () { act('mode', { mode: mode }) },
                  style: style,
                }, t('mode_' + mode))
              })
            ),
            React.createElement('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px', marginTop: '6px' } },
              React.createElement('button', {
                type: 'button',
                disabled: disabled || !canRotate,
                onClick: function () { act('rotate') },
                style: buttonStyle,
              }, busy === 'rotate' ? t('statusBusy') : t('statusRotate')),
              React.createElement('button', {
                type: 'button',
                disabled: disabled,
                onClick: function () { act('probe') },
                style: buttonStyle,
              }, busy === 'probe' ? t('statusBusy') : t('statusProbe')),
              canRetry ? React.createElement('button', {
                type: 'button',
                disabled: disabled,
                onClick: function () { act('retry') },
                style: buttonStyle,
              }, busy === 'retry' ? t('statusBusy') : t('statusRetry')) : null,
              React.createElement('button', {
                type: 'button',
                disabled: disabled,
                onClick: function () { act('autoswitch', { enabled: !status.autoSwitch }) },
                style: buttonStyle,
              }, busy === 'autoswitch' ? t('statusBusy') : (status.autoSwitch ? t('statusAutoSwitchOff') : t('statusAutoSwitchOn'))),
              React.createElement('button', {
                type: 'button',
                disabled: disabled,
                onClick: function () { act('reset-usage') },
                style: buttonStyle,
              }, busy === 'reset-usage' ? t('statusBusy') : t('statusResetUsage'))
            )
          ),
          actionError ? React.createElement('div', { role: 'alert', style: dangerStyle }, actionError) : null,
          notice ? React.createElement('div', { role: 'status', style: Object.assign({}, mutedStyle, { marginTop: '6px' }) }, notice) : null,
          error ? React.createElement('div', { style: dangerStyle }, t('statusUnavailable') + ': ' + error) : null
        )
      }

      return React.createElement('section', { style: cardStyle },
        React.createElement('h3', { style: { margin: '0 0 4px' } }, t('statusTitle')),
        React.createElement('p', { style: { margin: '0 0 8px', fontSize: '12px', opacity: 0.75 } }, t('statusDescription')),
        content
      )
    }

    function ZenSettingsPage(props) {
      var t = props.t
      var state = props.useZenSettings(function (snapshot) { return snapshot })
      return React.createElement(UI.SettingsForm, {
        labels: formLabels(t),
        state: state,
        onSave: props.save,
        onDiscard: props.discard,
        flushStart: true,
      },
        React.createElement(ZenStatusPanel, { t: t }),
        React.createElement('p', null, t('description')),
        group('mode', ['mode'], state, props),
        group('warp', ['warpProtocol', 'warpEndpoints', 'warpUpstreamProxy'], state, props),
        group('tor', ['torBridges'], state, props),
        group('rotation', ['autoReset', 'autoSwitch', 'autoRotate', 'autoContinue', 'maxRotationsPerHour', 'maxAttemptsPerWave', 'retryDelayMs', 'fallbackAfterLimits', 'fallbackChain', 'identityRotation', 'fingerprintRotation', 'rotatePoolCheck'], state, props),
        group('transport', ['impersonateTls'], state, props),
        group('timeouts', ['streamFirstByteMs', 'streamIdleMs', 'toolWaitMs'], state, props),
        group('providers', ['opencodeZenEnabled', 'kiloFreeEnabled'], state, props),
        group('endpoints', ['opencodeZenBaseUrl', 'kiloFreeBaseUrl', 'catalogRefreshMinutes'], state, props)
      )
    }

    var inject = ['slots', 'locale', 'configForms']

    function apply(ctx) {
      ctx.effect(function () {
        return ctx.locale.register(NS, { en: en, zh: zh })
      }, 'dsh-zen: locale dictionaries')
      var t = ctx.locale.bind(NS)
      var controller = controllerFor(ctx.configForms.get(CONFIG_NS))
      ctx.effect(function () { return function () { controller.dispose() } }, 'dsh-zen: settings form subscription')
      ctx.effect(function () {
        return ctx.configForms.whileServed([CONFIG_NS], function () {
          return ctx.slots.inject('settings.section', function () {
            return ctx.slots.register({
              name: 'settings.section',
              id: 'dsh-zen',
              order: 40,
              label: function () { return t('title') },
              locale: NS,
              inject: function () { return controller.inject() },
            }, ZenSettingsPage)
          })
        })
      }, 'dsh-zen: settings section')
      ctx.effect(function () {
        return ctx.on('command/executed', function (_sessionId, name, result) {
          if (name !== 'larp' || result === null || result === undefined || result.kind !== 'success') return
          var navigation = ctx.get('settingsNavigation')
          if (navigation !== undefined && navigation !== null) {
            navigation.open({ section: 'dsh-zen' })
          }
        })
      }, 'dsh-zen: /larp navigation')
    }

    module.exports = { name: 'zen-client', inject: inject, apply: apply }
    return module.exports
  },
})
