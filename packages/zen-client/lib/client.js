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
      description: 'Direct/WARP/Tor egress, rotation, recovery, and keyless free providers.',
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
      autoRotate: 'Auto rotate exit IP',
      autoContinue: 'Auto continue after recovery',
      maxRotationsPerHour: 'Max rotations per hour',
      maxAttemptsPerWave: 'Max attempts per wave',
      retryDelayMs: 'Retry delay (ms)',
      identityRotation: 'Rotate session identity',
      fingerprintRotation: 'Rotate request fingerprint',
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
    }
    var zh = {
      title: 'dsh-zen 出口与免费模型',
      description: '配置 Direct/WARP/Tor 出口、轮换、恢复，以及无需密钥的免费提供商。',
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
      autoRotate: '自动轮换出口 IP',
      autoContinue: '恢复后自动继续',
      maxRotationsPerHour: '每小时最大轮换次数',
      maxAttemptsPerWave: '每轮最大尝试次数',
      retryDelayMs: '重试延迟（毫秒）',
      identityRotation: '轮换会话身份',
      fingerprintRotation: '轮换请求指纹',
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
    }

    var TEXT_FIELDS = [
      'warpEndpoints', 'warpUpstreamProxy', 'torBridges', 'warpEndpoints',
      'opencodeZenBaseUrl', 'kiloFreeBaseUrl',
    ]
    var NUMBER_FIELDS = [
      'maxRotationsPerHour', 'maxAttemptsPerWave', 'retryDelayMs',
      'streamFirstByteMs', 'streamIdleMs', 'toolWaitMs', 'catalogRefreshMinutes',
    ]
    var BOOL_FIELDS = [
      'autoReset', 'autoRotate', 'autoContinue', 'identityRotation',
      'fingerprintRotation', 'opencodeZenEnabled', 'kiloFreeEnabled',
    ]
    var FIELDS = [
      'mode', 'warpProtocol', 'warpEndpoints', 'warpUpstreamProxy', 'torBridges',
      'autoReset', 'autoRotate', 'autoContinue', 'maxRotationsPerHour',
      'maxAttemptsPerWave', 'retryDelayMs', 'identityRotation', 'fingerprintRotation',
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
      { field: 'autoRotate', kind: 'boolean' },
      { field: 'autoContinue', kind: 'boolean' },
      { field: 'maxRotationsPerHour', kind: 'number', min: 1, max: 1000 },
      { field: 'maxAttemptsPerWave', kind: 'number', min: 1, max: 20 },
      { field: 'retryDelayMs', kind: 'number', min: 0, max: 60000 },
      { field: 'identityRotation', kind: 'boolean' },
      { field: 'fingerprintRotation', kind: 'boolean' },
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
        React.createElement('p', null, t('description')),
        group('mode', ['mode'], state, props),
        group('warp', ['warpProtocol', 'warpEndpoints', 'warpUpstreamProxy'], state, props),
        group('tor', ['torBridges'], state, props),
        group('rotation', ['autoReset', 'autoRotate', 'autoContinue', 'maxRotationsPerHour', 'maxAttemptsPerWave', 'retryDelayMs', 'identityRotation', 'fingerprintRotation'], state, props),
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
