# Contributing

Obrigado por contribuir! Projeto pequeno, regras simples.

## Setup

```bash
npm ci          # Node >= 24
npm test        # vitest
npm run build   # tsc
npm run lint    # eslint flat + typescript-eslint
```

Copie `.env.example` para configurar seu ambiente local (WAHA + opencode serve).

## Antes de abrir PR

- **Testes obrigatórios** para qualquer mudança de comportamento (novos testes ou ajuste dos existentes). Refactor sem mudança de comportamento não exige teste novo, mas a suíte tem que passar.
- `npm test`, `npm run lint` e `npm run build` verdes.
- Sem dados reais em código, docs ou testes: números de telefone, JIDs, API keys, senhas — use placeholders (`SEU_NUMERO@s.whatsapp.net`, `SEU_GRUPO@g.us`).

## Git

- **[Conventional Commits](https://www.conventionalcommits.org/pt-br/)**: `feat:`, `fix:`, `chore:`, `test:`, `docs:` — commits atômicos, descrição imperativa curta.
- Branches a partir de `main`, nomenclatura `<tipo>/<descricao-curta-kebab-case>` (ex.: `feat/qr-live-retry`).
- **Nunca commite direto na `main`** — merge é feito pelo mantenedor via PR.
- PR pequeno e focado: uma preocupação por PR.

## Reportando bugs

Abra uma issue com: versão/commit, passos de reprodução, logs (`LOG_LEVEL=debug`) e comportamento esperado vs. observado. Vulnerabilidades **não** — siga [SECURITY.md](SECURITY.md).
