;(() => {
  const api = window.dfdApi

  const appTitleEl = document.getElementById('app-title')
  const appVersionEl = document.getElementById('app-version')
  const statusBadgeEl = document.getElementById('status-badge')
  const togglePauseBtn = document.getElementById('toggle-pause-btn')
  const lastPollEl = document.getElementById('last-poll')
  const watchedReposEl = document.getElementById('watched-repos')
  const rateLimitEl = document.getElementById('rate-limit')
  const lastErrorEl = document.getElementById('last-error')
  const loginStatusEl = document.getElementById('login-status')
  const openLogsBtn = document.getElementById('open-logs-btn')
  const openConfigBtn = document.getElementById('open-config-btn')

  const runNowForm = document.getElementById('run-now-form')
  const repoInput = document.getElementById('run-now-repo')
  const watchedReposDatalist = document.getElementById('watched-repos-datalist')
  const issueInput = document.getElementById('run-now-issue')
  const modeSelect = document.getElementById('run-now-mode')
  const replyGroup = document.getElementById('run-now-reply-group')
  const replyInput = document.getElementById('run-now-reply')
  const submitBtn = document.getElementById('run-now-submit')
  const feedbackEl = document.getElementById('run-now-feedback')
  const notificationsListEl = document.getElementById('notifications-list')

  let isSubmittingRun = false
  let currentCanRunNow = true
  let currentCanToggle = false
  let hasAutoFilledRepo = false

  function formatStateLabel(status) {
    switch (status.state) {
      case 'not-configured':
        return 'Not configured'
      case 'idle':
        return 'Idle'
      case 'running':
        return 'Running'
      case 'paused':
        return 'Paused'
      case 'backing-off':
        return status.consecutiveErrors && status.consecutiveErrors > 0
          ? `Backing off (retry #${status.consecutiveErrors})`
          : 'Backing off'
      case 'rate-limited':
        return 'Rate limited'
      case 'stopped':
        return 'Stopped'
      default:
        return String(status.state || 'Unknown')
    }
  }

  function formatRateLimit(rateLimit) {
    if (!rateLimit || !rateLimit.limited) {
      return 'OK'
    }
    return rateLimit.resetAt && rateLimit.resetAt.length > 0
      ? `Limited until ${rateLimit.resetAt}`
      : 'Limited'
  }

  function formatKindLabel(kind) {
    switch (kind) {
      case 'plan-ready':
        return 'Plan ready'
      case 'run-blocked':
        return 'Run blocked'
      case 'question':
        return 'Question'
      case 'done':
        return 'Done'
      default:
        return String(kind || 'Notice')
    }
  }

  function setFeedback(message, tone) {
    feedbackEl.textContent = message
    if (tone) {
      feedbackEl.dataset.tone = tone
    } else {
      delete feedbackEl.dataset.tone
    }
  }

  function syncReplyVisibility() {
    replyGroup.hidden = modeSelect.value !== 'resume'
  }

  function syncSubmitButton() {
    submitBtn.disabled = isSubmittingRun || !currentCanRunNow
  }

  function renderDatalist(repos) {
    watchedReposDatalist.replaceChildren()
    for (const repo of repos) {
      const option = document.createElement('option')
      option.value = repo
      watchedReposDatalist.appendChild(option)
    }
  }

  function renderNotifications(items) {
    notificationsListEl.replaceChildren()
    if (!Array.isArray(items) || items.length === 0) {
      const empty = document.createElement('p')
      empty.className = 'empty-state'
      empty.textContent = 'No recent notifications yet.'
      notificationsListEl.appendChild(empty)
      return
    }

    for (const item of items) {
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'notification-item'

      const meta = document.createElement('div')
      meta.className = 'notification-meta'

      const kindBadge = document.createElement('span')
      kindBadge.className = 'notif-kind'
      kindBadge.dataset.kind = item.kind
      kindBadge.textContent = formatKindLabel(item.kind)

      const timeEl = document.createElement('span')
      timeEl.className = 'notif-time'
      timeEl.textContent = item.timestamp || ''

      meta.appendChild(kindBadge)
      meta.appendChild(timeEl)

      const titleEl = document.createElement('div')
      titleEl.className = 'notif-title'
      titleEl.textContent = item.title || ''

      const bodyEl = document.createElement('div')
      bodyEl.className = 'notif-body'
      bodyEl.textContent = item.body || ''

      button.appendChild(meta)
      button.appendChild(titleEl)
      button.appendChild(bodyEl)

      button.addEventListener('click', () => {
        if (!api || typeof api.openIssueUrl !== 'function') {
          return
        }
        Promise.resolve(api.openIssueUrl(item.url))
          .then((result) => {
            if (result && result.ok === false) {
              setFeedback(
                `Failed to open issue: ${result.error || 'Unable to open issue URL.'}`,
                'error',
              )
            }
          })
          .catch((error) => {
            const message = error instanceof Error ? error.message : String(error)
            setFeedback(`Failed to open issue: ${message}`, 'error')
          })
      })

      notificationsListEl.appendChild(button)
    }
  }

  function renderSnapshot(snapshot) {
    if (!snapshot) {
      return
    }

    const rawLabel = (snapshot.appLabel || 'Dark Factory Desktop').trim()
    const version = snapshot.version ? String(snapshot.version).trim() : ''
    let displayTitle = rawLabel
    if (version) {
      if (displayTitle.endsWith(` v${version}`)) {
        displayTitle = displayTitle.slice(0, -(version.length + 2)).trim()
      } else if (displayTitle.endsWith(` ${version}`)) {
        displayTitle = displayTitle.slice(0, -(version.length + 1)).trim()
      }
    }
    appTitleEl.textContent = displayTitle || 'Dark Factory Desktop'
    appVersionEl.textContent = version ? `v${version}` : ''

    const status = snapshot.watcherStatus
    if (status) {
      statusBadgeEl.textContent = formatStateLabel(status)
      statusBadgeEl.dataset.state = status.state

      const isPaused = status.state === 'paused'
      currentCanToggle =
        status.state === 'running' ||
        status.state === 'paused' ||
        status.state === 'backing-off' ||
        status.state === 'rate-limited'
      togglePauseBtn.textContent = isPaused ? 'Resume watching' : 'Pause watching'
      togglePauseBtn.disabled = !currentCanToggle

      currentCanRunNow = status.state !== 'not-configured' && status.state !== 'stopped'
      syncSubmitButton()

      lastPollEl.textContent = status.lastPollAt || 'Never'
      rateLimitEl.textContent = formatRateLimit(status.rateLimit)
      lastErrorEl.textContent =
        status.lastError && status.lastError.trim().length > 0 ? status.lastError.trim() : 'None'

      const repos = Array.isArray(status.watchedRepos)
        ? status.watchedRepos.map((repo) => String(repo).trim()).filter((repo) => repo.length > 0)
        : []
      watchedReposEl.textContent = repos.length > 0 ? repos.join(', ') : 'None'
      renderDatalist(repos)

      if (!hasAutoFilledRepo && repoInput.value.trim().length === 0 && repos.length > 0) {
        repoInput.value = repos[0]
        hasAutoFilledRepo = true
      }

      renderNotifications(status.recentNotifications)
    }

    loginStatusEl.textContent = !snapshot.loginItemSupported
      ? 'Unsupported on Linux'
      : snapshot.openAtLogin
        ? 'Enabled'
        : 'Disabled'
  }

  modeSelect.addEventListener('change', syncReplyVisibility)
  syncReplyVisibility()

  togglePauseBtn.addEventListener('click', () => {
    if (!api || typeof api.togglePause !== 'function') {
      return
    }
    togglePauseBtn.disabled = true
    Promise.resolve(api.togglePause())
      .then((updated) => {
        if (updated) {
          renderSnapshot(updated)
        } else {
          togglePauseBtn.disabled = !currentCanToggle
        }
      })
      .catch((error) => {
        togglePauseBtn.disabled = !currentCanToggle
        const message = error instanceof Error ? error.message : String(error)
        setFeedback(`Failed to toggle watcher: ${message}`, 'error')
      })
  })

  openLogsBtn.addEventListener('click', () => {
    if (!api || typeof api.openLogs !== 'function') {
      return
    }
    Promise.resolve(api.openLogs())
      .then((result) => {
        if (result && result.ok === false) {
          setFeedback(
            `Failed to open logs: ${result.error || 'Unable to open logs directory.'}`,
            'error',
          )
        }
      })
      .catch((error) => {
        const message = error instanceof Error ? error.message : String(error)
        setFeedback(`Failed to open logs: ${message}`, 'error')
      })
  })

  openConfigBtn.addEventListener('click', () => {
    if (!api || typeof api.openConfig !== 'function') {
      return
    }
    Promise.resolve(api.openConfig())
      .then((result) => {
        if (result && result.ok === false) {
          setFeedback(
            `Failed to open config: ${result.error || 'Unable to open config file.'}`,
            'error',
          )
        }
      })
      .catch((error) => {
        const message = error instanceof Error ? error.message : String(error)
        setFeedback(`Failed to open config: ${message}`, 'error')
      })
  })

  runNowForm.addEventListener('submit', (event) => {
    event.preventDefault()
    if (!api || typeof api.runNow !== 'function') {
      setFeedback('Run API unavailable.', 'error')
      return
    }

    const mode = modeSelect.value
    const payload = {
      repo: repoInput.value.trim(),
      issue: issueInput.value.trim(),
      mode,
    }
    if (mode === 'resume' && replyInput.value.trim().length > 0) {
      payload.replyBody = replyInput.value.trim()
    }

    isSubmittingRun = true
    syncSubmitButton()
    setFeedback('Starting run…', '')

    Promise.resolve(api.runNow(payload))
      .then((result) => {
        if (result && result.ok === false) {
          setFeedback(result.error || result.message || 'Run failed.', 'error')
          return
        }
        if (result && result.status === 'busy') {
          setFeedback(result.message || 'A run is already in progress for this issue.', 'error')
          return
        }
        setFeedback((result && result.message) || 'Run triggered.', 'ok')
      })
      .catch((error) => {
        const message = error instanceof Error ? error.message : String(error)
        setFeedback(message || 'Run failed.', 'error')
      })
      .finally(() => {
        isSubmittingRun = false
        syncSubmitButton()
      })
  })

  if (api) {
    if (typeof api.onStateUpdated === 'function') {
      api.onStateUpdated(renderSnapshot)
    }
    if (typeof api.onFocusRunNow === 'function') {
      api.onFocusRunNow(() => {
        issueInput.focus()
      })
    }
    if (typeof api.getSnapshot === 'function') {
      Promise.resolve(api.getSnapshot())
        .then(renderSnapshot)
        .catch((error) => {
          const message = error instanceof Error ? error.message : String(error)
          setFeedback(`Failed to load status: ${message}`, 'error')
        })
    }
  }
})()
