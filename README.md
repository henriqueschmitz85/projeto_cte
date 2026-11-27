# Portal CT-e & Renegociação de Faturas — Integração API Sankhya

Aplicação web local integrada à API do Sankhya com dois módulos:

1. **Portal XML (TOP 108 / 112):** Consulta CT-es pendentes no Portal de Importação de XML (`TGFIXN`), permite definir a TOP destino por transportadora (`108` ou `112`), processa o XML (`ImportacaoXMLNotasSP.processarArquivo`), vincula a chave CT-e e confirma a nota (`CACSP.confirmarNota`).
2. **Renegociação de Faturas (PDF):** Lê faturas em PDF das transportadoras (Ouro Negro, TW/SSW, Alfa, etc.), cruza automaticamente os CT-es com os títulos em aberto no Financeiro (`TGFFIN`), executa a renegociação (`RenegociacaoSP.renegociar`) e retorna a **NU (`NUFIN`)** gerada e o valor total.

## Configuração Segura

1. Copie `.env.example` para `.env`:
   ```powershell
   Copy-Item .env.example .env
   ```
2. Preencha `CLIENT_ID`, `CLIENT_SECRET` e `API_TOKEN` no arquivo `.env` (ignorado pelo Git).
3. Ative a trava de segurança de commits locais (opcional, já configurada no repositório local):
   ```powershell
   git config core.hooksPath .githooks
   ```
4. Inicie o servidor:
   ```powershell
   node server.js
   ```
   Acesse `http://localhost:3000`.
