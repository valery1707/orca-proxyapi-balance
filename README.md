# ProxyAPI Balance for Orca

Плагин для [Orca](https://orca.dev), который показывает текущий баланс [ProxyAPI](https://proxyapi.ru) в нижней статусной панели.

> Ранняя версия (MVP): статус-бар, настройки и чтение конфигурации OpenCode. Панель с графиком расхода запланирована на следующий этап.

## Возможности

- Баланс ProxyAPI в статусной панели Orca с обновлением по таймеру.
- Настройки интервала, пути к конфигу OpenCode, ID провайдера и порога предупреждения в UI Orca.
- Чтение `baseURL` и `apiKey` из глобального `opencode.json(c)` с поддержкой подстановок `{env:...}` и `{file:...}`.
- Хранение истории замеров в приватном хранилище плагина (для будущего графика).

## Разработка

```sh
orca plugin validate .
orca plugin test .
orca plugin types .
orca plugin dev watch .
```

Требуется Orca `>=1.4.300`.

## Лицензия

MIT © 2026 Valeriy Vyrva
