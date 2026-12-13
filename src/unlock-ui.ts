import { element } from './frame.ts'
import { unlockReason } from './protocol.ts'
import type { Snapshot, UnlockChallenge } from './protocol.ts'

export function unlockConfirmation(
  current: () => Snapshot,
  receive: (snapshot: Snapshot) => void,
  status: (text: string) => void,
  onDialogState?: (state: 'closed' | 'open' | 'submitting') => void
) {
  const unlockDialog = document.querySelector<HTMLDialogElement>('#unlock-dialog')!
  const unlockTarget = document.querySelector<HTMLDListElement>('#unlock-target')!
  const reason = document.querySelector<HTMLInputElement>('#unlock-reason')!
  const check = document.querySelector<HTMLInputElement>('#unlock-check')!
  const confirm = document.querySelector<HTMLButtonElement>('#unlock-confirm')!
  const cancel = document.querySelector<HTMLButtonElement>('#unlock-cancel')!
  let requested: string | null = null
  let challenge: UnlockChallenge | null = null
  let submitting = false
  let expires: ReturnType<typeof setTimeout> | undefined

  function updateConfirmation() {
    confirm.disabled = submitting || !check.checked || !unlockReason(reason.value)
  }

  function closeConfirmation(sendCancellation: boolean) {
    const token = challenge?.token
    challenge = null
    requested = null
    if (expires) clearTimeout(expires)
    reason.value = ''
    check.checked = false
    unlockTarget.replaceChildren()
    if (unlockDialog.open) unlockDialog.close()
    onDialogState?.('closed')
    if (sendCancellation && token) void orca.plugin.request('swarm.unlock.cancel', { token }).catch(() => {})
  }

  function offer(key: string, label: string) {
    const button = element('button', '申请解锁', 'unlock-offer')
    button.type = 'button'
    button.setAttribute('aria-label', `申请解锁 ${label}`)
    button.addEventListener('click', async (event) => {
      if (!event.isTrusted || submitting || challenge || requested) return
      status('')
      requested = key
      try {
        const result = await orca.plugin.request('swarm.unlock.prepare', { key, revision: current().revision })
        if (result !== 'armed') {
          closeConfirmation(false)
          status(result === 'busy' ? '已有解锁确认正在处理。' : '解锁条件已变化。请刷新后查看。')
        } else if (!challenge && requested === key) {
          expires = setTimeout(() => {
            closeConfirmation(false)
            status('未收到解锁确认，请刷新后查看。')
          }, 3000)
        }
      } catch {
        closeConfirmation(false)
        status('无法核验解锁条件。')
      }
    })
    return button
  }

  orca.plugin.on('swarm.unlock.challenge', (value) => {
    if (requested !== value.key || challenge || !current().slices.some((slice) => slice.key === value.key && slice.unlockable)) {
      void orca.plugin.request('swarm.unlock.cancel', { token: value.token }).catch(() => {})
      return
    }
    if (expires) clearTimeout(expires)
    challenge = value
    for (const [label, text] of [['项目', value.project], ['工作树', value.worktree], ['HEAD', value.head]]) {
      unlockTarget.append(element('dt', label), element('dd', text, label === 'HEAD' ? 'mono' : undefined))
    }
    reason.disabled = false
    check.disabled = false
    cancel.disabled = false
    updateConfirmation()
    onDialogState?.('open')
    unlockDialog.showModal()
    expires = setTimeout(() => {
      if (submitting) return
      closeConfirmation(true)
      status('确认已过期。')
    }, Math.max(0, value.expiresAt - Date.now()))
  })

  reason.addEventListener('input', updateConfirmation)
  check.addEventListener('change', updateConfirmation)
  cancel.addEventListener('click', () => closeConfirmation(true))
  unlockDialog.addEventListener('cancel', (event) => {
    event.preventDefault()
    if (!submitting) closeConfirmation(true)
  })
  confirm.addEventListener('click', async (event) => {
    if (!event.isTrusted || !challenge || submitting || !check.checked) return
    const decision = unlockReason(reason.value)
    if (!decision) return
    const { token } = challenge
    submitting = true
    onDialogState?.('submitting')
    reason.value = ''
    reason.disabled = true
    check.disabled = true
    cancel.disabled = true
    updateConfirmation()
    try {
      const result = await orca.plugin.request('swarm.unlock.confirm', { token, reason: decision, confirmed: true })
      status(result === 'done' ? '已核实解除熔断。' : result === 'uncertain' ?
        '已重新核验指标，解锁结果仍未确认。请查看本机审计记录。' :
        result === 'refused' ? 'orca-kit 拒绝解锁，请检查额度和当前证据。' : '解锁条件已变化，确认已失效。')
    } catch {
      try { receive(await orca.plugin.request('swarm.refresh')) } catch {}
      status('解锁结果未确认，请查看本机审计记录。')
    } finally {
      submitting = false
      closeConfirmation(false)
    }
  })

  function update(next: Snapshot) {
    if (submitting) return
    if (current().stream && next.stream !== current().stream) {
      closeConfirmation(false)
    } else if (challenge && !next.slices.some((slice) => slice.key === challenge?.key && slice.unlockable)) {
      closeConfirmation(true)
      status('解锁目标已变化，确认已取消。')
    }
  }

  return { offer, update }
}
