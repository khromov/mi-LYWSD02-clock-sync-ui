<script>
  import { onMount } from 'svelte'
  import {
    CELSIUS,
    ClockTimeoutError,
    FAHRENHEIT,
    getRememberedClocks,
    isBluetoothSupported,
    readStatus,
    requestClock,
    writeTime,
    writeUnit,
  } from './lib/lywsd02.js'
  import Icon from './lib/Icon.svelte'
  import { defaultLocale, getPreferredLocale, getTranslator, locales, savePreferredLocale } from './lib/i18n.js'
  import { loadClocks, saveClocks } from './lib/savedClocks.js'
  import { formatOffset, getLocalTimeZone, getOffsetMinutes, groupTimeZones } from './lib/timezones.js'

  // The page is prerendered at build time, so anything that depends on the visitor's browser
  // (Bluetooth support, time zone, current time, saved clocks) starts out neutral and is filled
  // in on mount. That keeps the first client render identical to the prerendered HTML.
  let locale = $state(defaultLocale)
  const t = $derived(getTranslator(locale))
  let supported = $state(true)
  let localTimeZone = $state(null)
  let timeZoneGroups = $state([])
  let clocks = $state([])
  let loaded = $state(false)
  let useLocalZone = $state(true)
  let chosenZone = $state(null)
  let unit = $state(CELSIUS)
  let busy = $state(false)
  let connecting = $state(false)
  let logs = $state([])
  let now = $state(null)

  const selectedClocks = $derived(clocks.filter((clock) => clock.selected && clock.device))
  const hasDisconnected = $derived(clocks.some((clock) => !clock.device))
  const timeZone = $derived(useLocalZone ? localTimeZone : chosenZone)
  const offsetMinutes = $derived(timeZone && now ? getOffsetMinutes(timeZone, now) : 0)
  const clockTime = $derived.by(() => {
    if (!now) return '--:--'
    const shifted = new Date(now.getTime() + offsetMinutes * 60 * 1000)
    return `${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}`
  })

  onMount(async () => {
    locale = getPreferredLocale()
    supported = isBluetoothSupported()
    localTimeZone = chosenZone = getLocalTimeZone()
    timeZoneGroups = groupTimeZones([localTimeZone])
    now = new Date()
    // Saved clocks start disconnected: the browser has to hand out the Bluetooth device again.
    clocks = loadClocks().map((saved) => ({ ...saved, device: null, selected: true, status: null }))
    loaded = true

    for (const device of await getRememberedClocks()) {
      const clock = clocks.find((c) => c.deviceId === device.id)
      if (clock) clock.device = device
    }
    const remembered = clocks.filter((clock) => clock.device)
    if (remembered.length > 0) {
      await runOn(remembered, 'reconnecting', refresh)
    }
  })

  // Wait for the saved list to load, or the initial empty list would overwrite it.
  $effect(() => {
    if (loaded) saveClocks(clocks)
  })

  $effect(() => {
    const timer = setInterval(() => (now = new Date()), 1000)
    return () => clearInterval(timer)
  })

  $effect(() => {
    document.documentElement.lang = locale
  })

  function changeLocale(event) {
    locale = event.currentTarget.value
    savePreferredLocale(locale)
  }

  /** Keeps the activity log scrolled to the newest entry. */
  function followLog(el) {
    logs.length
    el.scrollTo({ top: el.scrollHeight })
  }

  function pad(n) {
    return String(n).padStart(2, '0')
  }

  function log(message, clock) {
    const entry = { ...message, timestamp: Date.now() }
    if (clock) entry.clock = { number: clock.number, nickname: clock.nickname }
    console.log(formatMessage(entry))
    logs.push(entry)
  }

  function formatMessage({ key, values, at, clock }) {
    const message = t(key, at === undefined ? values : { time: formatWhen(at) })
    return clock ? t('activity_message', { name: clockName(clock), message }) : message
  }

  function errorMessage(error) {
    return error instanceof ClockTimeoutError
      ? { key: error.messageKey }
      : { key: 'bluetooth_error', values: { detail: error?.message || String(error) } }
  }

  function clockName(clock) {
    return clock.nickname?.trim() || t('clock_name', { number: clock.number })
  }

  function formatTemperature(celsius, clockUnit) {
    return clockUnit === FAHRENHEIT ? `${((celsius * 9) / 5 + 32).toFixed(1)} °F` : `${celsius.toFixed(1)} °C`
  }

  function formatWhen(timestamp) {
    const date = new Date(timestamp)
    return date.toDateString() === new Date().toDateString()
      ? date.toLocaleTimeString(locale, { timeStyle: 'short' })
      : date.toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' })
  }

  /** How far the time on the clock is from the selected time zone. */
  function formatDrift(seconds) {
    const abs = Math.abs(seconds)
    if (abs < 5) return t('on_time')
    const formatUnit = (value, unit) =>
      new Intl.NumberFormat(locale, { style: 'unit', unit, unitDisplay: 'short' }).format(value)
    const minutes = Math.round(abs / 60)
    const hours = Math.floor(minutes / 60)
    const parts = []
    if (abs < 60) {
      parts.push(formatUnit(abs, 'second'))
    } else {
      if (hours) parts.push(formatUnit(hours, 'hour'))
      if (minutes % 60) parts.push(formatUnit(minutes % 60, 'minute'))
    }
    const duration = new Intl.ListFormat(locale, { type: 'unit', style: 'short' }).format(parts)
    return t(seconds > 0 ? 'clock_ahead' : 'clock_behind', { duration })
  }

  function createClock() {
    const number = Math.max(0, ...clocks.map((clock) => clock.number)) + 1
    clocks.push({
      id: crypto.randomUUID(),
      number,
      nickname: '',
      deviceId: null,
      hardwareId: null,
      macSuffix: null,
      reading: null,
      readAt: null,
      device: null,
      selected: true,
      status: null,
    })
    // Return the reactive proxy rather than the plain object that was pushed.
    return clocks.at(-1)
  }

  function applyReading(clock, { hardwareId, macSuffix, ...reading }) {
    clock.reading = reading
    clock.readAt = Date.now()
    if (hardwareId) clock.hardwareId = hardwareId
    if (macSuffix) clock.macSuffix = macSuffix
  }

  /**
   * Lets the user pick a clock in the browser's chooser and matches it to a saved clock: by
   * hardware id (stable across browser sessions), then by browser device id, then to the row
   * whose Reconnect button was pressed. Anything else is added as a new clock.
   */
  async function pickClock(target = null, showAllDevices = false) {
    let device
    try {
      device = await requestClock(showAllDevices)
    } catch (error) {
      log(errorMessage(error))
      return
    }

    busy = connecting = true
    if (target) target.status = { type: 'busy', key: 'connecting' }
    log(device.name
      ? { key: 'connecting_to', values: { name: device.name } }
      : { key: 'connecting' })

    let reading = null
    let failure = null
    try {
      reading = await readStatus(device)
    } catch (error) {
      failure = error
    } finally {
      busy = connecting = false
    }

    const clock =
      (reading?.hardwareId && clocks.find((c) => c.hardwareId === reading.hardwareId)) ||
      clocks.find((c) => c.deviceId === device.id) ||
      (target && !target.device ? target : null) ||
      createClock()

    if (target && target !== clock) {
      target.status = null
      log({ key: 'different_clock', values: { name: clockName(clock), expected: clockName(target) } })
    }

    clock.device = device
    clock.deviceId = device.id
    if (failure) {
      const message = errorMessage(failure)
      clock.status = { type: 'error', ...message }
      log(message, clock)
    } else {
      applyReading(clock, reading)
      clock.status = { type: 'ok', key: 'connected_at', at: Date.now() }
      log({ key: 'connected' }, clock)
    }
  }

  async function removeClock(clock) {
    clocks = clocks.filter((c) => c !== clock)
    log({ key: 'removed', values: { name: clockName(clock) } })
    try {
      // Revoke the site's access so the clock isn't remembered on the next visit.
      await clock.device?.forget?.()
    } catch {
      // Best effort: not all browsers support forget().
    }
  }

  /** Runs `action` on each clock in turn; one GATT connection at a time is the most reliable. */
  async function runOn(targets, busyMessage, action) {
    busy = true
    try {
      for (const clock of targets) {
        clock.status = { type: 'busy', key: busyMessage }
        try {
          const message = await action(clock)
          clock.status = { type: 'ok', ...message }
          log(message, clock)
        } catch (error) {
          const message = errorMessage(error)
          clock.status = { type: 'error', ...message }
          log(message, clock)
        }
      }
    } finally {
      busy = false
    }
  }

  async function refresh(clock) {
    applyReading(clock, await readStatus(clock.device))
    return { key: 'read_at', at: clock.readAt }
  }

  async function syncTime(clock) {
    const displayOffset = await writeTime(clock.device, offsetMinutes)
    clock.reading = { ...clock.reading, displayOffset }
    clock.readAt = Date.now()
    return { key: 'synced_at', at: clock.readAt }
  }

  async function syncUnit(clock) {
    await writeUnit(clock.device, unit)
    clock.reading = { ...clock.reading, unit }
    return { key: 'unit_set', values: { unit: unit === FAHRENHEIT ? '°F' : '°C' } }
  }
</script>

<svelte:head>
  <title>{t('title')}</title>
  <meta name="description" content={t('description')} />
</svelte:head>

<main>
  <header class="app-header">
    <!-- Relative path from public/: an imported asset would be prerendered with an absolute URL. -->
    <img class="thumb" src="./lywsd02.webp" alt={t('device_image')} width="64" height="64" />
    <div>
      <h1>{t('heading')}</h1>
      <p class="muted">{t('subtitle')}</p>
    </div>
    <select class="language-picker" aria-label={t('language')} value={locale} onchange={changeLocale}>
      {#each locales as { code, label } (code)}
        <option value={code} lang={code}>{label}</option>
      {/each}
    </select>
  </header>

  {#if !supported}
    <p class="banner warning">
      <Icon name="alert" />
      {t('unsupported')}
    </p>
  {/if}

  <section>
    <div class="section-head">
      <h2>{t('clocks')}</h2>
      {#if clocks.length > 0}
        <button
          class="ghost"
          disabled={!supported || busy || selectedClocks.length === 0}
          onclick={() => runOn(selectedClocks, 'reading', refresh)}
        >
          <Icon name="refresh" size={14} />
          {t('refresh')}
        </button>
      {/if}
    </div>

    <div class="card">
      {#if clocks.length === 0}
        <div class="empty">
          <div class="empty-icon"><Icon name="bluetooth" size={22} /></div>
          <p><strong>{t('empty_clocks')}</strong></p>
          <p class="muted">{t('add_clock_hint')}</p>
        </div>
      {:else}
        {#if hasDisconnected && !busy}
          <p class="notice">
            {t('reconnect_notice')}
          </p>
        {/if}
        <ul class="clocks">
          {#each clocks as clock (clock.id)}
            {@const drift = clock.reading?.displayOffset != null ? clock.reading.displayOffset - offsetMinutes * 60 : null}
            <li class={{ offline: !clock.device }}>
              <input
                class="check"
                type="checkbox"
                bind:checked={clock.selected}
                disabled={!clock.device}
                aria-label={t('include_clock', { name: clockName(clock) })}
              />
              <div class="clock-title">
                <input
                  class="nickname"
                  bind:value={clock.nickname}
                  placeholder={t('clock_name', { number: clock.number })}
                  aria-label={t('rename_clock', { name: clockName(clock) })}
                  title={t('rename_hint')}
                  maxlength="40"
                />
                {#if clock.macSuffix}
                  <span class="mac" title={t('mac_suffix')}>…{clock.macSuffix}</span>
                {/if}
              </div>

              <div class="clock-actions">
                {#if !clock.device}
                  <button class="chip" disabled={!supported || busy} onclick={() => pickClock(clock)}>{t('reconnect')}</button>
                {/if}
                <button
                  class="icon-button"
                  disabled={busy}
                  onclick={() => removeClock(clock)}
                  aria-label={t('remove_clock', { name: clockName(clock) })}
                  title={t('remove')}
                >
                  <Icon name="trash" size={18} />
                </button>
              </div>

              <!-- Spans under the actions too, so narrow screens don't waste the right column. -->
              <div class="clock-details">
                {#if clock.reading && (clock.reading.temperature != null || clock.reading.battery != null)}
                  <div class="stats">
                    {#if clock.reading.temperature != null}
                      <span><Icon name="thermometer" size={14} />{formatTemperature(clock.reading.temperature, clock.reading.unit)}</span>
                      <span><Icon name="droplet" size={14} />{clock.reading.humidity}%</span>
                    {/if}
                    {#if clock.reading.battery != null}
                      <span class={{ low: clock.reading.battery < 20 }}>
                        <Icon name="battery" size={14} level={clock.reading.battery} />{clock.reading.battery}%
                      </span>
                    {/if}
                  </div>
                {/if}

                <div class="meta">
                  {#if drift != null}
                    <span class={['badge', { ok: Math.abs(drift) < 60, warn: Math.abs(drift) >= 60 }]}>
                      {formatDrift(drift)}
                    </span>
                  {/if}
                  {#if clock.status}
                    <span class="status {clock.status.type}">
                      {#if clock.status.type === 'busy'}<span class="spinner"></span>{/if}
                      {formatMessage(clock.status)}
                    </span>
                  {:else if !clock.device}
                    <span class="status">
                      {clock.readAt ? t('disconnected_at', { time: formatWhen(clock.readAt) }) : t('disconnected')}
                    </span>
                  {/if}
                </div>
              </div>
            </li>
          {/each}
        </ul>
      {/if}

      <div class="card-footer">
        <button class="secondary" disabled={!supported || busy} onclick={() => pickClock()}>
          <Icon name="plus" />
          {t('add_clock')}
        </button>
        {#if connecting}
          <span class="status busy"><span class="spinner"></span>{t('connecting')}</span>
        {/if}
      </div>
    </div>

    <details class="card disclosure">
      <summary>
        <span class="disclosure-icon"><Icon name="help" size={18} /></span>
        <span class="disclosure-label">
          {t('troubleshooting')}
          <span class="muted small">{t('troubleshooting_summary')}</span>
        </span>
        <span class="chevron"><Icon name="chevron" size={18} /></span>
      </summary>
      <div class="tips">
        <div class="tip">
          <h3>{t('missing_heading')}</h3>
          <p>{t('missing_help')}</p>
          <button class="secondary compact" disabled={!supported || busy} onclick={() => pickClock(null, true)}>
            <Icon name="bluetooth" />
            {t('show_all')}
          </button>
        </div>
        <div class="tip">
          <h3>{t('connected_elsewhere_heading')}</h3>
          <p>{t('connected_elsewhere_help')}</p>
        </div>
        <div class="tip">
          <h3>{t('range_heading')}</h3>
          <p>{t('range_help')}</p>
        </div>
        <div class="tip">
          <h3>{t('mi_home_heading')}</h3>
          <p>{t('mi_home_help')}</p>
        </div>
        <div class="tip">
          <h3>{t('mac_heading')}</h3>
          <p>{t('mac_help')}</p>
        </div>
        <div class="tip">
          <h3>{t('reset_heading')}</h3>
          <p>{t('reset_help')}</p>
        </div>
      </div>
    </details>
  </section>

  <section>
    <h2>{t('time')}</h2>
    <div class="card padded">
      <div class="preview">
        <span class="muted small">{t('preview')}</span>
        <span class="preview-time">{clockTime}</span>
        <!-- Non-breaking space keeps the line height until the time zone is known. -->
        <span class="muted small">
          {timeZone ? `${formatOffset(offsetMinutes)} · ${timeZone.replaceAll('_', ' ')}` : ' '}
        </span>
      </div>

      <label class="setting">
        <span>
          <span class="setting-label">{t('use_local_timezone')}</span>
          <span class="muted small">{localTimeZone?.replaceAll('_', ' ') ?? ' '}</span>
        </span>
        <input class="switch" type="checkbox" role="switch" bind:checked={useLocalZone} />
      </label>

      {#if !useLocalZone}
        <select bind:value={chosenZone} aria-label={t('timezone')}>
          {#each timeZoneGroups as group (group.region)}
            <optgroup label={t(`region.${group.region}`, { defaultValue: group.region })}>
              {#each group.zones as zone (zone.id)}
                <option value={zone.id}>{zone.label}</option>
              {/each}
            </optgroup>
          {/each}
        </select>
      {/if}

      <button
        class="primary"
        disabled={!supported || busy || selectedClocks.length === 0}
        onclick={() => runOn(selectedClocks, 'syncing_time', syncTime)}
      >
        {t('sync_time', { count: selectedClocks.length })}
      </button>
    </div>
  </section>

  <section>
    <h2>{t('temperature_unit')}</h2>
    <div class="card padded">
      <div class="segmented" role="radiogroup" aria-label={t('temperature_unit')}>
        <label>
          <input type="radio" bind:group={unit} value={CELSIUS} />
          <span>{t('celsius')}</span>
        </label>
        <label>
          <input type="radio" bind:group={unit} value={FAHRENHEIT} />
          <span>{t('fahrenheit')}</span>
        </label>
      </div>
      <button
        class="secondary"
        disabled={!supported || busy || selectedClocks.length === 0}
        onclick={() => runOn(selectedClocks, 'setting_unit', syncUnit)}
      >
        {t('set_unit', { count: selectedClocks.length })}
      </button>
    </div>
  </section>

  <details class="card disclosure log">
    <summary>
      <span class="disclosure-icon"><Icon name="list" size={18} /></span>
      <span class="disclosure-label">
        {t('activity_log')}
        <span class="muted small">{t('activity_count', { count: logs.length })}</span>
      </span>
      <span class="chevron"><Icon name="chevron" size={18} /></span>
    </summary>
    <div class="console" {@attach followLog} aria-live="polite">
      {#each logs as entry, i (i)}
        <div><span class="muted">{new Date(entry.timestamp).toLocaleTimeString(locale)}</span> {formatMessage(entry)}</div>
      {:else}
        <div class="muted">{t('empty_log')}</div>
      {/each}
    </div>
  </details>

  <footer>
    <p>
      {t('inspired_by')}:
      <a href="https://saso5.github.io/LYWSD02-clock-sync/" target="_blank" rel="noopener">LYWSD02 Clock sync</a>.
      {t('based_on')}:
      <a href="https://web.dev/bluetooth/" target="_blank" rel="noopener">web.dev</a>,
      <a href="https://github.com/h4/lywsd02/blob/master/lywsd02/client.py" target="_blank" rel="noopener">lywsd02</a>,
      <a href="https://github.com/muro-dot/lywsd02-ble-android-app" target="_blank" rel="noopener">lywsd02-ble-android-app</a>.
      {t('thanks_to')}:
      <a href="https://github.com/dearmash" target="_blank" rel="noopener">Harold De Armas</a> ({t('thanks_cf')}),
      <a href="https://www.linkedin.com/in/mitjapugelj" target="_blank" rel="noopener">Mitja Pugelj</a>.
    </p>
    <p>{t('chrome_diagnostics')} <code>chrome://bluetooth-internals/#devices/</code></p>
    <p>
      <a href="https://github.com/khromov/mi-LYWSD02-clock-sync-ui" target="_blank" rel="noopener">{t('source')}</a>
    </p>
  </footer>
</main>
