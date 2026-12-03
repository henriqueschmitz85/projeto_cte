const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

// 1. Carrega automaticamente o .env
function loadEnv(envPath = path.join(__dirname, '.env')) {
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    if (!(key in process.env)) process.env[key] = val;
  }
}

loadEnv();

const PORT = Number(process.env.PORT || 3000);
const SANKHYA_BASE = 'https://api.sankhya.com.br';

let tokenCache = { token: null, expiresAt: 0 };

async function getAccessToken(forceRefresh = false) {
  const { CLIENT_ID, CLIENT_SECRET, API_TOKEN } = process.env;
  if (!CLIENT_ID || !CLIENT_SECRET || !API_TOKEN) {
    throw new Error(
      'Credenciais não configuradas no servidor (CLIENT_ID, CLIENT_SECRET e API_TOKEN). Na Vercel, cadastre-as em Settings -> Environment Variables e faça Redeploy.'
    );
  }

  if (!forceRefresh && tokenCache.token && Date.now() < tokenCache.expiresAt) {
    return tokenCache.token;
  }

  const res = await fetch(`${SANKHYA_BASE}/authenticate`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
      'X-Token': API_TOKEN,
    },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
    }),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error(`Falha ao autenticar no Sankhya (${res.status}): ${JSON.stringify(data)}`);
  }

  tokenCache = {
    token: data.access_token,
    expiresAt: Date.now() + ((data.expires_in || 300) - 30) * 1000,
  };
  return tokenCache.token;
}

async function sankhyaJson(moduleName, serviceName, requestBody) {
  let token = await getAccessToken();
  const url = `${SANKHYA_BASE}/gateway/v1/${moduleName}/service.sbr?serviceName=${serviceName}&outputType=json`;

  const doCall = async (bearer) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${bearer}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ serviceName, requestBody }),
    });
    const rawText = await res.text().catch(() => '');
    let data = {};
    try {
      data = rawText ? JSON.parse(rawText) : {};
    } catch {
      data = { _raw: rawText };
    }
    return { res, data };
  };

  let { res, data } = await doCall(token);

  // No Sankhya Gateway, token expirado pode voltar como HTTP 401 ou HTTP 200 com status "3"
  if (res.status === 401 || res.status === 403 || data.status === '3') {
    token = await getAccessToken(true);
    ({ res, data } = await doCall(token));
  }

  if (!res.ok || (data.status !== '1' && data.status !== '2')) {
    // Extrai mensagem legível mesmo quando o Sankhya devolve HTML/texto (ex: HTTP 500)
    const rawSnippet = data._raw
      ? String(data._raw)
          .replace(/<[^>]+>/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 300)
      : '';
    throw new Error(
      data.statusMessage ||
        data.error?.descricao ||
        data.error?.message ||
        data.message ||
        (rawSnippet ? `Sankhya HTTP ${res.status}: ${rawSnippet}` : '') ||
        `Erro Sankhya (HTTP ${res.status}) em ${serviceName}`
    );
  }
  return data.responseBody || {};
}

async function loadRecords(rootEntity, fields, criteriaExpr = '', { orderBy = '', maxPages = 10 } = {}) {
  const fieldList = Array.isArray(fields) ? fields : String(fields).split(',').map((s) => s.trim());
  const allRows = [];

  for (let page = 0; page < maxPages; page++) {
    const dataSet = {
      rootEntity,
      includePresentationFields: 'N',
      offsetPage: String(page),
      entity: { fieldset: { list: fieldList.join(',') } },
    };
    if (criteriaExpr) {
      dataSet.criteria = { expression: { $: criteriaExpr } };
    }
    if (orderBy) {
      dataSet.orderByExpression = orderBy;
    }

    const body = await sankhyaJson('mge', 'CRUDServiceProvider.loadRecords', { dataSet });
    const entities = body.entities || {};
    const rawItems = entities.entity
      ? Array.isArray(entities.entity)
        ? entities.entity
        : [entities.entity]
      : [];

    for (const item of rawItems) {
      const obj = {};
      fieldList.forEach((fName, idx) => {
        const cell = item[`f${idx}`];
        const val = cell && typeof cell === 'object' && '$' in cell ? cell.$ : null;
        obj[fName] = val !== undefined && val !== '' ? val : null;
      });
      allRows.push(obj);
    }

    if (String(entities.hasMoreResult) !== 'true' || rawItems.length === 0) {
      break;
    }
  }

  return allRows;
}

function toNumOrNull(val) {
  if (val === null || val === undefined || String(val).trim() === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

async function loadByIds(rootEntity, idField, ids, fields) {
  const uniqueIds = Array.from(new Set(ids.map((x) => Number(x)).filter((n) => Number.isFinite(n) && n > 0)));
  const map = new Map();
  for (let i = 0; i < uniqueIds.length; i += 200) {
    const chunk = uniqueIds.slice(i, i + 200);
    const rows = await loadRecords(
      rootEntity,
      fields,
      `this.${idField} IN (${chunk.join(',')})`,
      { maxPages: 5 }
    );
    for (const r of rows) {
      const key = toNumOrNull(r[idField]);
      if (key !== null) map.set(key, r);
    }
  }
  return map;
}

async function handleStructuredQuery(body) {
  const { action } = body || {};

  if (action === 'loadTops') {
    const rows = await loadRecords(
      'TipoOperacao',
      ['CODTIPOPER', 'DHALTER'],
      'this.CODTIPOPER IN (108, 112)',
      { orderBy: 'this.DHALTER DESC', maxPages: 4 }
    );
    const seen = new Set();
    const out = [];
    for (const r of rows) {
      const top = toNumOrNull(r.CODTIPOPER);
      if (top && !seen.has(top)) {
        seen.add(top);
        out.push({ CODTIPOPER: top, DHALTER: r.DHALTER });
      }
    }
    return out;
  }

  if (action === 'loadCtes') {
    const statusFiltro = Number(body.statusFiltro ?? 0);
    const dateCol = body.dateCol === 'DHEMISS' ? 'DHEMISS' : 'DHIMPORT';
    const dtIni = String(body.dtIni || '').trim();
    const dtFim = String(body.dtFim || '').trim();

    const parts = [`this.TIPO = 'C'`, `this.STATUS = ${statusFiltro}`];
    if (/^\d{4}-\d{2}-\d{2}$/.test(dtIni)) {
      parts.push(`this.${dateCol} >= TO_DATE('${dtIni} 00:00:00', 'YYYY-MM-DD HH24:MI:SS')`);
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(dtFim)) {
      parts.push(`this.${dateCol} <= TO_DATE('${dtFim} 23:59:59', 'YYYY-MM-DD HH24:MI:SS')`);
    }

    const ixnRows = await loadRecords(
      'ImportacaoXMLNotas',
      [
        'NUARQUIVO',
        'NUMNOTA',
        'CHAVEACESSO',
        'STATUS',
        'CODTIPOPER',
        'CODPARC',
        'XNOMEEMIT',
        'DHEMISS',
        'DHIMPORT',
        'VLRNOTA',
        'NUNOTA',
      ],
      parts.join(' AND '),
      { orderBy: 'this.NUARQUIVO DESC', maxPages: 20 }
    );

    const [parcMap, cabMap] = await Promise.all([
      loadByIds(
        'Parceiro',
        'CODPARC',
        ixnRows.map((r) => r.CODPARC),
        ['CODPARC', 'NOMEPARC', 'CGC_CPF']
      ),
      loadByIds(
        'CabecalhoNota',
        'NUNOTA',
        ixnRows.map((r) => r.NUNOTA),
        ['NUNOTA', 'CODTIPOPER', 'STATUSNOTA', 'CHAVENFE', 'CHAVECTE']
      ),
    ]);

    return ixnRows.map((r) => {
      const codParc = toNumOrNull(r.CODPARC);
      const nuNota = toNumOrNull(r.NUNOTA);
      const parc = codParc ? parcMap.get(codParc) : null;
      const cab = nuNota ? cabMap.get(nuNota) : null;
      return {
        NUARQUIVO: toNumOrNull(r.NUARQUIVO),
        NUMNOTA: toNumOrNull(r.NUMNOTA),
        CHAVEACESSO: r.CHAVEACESSO || null,
        STATUS: toNumOrNull(r.STATUS) ?? 0,
        CODTIPOPER: toNumOrNull(r.CODTIPOPER),
        CODPARC: codParc,
        NOMEPARC: parc?.NOMEPARC || null,
        CGC_CPF: parc?.CGC_CPF || null,
        XNOMEEMIT: r.XNOMEEMIT || null,
        DHEMISS: r.DHEMISS || null,
        DHIMPORT: r.DHIMPORT || null,
        VLRNOTA: Number(r.VLRNOTA || 0),
        NUNOTA: nuNota,
        CAB_TOP: toNumOrNull(cab?.CODTIPOPER),
        CAB_STATUSNOTA: cab?.STATUSNOTA || null,
        CAB_CHAVENFE: cab?.CHAVENFE || null,
        CAB_CHAVECTE: cab?.CHAVECTE || null,
      };
    });
  }

  if (action === 'checkCab') {
    const nuNota = Number(body.nuNota || 0);
    if (!nuNota) return [];
    const rows = await loadRecords(
      'CabecalhoNota',
      ['NUNOTA', 'CODTIPOPER', 'STATUSNOTA'],
      `this.NUNOTA = ${nuNota}`,
      { maxPages: 1 }
    );
    return rows.map((r) => ({
      NUNOTA: toNumOrNull(r.NUNOTA),
      CODTIPOPER: toNumOrNull(r.CODTIPOPER) ?? 0,
      STATUSNOTA: r.STATUSNOTA || 'P',
    }));
  }

  if (action === 'matchTitulos') {
    const cleanRaiz = String(body.cnpjRaiz || '').replace(/\D/g, '').slice(0, 8);
    const nums = Array.isArray(body.nums)
      ? Array.from(new Set(body.nums.map((n) => Number(n)).filter((n) => Number.isFinite(n) && n > 0)))
      : [];
    if (!cleanRaiz || !nums.length) return [];

    // 1. Busca todos os parceiros (Matriz e Filiais) da mesma raiz de CNPJ
    const parcs = await loadRecords(
      'Parceiro',
      ['CODPARC', 'NOMEPARC', 'CGC_CPF'],
      `this.CGC_CPF LIKE '${cleanRaiz}%'`,
      { maxPages: 5 }
    );
    if (!parcs.length) return [];

    const parcMap = new Map();
    for (const p of parcs) {
      const cp = toNumOrNull(p.CODPARC);
      if (cp) parcMap.set(cp, p);
    }
    const codParcs = Array.from(parcMap.keys());
    if (!codParcs.length) return [];

    // 2. Busca títulos financeiros desses parceiros pelos números dos CT-es
    const finRaw = [];
    for (let i = 0; i < nums.length; i += 200) {
      const chunk = nums.slice(i, i + 200);
      const rows = await loadRecords(
        'Financeiro',
        [
          'NUFIN',
          'NUNOTA',
          'NUMNOTA',
          'NURENEG',
          'RECDESP',
          'DHBAIXA',
          'VLRDESDOB',
          'DTVENC',
          'CODEMP',
          'CODPARC',
          'CODTIPOPER',
          'CODCENCUS',
          'CHAVECTE',
        ],
        `this.CODPARC IN (${codParcs.join(',')}) AND this.NUMNOTA IN (${chunk.join(',')}) AND (this.NURENEG IS NULL OR this.NURENEG < 0)`,
        { maxPages: 10 }
      );
      finRaw.push(...rows);
    }
    if (!finRaw.length) return [];

    // 3. Completa CHAVECTE a partir da CabecalhoNota se algum título estiver sem CHAVECTE no financeiro
    const missingChaveNotas = finRaw
      .filter((r) => !r.CHAVECTE && r.NUNOTA)
      .map((r) => r.NUNOTA);
    const cabMap = missingChaveNotas.length
      ? await loadByIds('CabecalhoNota', 'NUNOTA', missingChaveNotas, ['NUNOTA', 'CHAVECTE'])
      : new Map();

    // 4. Se algum título já foi renegociado, busca o NUFIN gerado na renegociação
    const renegNums = Array.from(
      new Set(
        finRaw
          .map((r) => Math.abs(Number(r.NURENEG || 0)))
          .filter((n) => Number.isFinite(n) && n > 0)
      )
    );
    const renegGeneratedMap = new Map();
    for (let i = 0; i < renegNums.length; i += 200) {
      const chunk = renegNums.slice(i, i + 200);
      const genRows = await loadRecords(
        'Financeiro',
        ['NUFIN', 'NURENEG'],
        `this.NURENEG IN (${chunk.join(',')}) AND this.RECDESP = -1`,
        { orderBy: 'this.NUFIN DESC', maxPages: 5 }
      );
      for (const g of genRows) {
        const nr = toNumOrNull(g.NURENEG);
        const nf = toNumOrNull(g.NUFIN);
        if (nr && nf && !renegGeneratedMap.has(nr)) {
          renegGeneratedMap.set(nr, nf);
        }
      }
    }

    const mapped = finRaw.map((r) => {
      const codParc = toNumOrNull(r.CODPARC);
      const nuNota = toNumOrNull(r.NUNOTA);
      const nuReneg = toNumOrNull(r.NURENEG);
      const parc = codParc ? parcMap.get(codParc) : null;
      const cab = nuNota ? cabMap.get(nuNota) : null;
      return {
        NUFIN: toNumOrNull(r.NUFIN),
        NUNOTA: nuNota,
        NUMNOTA: toNumOrNull(r.NUMNOTA),
        NURENEG: nuReneg,
        RECDESP: toNumOrNull(r.RECDESP) ?? 0,
        DHBAIXA: r.DHBAIXA || null,
        VLRDESDOB: Number(r.VLRDESDOB || 0),
        DTVENC: r.DTVENC || null,
        CODEMP: toNumOrNull(r.CODEMP) ?? 2,
        CODPARC: codParc,
        NOMEPARC: parc?.NOMEPARC || '',
        CGC_CPF: parc?.CGC_CPF || '',
        CODTIPOPER: toNumOrNull(r.CODTIPOPER),
        CODCENCUS: toNumOrNull(r.CODCENCUS),
        CHAVECTE: r.CHAVECTE || cab?.CHAVECTE || null,
        NUFIN_GERADO: nuReneg ? renegGeneratedMap.get(Math.abs(nuReneg)) || null : null,
      };
    });

    // Ordena priorizando títulos em aberto (RECDESP = -1, sem baixa e sem renegociação) e mais recentes
    mapped.sort((a, b) => {
      const aOpen = a.RECDESP === -1 && !a.DHBAIXA && !a.NURENEG ? 0 : 1;
      const bOpen = b.RECDESP === -1 && !b.DHBAIXA && !b.NURENEG ? 0 : 1;
      if (aOpen !== bOpen) return aOpen - bOpen;
      return (b.NUFIN || 0) - (a.NUFIN || 0);
    });

    return mapped;
  }

  throw new Error('Operação de consulta inválida.');
}

async function saveEntityRecord(entityName, pk, fields) {
  const localFields = {};
  for (const [k, v] of Object.entries(fields)) localFields[k] = { $: String(v ?? '') };

  const dataRow = { localFields };
  if (pk && Object.keys(pk).length > 0) {
    const key = {};
    for (const [k, v] of Object.entries(pk)) key[k] = { $: String(v) };
    dataRow.key = key;
  }

  return sankhyaJson('mge', 'CRUDServiceProvider.saveRecord', {
    dataSet: {
      rootEntity: entityName,
      includePresentationFields: 'N',
      dataRow,
      entity: { fieldset: { list: Object.keys(fields).join(',') } },
    },
  });
}

function buildProcessarArquivoBody(nuArquivo, targetTop = 108, dataVencBr = '') {
  const top = Number(targetTop) === 112 ? '112' : '108';
  return {
    params: {
      tela: 'PORTALIMPORTACAOXML',
      reprocessar: false,
      NUARQUIVO: [{ $: Number(nuArquivo) }],
      desconsidPedVendImport: false,
      paramsCte: {
        codTipOpCte: { $: '38' },
        codBancoCte: { $: '1' },
        codNatCte: { $: '2060101' },
        codTipTitCte: { $: '4' },
        tipoDataCte: { $: 'S' },
        obtencaoCFOP: { $: 'T' },
        importaCabCTe: { $: 'true' },
        tipoImportacaoCabCte: { $: 'C' },
        codTipOperCabCTe: { $: top },
        codTipNegCabCTe: { $: '33' },
        codServCabCTe: { $: '8000250' },
        codCenCusCabCTe: { $: 'F' },
        codNatCabCTe: { $: 'F' },
        codProjCabCTe: { $: 'F' },
        copiaRateioPedFrete: { $: 'false' },
        copiaCompradorPedFrete: { $: 'false' },
        copiaCotacaoPedFrete: { $: 'false' },
        copiaObsPedFrete: { $: 'false' },
        copiaObsItemPedFrete: { $: 'false' },
        exigeVinculoNota: { $: 'S' },
        exigePedFrete: { $: 'false' },
        vinculaNotaNaoEletronica: { $: 'true' },
        criterioRateio: { $: 'V' },
        exigeCteComplementado: { $: 'false' },
        tolerancia: { $: '0,00' },
        vincularCTeComplOrigem: { $: 'false' },
        importarCTeDocAnterior: { $: 'false' },
        permiteSelectParceiroMesmoCnpjCte: { $: 'N' },
        dataVencSolicitada: dataVencBr ? { $: dataVencBr } : {},
        opcaoDataVenc: { $: 'S' },
      },
      pedidoFreteLigado: {
        nroPedidoFrete: '',
        vlrPedidoFrete: '',
      },
      paramsLibDivergencia: {
        exigeLiberacaoImposto: { $: 'N' },
        exigeConverterOrig: { $: 'N' },
        tipoLiberacaoCadProduto: { $: 'NN' },
        tipoLiberacaoCadProdutoNcm: {},
        tipoLiberacaoCadProdutoCest: {},
        tipoLiberacaoCadProdutoOrigem: {},
        tipoLiberacaoCadProdutoFci: {},
        ignorarValidacaoIbsCbs: {},
      },
      paramsNFe: {
        importarTransportadora: { $: 'C' },
        atualizarCodAnvisa: { $: 'N' },
        atualizarInfoCombustivel: { $: 'N' },
        usarTributacaoSistema: { $: 'N' },
        converterCSTParaCSTAnt: { $: 'N' },
        desconsiderarValidacao: { $: 'N' },
        nuNotaModeloProdutorRural: {},
        usarComoDtFaturamento: { $: 'ES' },
        permiteAlteracaoNotaNaCentral: { $: 'S' },
        priorizaDescricaoVinculacaoProdutos: { $: 'N' },
        apuraDivergenciaICMSST: { $: 'N' },
        permiteSelectParceiroMesmoCnpj: { $: 'N' },
        dtPrevEntr: { $: 'NOR' },
        variacaoMaxQtd: { $: '0,000000' },
        limiteDivergST: {},
        centroDoResultado: { $: '1' },
        natureza: { $: '1' },
        projeto: { $: '1' },
        comprador: { $: '4' },
        tipoDeNegociacao: { $: '4' },
        numCotacao: {},
        observacao: {},
        observacaoItem: {},
        validacaoDoFinanceiro: { $: 'N' },
        copiaDeRateio: { $: 'N' },
        topSimulacaoNotaCompra: {},
        validaControleAd: {},
        qtdDiasDtExtemporaneaCompra: {},
        filtraSomentePedidos: {},
        importarDadosDoInterm: {},
        vinculoManualDevol: {},
        realizarConvCSTdeIPI: {},
        considerarValoresIPIDevolVenda: {},
        considerarCFOPdeBonificacaoImportacaoXML: {},
        gravaChaveRefInexistente: {},
        atualizarCodEAN: {},
        gravaCsonFornecSN: {},
        ignoraPreferenciaBuscaPorReferencia: {},
      },
      paramsNFeEmissaoPropria: {
        codTipOpVenda: {},
        codTipOpDevVenda: {},
        codTipOpDevCompra: {},
        codTipOpComplemento: {},
        codTipOpAjuste: {},
        codTipNeg: {},
        codNat: {},
        codCCus: {},
        codProj: {},
        codTipOpCompra: {},
        chkvalidaCadastroParceiroNaImportacaoXML: {},
        chkImportarDadosDoInterm: {},
        qtdDiasDtExtemporanea: {},
        validacaoDoFinanceiroEmissaoPropria: {},
      },
      multiplosAvisos: 'true',
    },
    clientEventList: {
      clientEvent: [{ $: 'CONFIRMAR_CODEMP_SEM_INSCEST' }],
    },
  };
}

function extractAvisoFromResponse(respBody) {
  if (!respBody || typeof respBody !== 'object') return '';
  const text = JSON.stringify(respBody);
  // Procura mensagem legível retornada pelo Sankhya no responseBody
  const m = text.match(/"(?:\$|msg|mensagem|aviso)"\s*:\s*"([^"]{5,300})"/i);
  return m ? m[1] : '';
}

async function sankhyaProcessarXml(nuArquivo, targetTop = 108, dataVencBr = '') {
  const reqBody = buildProcessarArquivoBody(nuArquivo, targetTop, dataVencBr);
  const respBody = await sankhyaJson('mgecom', 'ImportacaoXMLNotasSP.processarArquivo', reqBody);

  const check = (
    await loadRecords(
      'ImportacaoXMLNotas',
      ['NUARQUIVO', 'NUNOTA', 'STATUS', 'DETALHESIMPORTACAO'],
      `this.NUARQUIVO = ${Number(nuArquivo)}`,
      { maxPages: 1 }
    )
  )[0];

  const avisoResp = extractAvisoFromResponse(respBody);
  const det = check?.DETALHESIMPORTACAO ? String(check.DETALHESIMPORTACAO).slice(0, 350) : null;

  return {
    ok: true,
    nuNota: toNumOrNull(check?.NUNOTA),
    status: toNumOrNull(check?.STATUS),
    detalhes: det || avisoResp || null,
    respBody,
  };
}

async function sankhyaConfirmarNota(nuNota) {
  const reqBody = {
    nota: {
      confirmacaoCentralNota: 'true',
      ehPedidoWeb: 'false',
      atualizaPrecoItemPedCompra: 'false',
      compensarNotaAutomaticamente: 'false',
      ownerServiceCall: 'CentralNotas',
      NUNOTA: { $: Number(nuNota) },
    },
    clientEventList: {
      clientEvent: [
        { $: 'br.com.sankhya.actionbutton.clientconfirm' },
        { $: 'CONFIRMAR_CODEMP_SEM_INSCEST' },
      ],
    },
  };
  const readStatus = async () => {
    const rows = await loadRecords(
      'CabecalhoNota',
      ['NUNOTA', 'STATUSNOTA'],
      `this.NUNOTA = ${Number(nuNota)}`,
      { maxPages: 1 }
    );
    return rows[0]?.STATUSNOTA || null;
  };

  let lastErr = null;
  for (let tentativa = 1; tentativa <= 2; tentativa++) {
    try {
      const respBody = await sankhyaJson('mgecom', 'CACSP.confirmarNota', reqBody);
      return { ok: true, respBody };
    } catch (err) {
      lastErr = err;
      // O Sankhya às vezes devolve HTTP 500 mesmo tendo confirmado: confere o status real da nota
      const st = await readStatus().catch(() => null);
      if (st === 'L') return { ok: true, confirmedAfterError: true };
      if (tentativa === 1) await new Promise((r) => setTimeout(r, 1500));
    }
  }
  throw lastErr;
}

function formatBrDate(date = new Date()) {
  const dd = String(date.getDate()).padStart(2, '0');
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const yyyy = date.getFullYear();
  return `${dd}/${mm}/${yyyy}`;
}

function formatBrDateTime(date = new Date()) {
  const hh = String(date.getHours()).padStart(2, '0');
  const mi = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  return `${formatBrDate(date)} ${hh}:${mi}:${ss}`;
}

function ensureFullBrDateTime(val, fallback) {
  if (!val) return fallback;
  const s = String(val).trim();
  return s.includes(':') ? s : `${s} 00:00:00`;
}

async function sankhyaRenegociarTitulos(payload) {
  const {
    nufinsOriginais = [],
    codEmp = 2,
    codParc,
    codTipOper = 108,
    codTipTit = 4,
    codBco = 341,
    codCtaBcoInt = 3,
    codNat = 2060101,
    codCenCus = 50000,
    numNota = 0,
    dtVencBr,
    vlrTotal,
    historico = '',
    customRequestBody = null,
  } = payload;

  if (!nufinsOriginais.length) {
    throw new Error('Nenhum título (NUFIN) selecionado para renegociação.');
  }

  const refNufin = Number(nufinsOriginais[0]);

  // Busca metadados via CRUDServiceProvider.loadRecords (não depende de DbExplorerSP)
  const [finOrigRows, topRows] = await Promise.all([
    loadRecords(
      'Financeiro',
      [
        'NUFIN',
        'NUNOTA',
        'NUMNOTA',
        'SERIENOTA',
        'CODPARC',
        'CODEMP',
        'CODTIPOPER',
        'DHTIPOPER',
        'DTENTSAI',
        'DTPRAZO',
        'CODNAT',
        'CODCENCUS',
        'CHAVECTE',
        'CODCIDINICTE',
        'CODCIDFIMCTE',
      ],
      `this.NUFIN = ${refNufin}`,
      { maxPages: 1 }
    ),
    loadRecords(
      'TipoOperacao',
      ['CODTIPOPER', 'DHALTER'],
      `this.CODTIPOPER = ${Number(codTipOper || 108)}`,
      { orderBy: 'this.DHALTER DESC', maxPages: 1 }
    ),
  ]);

  const fOrig = finOrigRows[0] || {};
  const targetParcId = Number(codParc || fOrig.CODPARC || 0);
  const parcRows = targetParcId
    ? await loadRecords('Parceiro', ['CODPARC', 'CGC_CPF'], `this.CODPARC = ${targetParcId}`, {
        maxPages: 1,
      })
    : [];

  const now = new Date();
  const todayBr = `${formatBrDate(now)} 00:00:00`;
  const orig = {
    NUNOTA: toNumOrNull(fOrig.NUNOTA),
    NUMNOTA: toNumOrNull(fOrig.NUMNOTA),
    SERIENOTA: fOrig.SERIENOTA ?? '0',
    CODPARC: toNumOrNull(fOrig.CODPARC),
    CGC_CPF: parcRows[0]?.CGC_CPF || '',
    CODEMP: toNumOrNull(fOrig.CODEMP) ?? 2,
    DHTIPOPER_STR: fOrig.DHTIPOPER || null,
    DTENTSAI_STR: ensureFullBrDateTime(fOrig.DTENTSAI, todayBr),
    DTPRAZO_STR: ensureFullBrDateTime(fOrig.DTPRAZO, null),
    CODNAT: toNumOrNull(fOrig.CODNAT),
    CODCENCUS: toNumOrNull(fOrig.CODCENCUS),
    CHAVECTE: fOrig.CHAVECTE || '',
    CODCIDINICTE: toNumOrNull(fOrig.CODCIDINICTE),
    CODCIDFIMCTE: toNumOrNull(fOrig.CODCIDFIMCTE),
    DHTOP_TARGET: topRows[0]?.DHALTER || null,
  };

  const nowBrFull = formatBrDateTime(now);
  const vencFull = dtVencBr.includes(':') ? dtVencBr : `${dtVencBr} 00:00:00`;
  const vlrNum = Number(Number(vlrTotal).toFixed(2));
  const dhTipOperStr = orig.DHTOP_TARGET || orig.DHTIPOPER_STR || '28/08/2025 17:21:13';

  const parcelRecord = {
    NUFIN: '',
    METODOCALCIRRF: '',
    NUCAIXA: '',
    NUMOCORRENCIAS: '',
    NUMNOTA: Number(numNota || orig.NUMNOTA || 0),
    SERIENOTA: String(orig.SERIENOTA ?? '0'),
    SANGDESPDV: '',
    CODPARC: Number(codParc || orig.CODPARC),
    CGC_CPF_PARC: String(orig.CGC_CPF || ''),
    CODEMP: Number(codEmp || orig.CODEMP || 2),
    CONTABILIZADOPDD: '',
    PERTENCEAC: '',
    DESCRHISTAC: '',
    OBSERVACAOAC: '',
    RETORNADOAC: '',
    RECDESP: -1,
    PROVISAO: 'N',
    DTVENC: vencFull,
    DTNEG: todayBr,
    DHMOV: todayBr,
    CODPARCMATRIZ: '',
    DTENTSAI: orig.DTENTSAI_STR || todayBr,
    NROCESSAOFDIC: '',
    VLRDESDOBCALC: '',
    VLRDESDOB: vlrNum,
    CONTABILIZADO: 'N',
    VLRDESC: 0,
    VLRATUAL: '',
    VLRMULTA: 0,
    VLRJURO: 0,
    VLRVENDOR: 0,
    VLRALIBERAR: '',
    VLRBAIXA: 0,
    DESDOBDUPL: '',
    VLRLIQUIDO: -vlrNum,
    ATRASO: 0,
    CODHISTAC: '',
    HISTORICO: String(historico || ''),
    CODTIPOPER: Number(codTipOper || 108),
    CODTIPTIT: Number(codTipTit || 4),
    CODNAT: Number(codNat || orig.CODNAT || 2060101),
    BASEICMS: 0,
    CODCENCUS: Number(codCenCus || orig.CODCENCUS || 50000),
    CODPROJ: 0,
    NUMCONTRATO: 0,
    ORIGEM: 'E',
    CODVEND: 0,
    CODREGUA: '',
    CODCBE: '',
    AUTORIZADO: 'N',
    CARTA: '',
    CODOBSPADRAO: '',
    VALORPRESENTE: '',
    JUROSAVP: '',
    BLOQVAR: 'N',
    NUCOMPENS: '',
    INDRECEFDCONT: '',
    INFCOMPLEFDCONT: '',
    CODFUNC: '',
    CODCONTATO: '',
    PDD: '',
    CODIMOVELRURAL: '',
    RECADIANTAMENTORURAL: '',
    CONCILIADO: 'N',
    IDTRANSACAOPIX: '',
    ANTECIPADO: 'N',
    M2: '',
    NUANTBANC: '',
    CODMOEDA: 0,
    PRAZO: 0,
    VLRJUROCALC: '',
    VLRVARCAMBIAL: '',
    VLRMOEDA: 0,
    VLRMULTACALC: '',
    VLRTOTALCALC: vlrNum,
    TIPJURO: '1',
    TIPMULTA: '1',
    VLRTROCO: 0,
    VLRMULTAEMBUT: 0,
    VLRJUROEMBUT: 0,
    NUMTRANSF: '',
    CODLANC: '',
    VLRJUROLIB: 0,
    VLRMULTALIB: 0,
    DHTIPOPERBAIXA: '01/01/1998 00:00:00',
    VLRJURONEGOC: 0,
    DESCRLANCBCO: '',
    VLRMULTANEGOC: 0,
    CTABCOBAIXA: '',
    RECDESPFILTER: '',
    CODUSUBAIXA: '',
    RATEADO: 'N',
    CODTIPOPERBAIXA: 0,
    VLRMOEDABAIXA: 0,
    CODEMPBAIXA: '',
    ORDEMCARGA: 0,
    CODVEICULO: 0,
    VLRPROV: 0,
    NURENEG: '',
    RATEADOCAB: 'N',
    PARCRENEG: '',
    NUCKC: '',
    VLRICMS: 0,
    SEQCAIXA: '',
    IDLOTEFDIC: '',
    MOSTRARENEG: '',
    VLRCESSAO: '',
    CODUSU: 20,
    DTALTER: nowBrFull,
    VLRDESCEMBUT: 0,
    NUBCO: '',
    NUVERBA: '',
    DTPRAZO: orig.DTPRAZO_STR || vencFull,
    VLRLANCORIG: '',
    PIXTEF: '',
    RECEBCARTAO: '',
    VLRDESCCALC: '',
    CODUSUCOBR: '',
    CODBCO: Number(codBco || 0),
    CODCTABCOINT: codCtaBcoInt ? Number(codCtaBcoInt) : '',
    CODBARRA: '',
    TPAGNFCE: '',
    CODIGOBARRA: '',
    DESDOBRAMENTO: '1',
    NOSSONUM: '',
    NUNOTA: orig.NUNOTA || '',
    LINHADIGITAVEL: '',
    NUMREMESSA: '',
    DHTIPOPER: dhTipOperStr,
    NUMDUPL: '',
    IDUNICO: '',
    MONIOCOREM: '',
    ABATIMENTO: '',
    ABATIMENTOCAN: '',
    EMVPIX: '',
    NUPED: '',
    NUDEV: '',
    NUMNFSE: '',
    CHAVECTEREF: '',
    NUCCR: '',
    CHAVECTE: orig.CHAVECTE || '',
    CODCFO: '',
    CODLST: '',
    CODOBRA: '',
    CODCIDFIMCTE: orig.CODCIDFIMCTE ?? '',
    SEQUENCIA: 1,
    CODCIDINICTE: orig.CODCIDINICTE ?? '',
    DESCRTPAGNFCE: '',
    NUMOS: '',
    CODCC: '',
    DIGSAFRA: '',
    REGESPTRIBUT: '',
    NUAPONTA: '',
    BASEIRF: '',
    BASEINSS: '',
    ALIQICMS: 0,
    NUMBOR: '',
    INSSRETIDO: 'N',
    IRFRETIDO: 'N',
    ISSRETIDO: 'N',
    VLRINSS: 0,
    ATRASOINICIAL: 0,
    VLRIRF: 0,
    PERCDESC: 0,
    VLRISS: 0,
    VLRJUROSMAISMULTA: 0,
    PRAZOINICIAL: 0,
    TIMVENDALOTE: '',
    VLRCHEQUE: '',
    TIPMARCCHEQ: 'A',
    NOMEEMITENTE_CMC7: '',
    CGC_CPF_CMC7: '',
    CODBCO_CMC7: '',
    AGENCIA_CMC7: '',
    CONTA_CMC7: '',
    DESCALINEACHEQDEV: '',
    TIMVENDAIMV: '',
    TIMRENEGIMV: '',
    CHEQUERASTREADO_CMC7: '',
    NUCHQ: '',
    CHAVEPIX: '',
    SUBTIPOVENDA: 0,
    CARTAODESC: 0,
    NUFTC: '',
    VLRFATCARTAO: '',
    CODRECEITA: '',
    TAXAVENDAMAIS: 0,
    CODOPERACAOVENDAMAIS: '',
    VENDAMAIS: '',
    NROLOTEGNRE: '',
    REJEICAOGNRE: '',
    STATUSGNRE: '',
    CHAVENFEGNRE: '',
    TIPAPURACAO: '',
    VLRGNREDOIS: '',
    PRORROGADO: '',
    CODUSUPROR: '',
    PENDENTECRIARDESP: '',
    CODPROR: '',
    DESCOPERFIN: '',
    CUSTASPROCESSUAIS: '',
    RECEBIDO: '',
    DEPOSITOJUDICIAL: '',
    DESPADVOGADO: '',
    DESPCART: 0,
    NUMPROCADMJUDIC: '',
    EXIGEISSQN: '',
    MODELONFDES: '',
    NATUREZAOPERDES: '',
    SERIENFDES: '',
    MOTNAORETERISSQN: '',
    SITESPECIALRESP: '',
    DTVENCINIC: vencFull,
    TIMBLOQUEADA: 'N',
    TIMVLRCORRMONET: '',
    TIMVLRJUROCONTRATO: '',
    CODIPTU: '',
    TIMVLRALUGUEL: '',
    TIMVLRAMORTCONTRATO: '',
    TIMTIPOINTERMED: '',
    TIMCONTALANC: '',
    TIMESTAGIO: '',
    TIMTXADMGERALU: 'S',
    TIMREPPARCIAL: '',
    TIMFINGARANTORIG: '',
    TIMREPINTELIGENTE: '',
    TIMRESCISAOLOC: '',
    TIMORIGEM: '',
    TIMORIGRENEG: '',
    TIMPARCELA: '',
    TIMCONTRATOLOC: '',
    TIMCONTRATOLTV: '',
    TIMRENEGLOTE: '',
    TIMNEGOCIACAO: '',
    TIMNUFINORIG: '',
    TIMIMOVEL: '',
    TIMCONTRATOADM: '',
    TIMSAC: '',
    TIMFECHAMENTO: '',
    TIMFECHAMENTOALU: '',
    TIMCONTAREP: '',
    TIMNOMEADVOGADO: '',
    TIMNUMREG: '',
    TIMRENEGCANCLOTE: '',
    TIMRESCISAOLTV: '',
    BAIXAAPI: '',
    NROIMPORT: '',
    NFCOMPLFIX: '',
    NFENTSEQFIX: '',
    NUMENTSAFFIX: '',
    SERIEENTSAFFIX: '',
    NUMCOMPLFIX: '',
    SERIENOTACOMPL: '',
    TROCOPDV: '',
    AD_FLREGAUTBANCO: '',
    NUMDOCARRECAD: '',
    VLRICMSXMLCTE: '',
    AD_FLPGTOBAIXADO: 'N',
  };

  const reqBody =
    customRequestBody || {
      reneg: {
        nureneg: '',
        prefs: {
          calcDesc: '2',
          manNossoNro: 'N',
          renegConDif: 'N',
          atuMetas: 'N',
        },
        titOrigs: {
          titOrig: nufinsOriginais.map((id) => ({
            NUFIN: Number(id),
            VLRJURO: 0,
            VLRMULTA: 0,
          })),
        },
        parcels: {
          record: [parcelRecord],
        },
      },
      clientEventList: {
        clientEvent: [
          { $: 'Renegociacao.usouJurosMultaParceiro' },
          { $: 'br.com.sankhya.actionbutton.clientconfirm' },
        ],
      },
    };

  const respBody = await sankhyaJson('mgefin', 'RenegociacaoSP.renegociar', reqBody);

  // Consulta o novo NUFIN e NURENEG gerados via CRUDServiceProvider.loadRecords
  const origCheck = await loadRecords(
    'Financeiro',
    ['NUFIN', 'NURENEG'],
    `this.NUFIN = ${refNufin}`,
    { maxPages: 1 }
  );
  let nuRenegGerado = origCheck[0]?.NURENEG ? Math.abs(Number(origCheck[0].NURENEG)) : null;
  if (!nuRenegGerado) {
    const respStr = JSON.stringify(respBody || {});
    const mRen = respStr.match(/n[uú]mero\s+(\d+)/i) || respStr.match(/"nureneg"\s*:\s*"?(\d+)"?/i);
    if (mRen) nuRenegGerado = Number(mRen[1]);
  }

  let novoTitulo = null;
  if (nuRenegGerado) {
    const novos = await loadRecords(
      'Financeiro',
      ['NUFIN', 'NURENEG', 'VLRDESDOB', 'DTVENC', 'NUMNOTA'],
      `this.NURENEG = ${Number(nuRenegGerado)} AND this.RECDESP = -1`,
      { orderBy: 'this.NUFIN DESC', maxPages: 1 }
    );
    if (novos[0]) {
      novoTitulo = {
        NUFIN: toNumOrNull(novos[0].NUFIN),
        NURENEG: toNumOrNull(novos[0].NURENEG),
        VLRDESDOB: Number(novos[0].VLRDESDOB ?? vlrNum),
      };
    }
  }

  return {
    ok: true,
    nuReneg: novoTitulo?.NURENEG || nuRenegGerado,
    nuFin: novoTitulo?.NUFIN || null,
    vlrTotal: novoTitulo?.VLRDESDOB ?? vlrNum,
    respBody,
  };
}

function readJsonBody(req) {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === 'object') return Promise.resolve(req.body);
    if (typeof req.body === 'string') {
      return Promise.resolve(req.body ? JSON.parse(req.body) : {});
    }
  }
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-App-Password');
}

function sendJson(res, status, obj) {
  setCorsHeaders(res);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

async function handleApiRoute(req, res, forcedPathname = null) {
  try {
    setCorsHeaders(res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }

    // Proteção opcional por senha (caso APP_PASSWORD esteja configurada na Vercel)
    const appPassword = (process.env.APP_PASSWORD || '').trim();
    if (appPassword) {
      const provided = String(req.headers['x-app-password'] || '').trim();
      if (provided !== appPassword) {
        return sendJson(res, 401, {
          error: 'Senha de acesso inválida ou não informada.',
          code: 'APP_AUTH_REQUIRED',
        });
      }
    }

    const url = new URL(req.url || '/', `http://localhost:${PORT}`);
    const pathname = forcedPathname || url.pathname;

    if (req.method === 'GET' && pathname === '/api/status') {
      await getAccessToken();
      return sendJson(res, 200, { connected: true });
    }

    if (req.method === 'POST' && pathname === '/api/query') {
      const body = await readJsonBody(req);
      const rows = await handleStructuredQuery(body);
      return sendJson(res, 200, { rows });
    }

    if (req.method === 'POST' && pathname === '/api/save-record') {
      const { entityName, pk, fields } = await readJsonBody(req);
      const out = await saveEntityRecord(entityName, pk || {}, fields);
      return sendJson(res, 200, { ok: true, result: out });
    }

    if (req.method === 'POST' && pathname === '/api/processar-arquivo') {
      const { nuArquivo, targetTop, dataVencBr } = await readJsonBody(req);
      const out = await sankhyaProcessarXml(
        Number(nuArquivo),
        Number(targetTop || 108),
        String(dataVencBr || '')
      );
      return sendJson(res, 200, out);
    }

    if (req.method === 'POST' && pathname === '/api/confirmar-nota') {
      const { nuNota } = await readJsonBody(req);
      const out = await sankhyaConfirmarNota(Number(nuNota));
      return sendJson(res, 200, out);
    }

    if (req.method === 'POST' && pathname === '/api/renegociar') {
      const body = await readJsonBody(req);
      const out = await sankhyaRenegociarTitulos(body);
      return sendJson(res, 200, out);
    }

    return false;
  } catch (err) {
    sendJson(res, 500, { error: err.message });
    return true;
  }
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
};

if (require.main === module) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://localhost:${PORT}`);
    if (url.pathname.startsWith('/api/')) {
      const handled = await handleApiRoute(req, res);
      if (handled !== false) return;
      return sendJson(res, 404, { error: 'Rota de API não encontrada' });
    }

    const filePath = path.join(
      __dirname,
      url.pathname === '/' ? 'index.html' : path.basename(url.pathname)
    );
    const ext = path.extname(filePath);
    if (MIME_TYPES[ext] && fs.existsSync(filePath)) {
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext],
        'Cache-Control': 'no-store',
      });
      return res.end(fs.readFileSync(filePath));
    }

    sendJson(res, 404, { error: 'Rota não encontrada' });
  });

  getAccessToken()
    .then(() => {
      console.log('Conectado na API do Sankhya com sucesso usando o .env!');
    })
    .catch((err) => {
      console.error('Aviso na conexão inicial com Sankhya:', err.message);
    })
    .finally(() => {
      server.listen(PORT, () => {
        console.log(`Sistema disponível em: http://localhost:${PORT}`);
      });
    });
}

module.exports = { handleApiRoute };
