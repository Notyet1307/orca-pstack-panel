import { element } from './frame.ts'
import { isUnlockAction, unlockQuotaAvailable, unlockReason } from './protocol.ts'
import type { Slice, Snapshot, UnlockChallenge } from './protocol.ts'
import { formatUnlockQuota, unlockFailureSummary } from './views/format.ts'
import { isUnlockReasonVisiblyValid } from './views/lg-fusion-model.ts'

type UnlockInteraction = {
  current(snapshot: Snapshot): boolean
  status(text: string): void
}

type UnlockSession = {
  key: string
  interaction: UnlockInteraction
  challenge: UnlockChallenge | null
  armed: boolean
  submitting: boolean
  expires?: ReturnType<typeof setTimeout>
}

export function unlockConfirmation(
  current: () => Snapshot,
  begin: () => UnlockInteraction,
  recover: (interaction: UnlockInteraction) => Promise<void>,
  onDialogState?: (state: 'closed' | 'open' | 'submitting') => void
) {
  const unlockDialog = document.querySelector<HTMLDialogElement>('#unlock-dialog')!
  const unlockTarget = document.querySelector<HTMLDListElement>('#unlock-target')!
  const action = document.querySelector<HTMLSelectElement>('#unlock-action')!
  const reason = document.querySelector<HTMLInputElement>('#unlock-reason')!
  const check = document.querySelector<HTMLInputElement>('#unlock-check')!
  const confirm = document.querySelector<HTMLButtonElement>('#unlock-confirm')!
  const cancel = document.querySelector<HTMLButtonElement>('#unlock-cancel')!
  let active: UnlockSession | null = null

  function isCurrent(session: UnlockSession) {
    return session === active && session.interaction.current(current())
  }

  function updateConfirmation() {
    confirm.disabled = !active?.armed || active.submitting || !check.checked || !isUnlockReasonVisiblyValid(reason.value)
  }

  function discard(token: string) {
    void orca.plugin.request('swarm.unlock.cancel', { token }).catch(() => {})
  }

  function close(session: UnlockSession, message?: string) {
    if (session !== active) return
    active = null
    clearTimeout(session.expires)
    reason.value = ''
    action.value = 'premise-reset'
    check.checked = false
    unlockTarget.replaceChildren()
    if (unlockDialog.open) {
      unlockDialog.close()
      onDialogState?.('closed')
    }
    if (session.challenge && !session.submitting) discard(session.challenge.token)
    if (message) session.interaction.status(message)
  }

  function eligible(snapshot: Snapshot, key: string) {
    if (snapshot.availability !== 'ready') return undefined
    return snapshot.slices.find((slice) => slice.key === key && slice.circuitOpen && slice.unlockable && unlockQuotaAvailable(slice))
  }

  function offer(slice: Slice) {
    const { key, label } = slice
    const quotaKnown = unlockQuotaAvailable(slice)
    if (!slice.circuitOpen || (!slice.unlockable && quotaKnown)) return null
    const button = element('button', '申请解锁', 'unlock-offer')
    button.type = 'button'
    button.setAttribute('aria-label', `申请解锁 ${label}`)
    if (current().availability === 'unavailable') {
      button.disabled = true
      return button
    }
    if (!quotaKnown) {
      button.disabled = true
      button.textContent = slice.unlocksUsed === null ? '额度未知 · 无法解锁' : '额度已用尽'
      button.setAttribute('aria-label', button.textContent)
      return button
    }
    button.addEventListener('click', async (event) => {
      const snapshot = current()
      if (!event.isTrusted || active || !eligible(snapshot, key)) return
      const session: UnlockSession = { key, interaction: begin(), challenge: null, armed: false, submitting: false }
      active = session
      try {
        const result = await orca.plugin.request('swarm.unlock.prepare', { key, revision: snapshot.revision })
        if (!isCurrent(session)) return
        if (result !== 'armed') {
          close(session, result === 'busy' ? '已有解锁确认正在处理。' : '解锁条件已变化。请刷新后查看。')
          return
        }
        session.armed = true
        if (session.challenge) showConfirmation(session, session.challenge)
        else session.expires = setTimeout(() => close(session, '未收到解锁确认，请刷新后查看。'), 3000)
      } catch {
        close(session, '无法核验解锁条件。')
      }
    })
    return button
  }

  function showConfirmation(session: UnlockSession, value: UnlockChallenge) {
    const snapshot = current()
    const slice = eligible(snapshot, session.key)
    if (!slice || value.expiresAt <= Date.now()) {
      close(session, '解锁目标已变化，确认已取消。')
      return
    }
    clearTimeout(session.expires)
    for (const [label, text] of [
      ['项目', value.project], ['工作树', value.worktree], ['HEAD', value.head],
      ['解锁额度', formatUnlockQuota(slice)], ['最近一轮失败原因', unlockFailureSummary(snapshot, slice)]
    ]) {
      unlockTarget.append(element('dt', label), element('dd', text, label === 'HEAD' ? 'mono' : undefined))
    }
    action.disabled = false
    reason.disabled = false
    check.disabled = false
    cancel.disabled = false
    updateConfirmation()
    onDialogState?.('open')
    unlockDialog.showModal()
    session.expires = setTimeout(() => close(session, '确认已过期。'), Math.max(0, value.expiresAt - Date.now()))
  }

  orca.plugin.on('swarm.unlock.challenge', (value) => {
    const session = active
    if (!session || !isCurrent(session) || session.key !== value.key || session.challenge) {
      if (session?.challenge?.token !== value.token) discard(value.token)
      return
    }
    session.challenge = value
    if (session.armed) showConfirmation(session, value)
  })

  function cancelConfirmation() {
    if (!active || active.submitting || !isCurrent(active)) return
    active.interaction = begin()
    close(active)
  }
  reason.addEventListener('input', updateConfirmation)
  check.addEventListener('change', updateConfirmation)
  cancel.addEventListener('click', cancelConfirmation)
  unlockDialog.addEventListener('cancel', (event) => {
    event.preventDefault()
    cancelConfirmation()
  })
  confirm.addEventListener('click', async (event) => {
    const session = active
    if (!event.isTrusted || !session?.armed || !session.challenge || session.submitting || !isCurrent(session)) return
    if (!check.checked || !eligible(current(), session.key) || !isUnlockReasonVisiblyValid(reason.value)) return
    const decision = unlockReason(reason.value)
    const selected = action.value
    if (!decision || !isUnlockAction(selected)) return
    const { token } = session.challenge
    clearTimeout(session.expires)
    session.submitting = true
    session.interaction = begin()
    onDialogState?.('submitting')
    reason.value = ''
    action.disabled = true
    reason.disabled = true
    check.disabled = true
    cancel.disabled = true
    updateConfirmation()
    try {
      const result = await orca.plugin.request('swarm.unlock.confirm', { token, reason: decision, action: selected, confirmed: true })
      close(session, result === 'done' ? '已核实解除熔断。' : result === 'uncertain' ?
        '已重新核验指标，解锁结果仍未确认。请查看本机审计记录。' :
        result === 'refused' ? 'orca-kit 拒绝解锁，请检查额度和当前证据。' : '解锁条件已变化，确认已失效。')
    } catch {
      if (!isCurrent(session)) return
      await recover(session.interaction).catch(() => {})
      close(session, '解锁结果未确认，请查看本机审计记录。')
    }
  })

  function update(next: Snapshot) {
    if (!active) return
    if (!active.interaction.current(next)) close(active)
    else if (!active.submitting && !eligible(next, active.key)) close(active, '解锁目标已变化，确认已取消。')
  }

  return { offer, update }
}
