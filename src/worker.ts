import type { OrcaWorkerApi } from 'orca/worker'

export const STATUS_BAR_ID = 'balance'
export const REFRESH_COMMAND = 'proxyapi-balance.refresh'

export default function activate(orca: OrcaWorkerApi): void {
  orca.commands.register(REFRESH_COMMAND, async () => 'ProxyAPI Balance: данные о балансе ещё не загружены')

  void orca.host
    .call('statusBar.update', {
      id: STATUS_BAR_ID,
      text: 'ProxyAPI: …',
      icon: 'gauge',
      tone: 'neutral',
      tooltip: 'ProxyAPI: ожидание данных о балансе',
      visible: true
    })
    .catch((error) => orca.log(`statusBar.update failed: ${describeError(error)}`))
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
