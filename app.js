const STORAGE_PARTNER_TOP_KEY = 'snk_cte_partner_tops_v1';
const STORAGE_APP_PWD_KEY = 'snk_cte_app_pwd_v1';

// Usa o próprio domínio atual quando publicado na web (ex: Vercel) ou em localhost:3000;
// só força localhost:3000 se o HTML for aberto direto do disco (file://)
const API_BASE = location.protocol === 'file:' ? 'http://localhost:3000' : '';

const state = {
  topDhAlter: {},
  ctes: [],
  partners: [],
  partnerTopMap: JSON.parse(localStorage.getItem(STORAGE_PARTNER_TOP_KEY) || '{}'),
  selectedIds: new Set(),
  userCfgSynced: localStorage.getItem('snk_cte_user_cfg_synced') === '1',
};

const el = (id) => document.getElementById(id);

function log(msg) {
  const box = el('logBox');
  const time = new Date().toLocaleTimeString('pt-BR');
  box.textContent += `\n[${time}] ${msg}`;
  box.scrollTop = box.scrollHeight;
}

function toInputDate(dateObj) {
  const y = dateObj.getFullYear();
  const m = String(dateObj.getMonth() + 1).padStart(2, '0');
  const d = String(dateObj.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function setQuickRange(days) {
  if (days === 'all') {
    el('dtIni').value = '';
    el('dtFim').value = '';
    return;
  }
  const end = new Date();
  const start = new Date();
  start.setDate(end.getDate() - Number(days));
  el('dtIni').value = toInputDate(start);
  el('dtFim').value = toInputDate(end);
}

async function apiPost(path, payload, retryAuth = true) {
  let res;
  const savedPwd = localStorage.getItem(STORAGE_APP_PWD_KEY) || '';
  const headers = { 'Content-Type': 'application/json' };
  if (savedPwd) headers['X-App-Password'] = savedPwd;

  try {
    res = await fetch(`${API_BASE}${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });
  } catch {
    throw new Error(
      API_BASE
        ? 'Não foi possível conectar ao servidor local (http://localhost:3000). Verifique se "node server.js" está em execução.'
        : 'Falha de rede ao comunicar com a API do servidor.'
    );
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && data.code === 'APP_AUTH_REQUIRED' && retryAuth) {
    const pwd = prompt('Digite a senha de acesso ao sistema:');
    if (pwd !== null) {
      localStorage.setItem(STORAGE_APP_PWD_KEY, pwd.trim());
      return apiPost(path, payload, false);
    }
  }
  if (!res.ok || data.error) {
    throw new Error(data.error || `Erro HTTP ${res.status}`);
  }
  return data;
}

async function executeSql(sql) {
  const data = await apiPost('/api/query', { sql });
  return data.rows || [];
}

function formatSnkDate(raw) {
  if (!raw) return '-';
  const m = String(raw).match(/^(\d{2})(\d{2})(\d{4})(?:\s+(\d{2}:\d{2}))?/);
  if (!m) return raw;
  return m[4] ? `${m[1]}/${m[2]}/${m[3]} ${m[4]}` : `${m[1]}/${m[2]}/${m[3]}`;
}

function formatSnkDateTimeForSave(raw) {
  const m = String(raw || '').match(/^(\d{2})(\d{2})(\d{4})\s+(\d{2}:\d{2}:\d{2})/);
  if (!m) return raw;
  return `${m[1]}/${m[2]}/${m[3]} ${m[4]}`;
}

function formatCurrency(val) {
  return Number(val || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

function formatCnpj(v) {
  if (!v) return '-';
  const d = String(v).replace(/\D/g, '');
  if (d.length !== 14) return v;
  return d.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5');
}

function partnerKeyOf(row) {
  return row.CODPARC ? `PARC_${row.CODPARC}` : `EMIT_${row.XNOMEEMIT || 'SEM_PARCEIRO'}`;
}

async function loadTopMetadata() {
  if (state.topDhAlter[108] && state.topDhAlter[112]) return;
  const rows = await executeSql(`
    SELECT CODTIPOPER, DHALTER
    FROM TGFTOP t
    WHERE CODTIPOPER IN (108, 112)
      AND DHALTER = (SELECT MAX(t2.DHALTER) FROM TGFTOP t2 WHERE t2.CODTIPOPER = t.CODTIPOPER)
  `);
  for (const r of rows) {
    state.topDhAlter[r.CODTIPOPER] = formatSnkDateTimeForSave(r.DHALTER);
  }
}

async function loadCtes() {
  const btn = el('btnLoadCtes');
  const badge = el('connBadge');
  btn.disabled = true;
  btn.textContent = 'Buscando...';

  try {
    const statusFiltro = Number(el('statusFilter').value || 0);
    const dateCol = el('dateType').value === 'DHEMISS' ? 'DHEMISS' : 'DHIMPORT';
    const dtIni = el('dtIni').value;
    const dtFim = el('dtFim').value;

    const whereParts = [`TRIM(i.TIPO) = 'C'`, `i.STATUS = ${statusFiltro}`];
    if (dtIni && /^\d{4}-\d{2}-\d{2}$/.test(dtIni)) {
      whereParts.push(`i.${dateCol} >= TO_DATE('${dtIni} 00:00:00', 'YYYY-MM-DD HH24:MI:SS')`);
    }
    if (dtFim && /^\d{4}-\d{2}-\d{2}$/.test(dtFim)) {
      whereParts.push(`i.${dateCol} <= TO_DATE('${dtFim} 23:59:59', 'YYYY-MM-DD HH24:MI:SS')`);
    }

    const periodoTxt = dtIni || dtFim ? `${dtIni || '...'} até ${dtFim || '...'}` : 'sem limite de data';
    log(`Consultando CT-es (STATUS=${statusFiltro}, ${dateCol}: ${periodoTxt})...`);

    await loadTopMetadata();

    badge.textContent = 'Conectado ao Sankhya';
    badge.classList.add('online');

    const rows = await executeSql(`
      SELECT * FROM (
        SELECT
          i.NUARQUIVO,
          i.NUMNOTA,
          i.CHAVEACESSO,
          i.STATUS,
          i.CODTIPOPER,
          i.CODPARC,
          p.NOMEPARC,
          p.CGC_CPF,
          i.XNOMEEMIT,
          i.DHEMISS,
          i.DHIMPORT,
          i.VLRNOTA,
          i.NUNOTA,
          c.CODTIPOPER AS CAB_TOP,
          c.STATUSNOTA AS CAB_STATUSNOTA,
          c.CHAVENFE AS CAB_CHAVENFE,
          c.CHAVECTE AS CAB_CHAVECTE
        FROM TGFIXN i
        LEFT JOIN TGFPAR p ON p.CODPARC = i.CODPARC
        LEFT JOIN TGFCAB c ON c.NUNOTA = i.NUNOTA
        WHERE ${whereParts.join(' AND ')}
        ORDER BY i.NUARQUIVO DESC
      ) WHERE ROWNUM <= 1000
    `);

    const pMap = new Map();
    for (const r of rows) {
      const pKey = partnerKeyOf(r);
      if (!pMap.has(pKey)) {
        const defaultTop =
          state.partnerTopMap[pKey] || (Number(r.CODTIPOPER) === 112 ? 112 : 108);
        pMap.set(pKey, {
          key: pKey,
          codParc: r.CODPARC,
          nomeParc: r.NOMEPARC || `${r.XNOMEEMIT || 'Não identificado'} (sem CODPARC)`,
          cnpj: r.CGC_CPF || '',
          qtd: 0,
          vlrTotal: 0,
          topsOriginais: new Set(),
          targetTop: Number(defaultTop),
        });
      }
      const p = pMap.get(pKey);
      p.qtd += 1;
      p.vlrTotal += Number(r.VLRNOTA || 0);
      if (r.CODTIPOPER) p.topsOriginais.add(Number(r.CODTIPOPER));
    }

    state.partners = Array.from(pMap.values()).sort((a, b) => b.qtd - a.qtd);

    state.ctes = rows.map((r) => {
      const pKey = partnerKeyOf(r);
      const partner = pMap.get(pKey);
      return {
        ...r,
        pKey,
        partnerDisplay: r.CODPARC
          ? `${r.CODPARC} - ${r.NOMEPARC || r.XNOMEEMIT || ''}`
          : `${r.XNOMEEMIT || 'Sem parceiro'}`,
        targetTop: partner ? partner.targetTop : 108,
        uiStatus: r.NUNOTA
          ? `NUNOTA ${r.NUNOTA} | TOP ${r.CAB_TOP} | ${r.CAB_STATUSNOTA === 'L' ? 'Confirmada' : 'Não confirmada'}`
          : '',
        uiStatusKind: r.NUNOTA ? (r.CAB_STATUSNOTA === 'L' ? 'ok' : 'warn') : '',
      };
    });

    state.selectedIds.clear();
    el('chkSelectAll').checked = false;
    renderPartners();
    renderCtes();
    log(`Consulta concluída: ${state.ctes.length} CT-es e ${state.partners.length} parceiros encontrados.`);
  } catch (err) {
    badge.textContent = 'Erro de conexão';
    badge.classList.remove('online');
    log(`ERRO: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Buscar CT-es';
  }
}

function setPartnerTop(pKey, top) {
  const numTop = Number(top);
  state.partnerTopMap[pKey] = numTop;
  localStorage.setItem(STORAGE_PARTNER_TOP_KEY, JSON.stringify(state.partnerTopMap));

  const partner = state.partners.find((p) => p.key === pKey);
  if (partner) partner.targetTop = numTop;

  for (const c of state.ctes) {
    if (c.pKey === pKey) c.targetTop = numTop;
  }

  renderPartners();
  renderCtes();
}

function renderPartners() {
  const tbody = el('partnersBody');
  if (!state.partners.length) {
    tbody.innerHTML = '<tr><td colspan="7" class="empty">Nenhum parceiro encontrado no período selecionado.</td></tr>';
    return;
  }

  tbody.innerHTML = state.partners
    .map((p) => {
      const origBadges = Array.from(p.topsOriginais)
        .map((t) => `<span class="badge ${t === 108 ? 'badge-108' : t === 112 ? 'badge-112' : 'badge-other'}">TOP ${t}</span>`)
        .join(' ');

      return `
        <tr>
          <td>${p.codParc ?? '-'}</td>
          <td><strong>${escapeHtml(p.nomeParc)}</strong></td>
          <td>${formatCnpj(p.cnpj)}</td>
          <td class="num">${p.qtd}</td>
          <td class="num">${formatCurrency(p.vlrTotal)}</td>
          <td>${origBadges || '-'}</td>
          <td>
            <div class="top-switch">
              <button type="button" data-pkey="${escapeAttr(p.key)}" data-top="108" class="${p.targetTop === 108 ? 'active-108' : ''}">TOP 108</button>
              <button type="button" data-pkey="${escapeAttr(p.key)}" data-top="112" class="${p.targetTop === 112 ? 'active-112' : ''}">TOP 112</button>
            </div>
          </td>
        </tr>
      `;
    })
    .join('');
}

function getFilteredCtes() {
  const q = el('searchInput').value.trim().toLowerCase();
  if (!q) return state.ctes;
  return state.ctes.filter(
    (c) =>
      String(c.NUARQUIVO).includes(q) ||
      String(c.NUMNOTA || '').includes(q) ||
      String(c.CHAVEACESSO || '').toLowerCase().includes(q) ||
      String(c.partnerDisplay || '').toLowerCase().includes(q)
  );
}

function renderCtes() {
  const tbody = el('ctesBody');
  const list = getFilteredCtes();

  const total108 = state.ctes.filter((c) => c.targetTop === 108).length;
  const total112 = state.ctes.filter((c) => c.targetTop === 112).length;
  el('summaryText').textContent = `${state.ctes.length} CT-es (${total108} p/ TOP 108 · ${total112} p/ TOP 112) — Exibindo ${list.length}`;

  updateProcessButton();

  if (!list.length) {
    tbody.innerHTML = '<tr><td colspan="12" class="empty">Nenhum CT-e encontrado no período selecionado.</td></tr>';
    return;
  }

  tbody.innerHTML = list
    .map((c) => {
      const checked = state.selectedIds.has(c.NUARQUIVO) ? 'checked' : '';
      const curTop = Number(c.CODTIPOPER);
      const curBadge = curTop
        ? `<span class="badge ${curTop === 108 ? 'badge-108' : curTop === 112 ? 'badge-112' : 'badge-other'}">${curTop}</span>`
        : '-';
      const changed = curTop !== c.targetTop ? ' *' : '';
      const statusCls =
        c.uiStatusKind === 'ok' ? 'status-ok' : c.uiStatusKind === 'err' ? 'status-err' : 'status-warn';

      return `
        <tr>
          <td class="chk-col">
            <input type="checkbox" class="row-chk" data-id="${c.NUARQUIVO}" ${checked} />
          </td>
          <td>${c.NUARQUIVO}</td>
          <td><strong>${c.NUMNOTA ?? '-'}</strong></td>
          <td>${formatSnkDate(c.DHEMISS)}</td>
          <td>${formatSnkDate(c.DHIMPORT)}</td>
          <td>${escapeHtml(c.partnerDisplay)}</td>
          <td class="num">${formatCurrency(c.VLRNOTA)}</td>
          <td>${curBadge}</td>
          <td>
            <select class="row-top-select input-sm" data-id="${c.NUARQUIVO}">
              <option value="108" ${c.targetTop === 108 ? 'selected' : ''}>TOP 108${c.targetTop === 108 ? changed : ''}</option>
              <option value="112" ${c.targetTop === 112 ? 'selected' : ''}>TOP 112${c.targetTop === 112 ? changed : ''}</option>
            </select>
          </td>
          <td>
            <div class="chave-cell">
              <span title="${escapeAttr(c.CHAVEACESSO || '')}">${c.CHAVEACESSO ? `${c.CHAVEACESSO.slice(0, 10)}...${c.CHAVEACESSO.slice(-6)}` : '-'}</span>
              ${c.CHAVEACESSO ? `<button type="button" class="copy-btn" data-copy="${escapeAttr(c.CHAVEACESSO)}">Copiar</button>` : ''}
            </div>
          </td>
          <td>${c.NUNOTA ?? '-'}</td>
          <td class="${statusCls}">${escapeHtml(c.uiStatus || 'Aguardando')}</td>
        </tr>
      `;
    })
    .join('');
}

function updateProcessButton() {
  const btn = el('btnProcessSelected');
  const count = state.selectedIds.size;
  const dry = el('chkDryRun').checked;
  btn.disabled = count === 0;
  btn.textContent = dry ? `Simular Selecionados (${count})` : `Processar Selecionados (${count})`;
}

async function saveRecord(entityName, pk, fields) {
  return apiPost('/api/save-record', { entityName, pk, fields });
}

function getDataVencBr() {
  const val = el('dtVencCte')?.value || '';
  const m = val.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : '';
}

async function processSingleCte(cte, dryRun) {
  const id = cte.NUARQUIVO;
  const targetTop = Number(cte.targetTop);
  const chave = cte.CHAVEACESSO;
  const dataVencBr = getDataVencBr();

  if (!chave || chave.length !== 44) {
    throw new Error('CT-e sem chave de acesso de 44 dígitos.');
  }

  if (dryRun) {
    const steps = [];
    if (Number(cte.CODTIPOPER) !== targetTop) {
      steps.push(`alterar TGFIXN.CODTIPOPER ${cte.CODTIPOPER} -> ${targetTop}`);
    } else {
      steps.push(`manter TOP ${targetTop}`);
    }
    if (!cte.NUNOTA) steps.push(`processar XML (TOP ${targetTop})`);
    steps.push(`colar chave em CHAVENFE na Central`);
    cte.uiStatus = `[Simulação] ${steps.join(' + ')}`;
    cte.uiStatusKind = 'ok';
    log(`[SIMULAÇÃO] NUARQUIVO ${id} (CT-e ${cte.NUMNOTA}): ${steps.join(' | ')}`);
    return;
  }

  // Passo 1: Atualizar TOP na TGFIXN se necessário
  if (Number(cte.CODTIPOPER) !== targetTop) {
    log(`NUARQUIVO ${id}: alterando TOP no Portal XML de ${cte.CODTIPOPER} para ${targetTop}...`);
    await saveRecord('ImportacaoXMLNotas', { NUARQUIVO: id }, { CODTIPOPER: targetTop });
    cte.CODTIPOPER = targetTop;
  }

  // Passo 2: Processar o arquivo no Portal de XML usando o payload oficial (já enviando codTipOperCabCTe = 108 ou 112)
  let nuNota = cte.NUNOTA;
  if (!nuNota) {
    log(`NUARQUIVO ${id}: processando arquivo no Portal de XML com TOP ${targetTop}...`);
    const proc = await apiPost('/api/processar-arquivo', {
      nuArquivo: id,
      targetTop,
      dataVencBr,
    });
    nuNota = proc?.nuNota || null;

    if (!nuNota) {
      const motivo =
        proc?.detalhes ||
        `Arquivo continuou sem NUNOTA (STATUS=${proc?.status ?? '?'}). Verifique divergências (ex: NF-e de origem) no Portal XML.`;
      cte.uiStatus = motivo;
      cte.uiStatusKind = 'warn';
      log(`AVISO NUARQUIVO ${id}: ${motivo}`);
      return;
    }
    cte.NUNOTA = nuNota;
    cte.STATUS = proc.status ?? 2;
  }

  // Passo 3: Na Central de Compras (TGFCAB), colar a chave de acesso do CT-e em CHAVENFE (e CHAVECTE)
  log(`NUNOTA ${nuNota}: colando chave de acesso do CT-e em CHAVENFE na Central de Compras...`);
  await saveRecord(
    'CabecalhoNota',
    { NUNOTA: nuNota },
    {
      CHAVENFE: chave,
      CHAVECTE: chave,
    }
  );

  // Garantir que a nota na Central também fique com a TOP escolhida (108 ou 112)
  const cabCheck = await executeSql(`SELECT CODTIPOPER, STATUSNOTA FROM TGFCAB WHERE NUNOTA = ${Number(nuNota)}`);
  const currentCabTop = Number(cabCheck[0]?.CODTIPOPER || 0);
  const currentStatusNota = cabCheck[0]?.STATUSNOTA || 'P';
  let topAviso = '';
  if (currentCabTop !== targetTop && currentStatusNota !== 'L') {
    try {
      const topFields = { CODTIPOPER: targetTop };
      if (state.topDhAlter[targetTop]) {
        topFields.DHTIPOPER = state.topDhAlter[targetTop];
      }
      await saveRecord('CabecalhoNota', { NUNOTA: nuNota }, topFields);
    } catch (topErr) {
      topAviso = ` (aviso TOP: ${topErr.message})`;
    }
  }

  // Passo 4: Confirmar a nota na Central de Compras (se marcado)
  const deveConfirmar = el('chkConfirmarNota')?.checked !== false;
  if (deveConfirmar && currentStatusNota !== 'L') {
    log(`NUNOTA ${nuNota}: confirmando nota na Central de Compras...`);
    await apiPost('/api/confirmar-nota', { nuNota });
    cte.uiStatus = `Confirmado! NUNOTA ${nuNota} | TOP ${targetTop}${topAviso}`;
    cte.uiStatusKind = topAviso ? 'warn' : 'ok';
    log(`SUCESSO NUARQUIVO ${id} -> NUNOTA ${nuNota} gerado, chave colada e nota CONFIRMADA!${topAviso}`);
  } else {
    cte.uiStatus = `Gerado NUNOTA ${nuNota} | TOP ${targetTop} | Chave colada${topAviso}`;
    cte.uiStatusKind = topAviso ? 'warn' : 'ok';
    log(`SUCESSO NUARQUIVO ${id} -> NUNOTA ${nuNota} gerado na Central de Compras!${topAviso}`);
  }
}

async function processSelected() {
  const selected = state.ctes.filter((c) => state.selectedIds.has(c.NUARQUIVO));
  if (!selected.length) return;

  const dryRun = el('chkDryRun').checked;
  if (!dryRun) {
    const ok = confirm(
      `Confirma processar ${selected.length} CT-e(s) no Sankhya?\n\n` +
        `- Ajustar TOP (108/112) conforme configurado\n` +
        `- Processar o XML no Portal\n` +
        `- Preencher CHAVENFE com a chave do CT-e na Central de Compras (sem confirmar a nota)`
    );
    if (!ok) return;
  }

  el('btnProcessSelected').disabled = true;
  let okCount = 0;
  let errCount = 0;

  for (const cte of selected) {
    try {
      cte.uiStatus = 'Processando...';
      cte.uiStatusKind = 'warn';
      renderCtes();
      await processSingleCte(cte, dryRun);
      okCount += 1;
    } catch (err) {
      errCount += 1;
      cte.uiStatus = `Erro: ${err.message}`;
      cte.uiStatusKind = 'err';
      log(`ERRO NUARQUIVO ${cte.NUARQUIVO}: ${err.message}`);
    }
    renderCtes();
  }

  updateProcessButton();
  log(`Finalizado: ${okCount} concluído(s), ${errCount} erro(s).`);
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function escapeAttr(str) {
  return escapeHtml(str).replace(/'/g, '&#39;');
}

// Eventos
el('btnLoadCtes').addEventListener('click', loadCtes);
el('statusFilter').addEventListener('change', loadCtes);
el('dateType').addEventListener('change', loadCtes);
el('searchInput').addEventListener('input', renderCtes);
el('chkDryRun').addEventListener('change', updateProcessButton);
el('btnProcessSelected').addEventListener('click', processSelected);
el('btnClearLog').addEventListener('click', () => {
  el('logBox').textContent = 'Log limpo.';
});

document.querySelector('.quick-dates').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-range]');
  if (!btn) return;
  setQuickRange(btn.dataset.range);
  loadCtes();
});

el('btnAll108').addEventListener('click', () => {
  for (const p of state.partners) state.partnerTopMap[p.key] = 108;
  localStorage.setItem(STORAGE_PARTNER_TOP_KEY, JSON.stringify(state.partnerTopMap));
  state.partners.forEach((p) => (p.targetTop = 108));
  state.ctes.forEach((c) => (c.targetTop = 108));
  renderPartners();
  renderCtes();
});

el('btnAll112').addEventListener('click', () => {
  for (const p of state.partners) state.partnerTopMap[p.key] = 112;
  localStorage.setItem(STORAGE_PARTNER_TOP_KEY, JSON.stringify(state.partnerTopMap));
  state.partners.forEach((p) => (p.targetTop = 112));
  state.ctes.forEach((c) => (c.targetTop = 108 === 112 ? 108 : 112));
  renderPartners();
  renderCtes();
});

el('partnersBody').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-pkey]');
  if (!btn) return;
  setPartnerTop(btn.dataset.pkey, Number(btn.dataset.top));
});

el('chkSelectAll').addEventListener('change', (e) => {
  const visible = getFilteredCtes();
  if (e.target.checked) {
    visible.forEach((c) => state.selectedIds.add(c.NUARQUIVO));
  } else {
    visible.forEach((c) => state.selectedIds.delete(c.NUARQUIVO));
  }
  renderCtes();
});

el('ctesBody').addEventListener('change', (e) => {
  if (e.target.classList.contains('row-chk')) {
    const id = Number(e.target.dataset.id);
    if (e.target.checked) state.selectedIds.add(id);
    else state.selectedIds.delete(id);
    updateProcessButton();
  } else if (e.target.classList.contains('row-top-select')) {
    const id = Number(e.target.dataset.id);
    const cte = state.ctes.find((c) => c.NUARQUIVO === id);
    if (cte) cte.targetTop = Number(e.target.value);
    renderCtes();
  }
});

el('ctesBody').addEventListener('click', async (e) => {
  const btn = e.target.closest('.copy-btn');
  if (!btn) return;
  await navigator.clipboard.writeText(btn.dataset.copy);
  const old = btn.textContent;
  btn.textContent = 'Copiado!';
  setTimeout(() => (btn.textContent = old), 1200);
});

// =========================================================================
// NAVEGAÇÃO ENTRE ABAS (1. Portal XML | 2. Renegociação de Faturas PDF)
// =========================================================================
el('mainTabs')?.addEventListener('click', (e) => {
  const btn = e.target.closest('.nav-tab');
  if (!btn) return;
  const target = btn.dataset.tab;
  document.querySelectorAll('.nav-tab').forEach((b) => b.classList.toggle('active', b === btn));
  el('tabXml').classList.toggle('hidden', target !== 'tabXml');
  el('tabReneg').classList.toggle('hidden', target !== 'tabReneg');
});

// =========================================================================
// MÓDULO 2: RENEGOCIAÇÃO DE FATURAS DAS TRANSPORTADORAS (PDF)
// =========================================================================
if (window.pdfjsLib) {
  window.pdfjsLib.GlobalWorkerOptions.workerSrc =
    'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
}

const renegState = {
  cnpjCarrier: '',
  cnpjRaiz: '',
  vlrPdfTotal: 0,
  dtVencIso: '',
  numFaturaDoc: '',
  items: [], // [{ idx, numCte, chave, vlrPdf, snk: { NUFIN, NUNOTA, VLRDESDOB, CODPARC, NOMEPARC, CODEMP, CODCENCUS, DTVENC, NURENEG, DHBAIXA } | null, selected }]
};

function parseBrMoney(str) {
  if (!str) return 0;
  const clean = String(str).replace(/\./g, '').replace(',', '.').trim();
  const n = Number(clean);
  return Number.isFinite(n) ? n : 0;
}

async function extractLinesFromPdf(file) {
  if (!window.pdfjsLib) {
    throw new Error('Biblioteca PDF.js não carregou. Verifique a conexão com a internet.');
  }
  const buf = await file.arrayBuffer();
  const pdf = await window.pdfjsLib.getDocument({ data: buf }).promise;
  const allLines = [];

  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p);
    const content = await page.getTextContent();

    // Agrupa itens pela coordenada Y (mesma linha visual no PDF)
    const buckets = [];
    for (const item of content.items) {
      const text = (item.str || '').trim();
      if (!text) continue;
      const x = item.transform[4];
      const y = item.transform[5];
      let row = buckets.find((b) => Math.abs(b.y - y) <= 3.2);
      if (!row) {
        row = { y, cells: [] };
        buckets.push(row);
      }
      row.cells.push({ x, text });
    }

    buckets.sort((a, b) => b.y - a.y);
    for (const row of buckets) {
      row.cells.sort((a, b) => a.x - b.x);
      allLines.push(row.cells.map((c) => c.text).join(' '));
    }
  }
  return allLines;
}

function parseCarrierInvoiceText(lines) {
  const fullText = lines.join('\n');
  const OWN_ROOT_CNPJS = new Set(['26473274']); // UPMAIS

  // 1. Procura chaves de acesso CT-e de 44 dígitos (modelo 57, ex: Alfa Transportes)
  const itemsMap = new Map();
  let carrierCnpj = '';

  const keyWithPrefixRegex = /(?:(\d{1,3})\/0*(\d{4,10})\s+(\d{1,3}(?:\.\d{3})*,\d{2})\s+)?\b(\d{44})\b/g;
  let km;
  while ((km = keyWithPrefixRegex.exec(fullText)) !== null) {
    const chave = km[4];
    if (chave.slice(20, 22) !== '57') continue; // Modelo 57 = CT-e
    const numCte = Number(chave.slice(25, 34));
    const vlrPdf = km[3] ? parseBrMoney(km[3]) : 0;
    if (!carrierCnpj) carrierCnpj = chave.slice(6, 20);
    if (!itemsMap.has(numCte)) {
      itemsMap.set(numCte, { numCte, chave, vlrPdf });
    }
  }

  // 2. Se não tinha chaves de 44 dígitos, testa layout SSW (ex: TW Transportes) e Tabular (ex: Ouro Negro)
  if (itemsMap.size === 0) {
    for (const line of lines) {
      // Layout SSW: "2 01511630 23/11/26 79391157000145 MISERVI ... 130,53"
      const sswMatch = line.match(
        /^\s*\d{1,3}\s+0*(\d{4,10})\s+\d{2}\/\d{2}\/\d{2,4}\s+\d{11,14}\b.*?\s(\d{1,3}(?:\.\d{3})*,\d{2})\s*$/
      );
      if (sswMatch) {
        const numCte = Number(sswMatch[1]);
        const vlrPdf = parseBrMoney(sswMatch[2]);
        if (!itemsMap.has(numCte)) itemsMap.set(numCte, { numCte, chave: '', vlrPdf });
        continue;
      }

      // Layout Ouro Negro: "8 71692 20 119186 60,43 7,25 WB SERVICOS ... C"
      const ouroMatch = line.match(
        /^\s*\d{1,3}\s+0*(\d{4,10})\s+\d+(?:,\d+)?\s+\d+\s+(\d{1,3}(?:\.\d{3})*,\d{2})\s+\d{1,3}(?:\.\d{3})*,\d{2}\s+/
      );
      if (ouroMatch) {
        const numCte = Number(ouroMatch[1]);
        const vlrPdf = parseBrMoney(ouroMatch[2]);
        if (!itemsMap.has(numCte)) itemsMap.set(numCte, { numCte, chave: '', vlrPdf });
      }
    }
  }

  // 3. Identifica CNPJ da Transportadora nos cabeçalhos se ainda não veio da chave de 44 dígitos
  if (!carrierCnpj) {
    for (const line of lines) {
      // Ignora linhas de tabela SSW (que começam com série + CT-e + data) e linhas de Pagador/Sacado
      if (/^\s*\d{1,3}\s+\d{5,10}\s+\d{2}\/\d{2}\/\d{2,4}/.test(line)) continue;
      if (/Pagador|Sacado/i.test(line) && !/Benefici|Favorecido/i.test(line)) continue;

      const cnpjMatches = line.match(/(?:\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}|\b\d{14}\b)/g) || [];
      for (const raw of cnpjMatches) {
        const digits = raw.replace(/\D/g, '');
        if (digits.length === 14 && !OWN_ROOT_CNPJS.has(digits.slice(0, 8))) {
          carrierCnpj = digits;
          break;
        }
      }
      if (carrierCnpj) break;
    }
  }

  // 4. Extrai Valor Total da Fatura (prioriza Linha Digitável de 47 dígitos do boleto — exata em todos os bancos!)
  let vlrPdfTotal = 0;
  const boletoMatch = fullText.match(
    /\b\d{5}\.\d{5}\s+\d{5}[\.\s]\d{6}\s+\d{5}\.\d{6}\s+\d\s+\d{4}(\d{10})\b/
  );
  if (boletoMatch) {
    vlrPdfTotal = Number(boletoMatch[1]) / 100;
  } else {
    const valLabel = fullText.match(
      /(?:Valor\s+(?:do\s+)?Documento|Valor\s+a\s+pagar|VALOR\s+TOTAL|Valor:)[\s\S]{0,40}?(\d{1,3}(?:\.\d{3})*,\d{2})/i
    );
    if (valLabel) vlrPdfTotal = parseBrMoney(valLabel[1]);
  }
  const itemsList = Array.from(itemsMap.values());
  if (!vlrPdfTotal && itemsList.length > 0) {
    vlrPdfTotal = Number(itemsList.reduce((acc, it) => acc + (it.vlrPdf || 0), 0).toFixed(2));
  }

  // 5. Extrai Data de Vencimento
  let dtVencIso = '';
  const vencPatterns = [
    /(?:Vencto|Data\s+do\s+Vencimento|Vencimento)\s*:?\s*(\d{2})\/(\d{2})\/(\d{4})/i,
    /Vencimento[\s\S]{0,80}?(\d{2})\/(\d{2})\/(\d{4})/i,
  ];
  for (const rx of vencPatterns) {
    const m = fullText.match(rx);
    if (m) {
      dtVencIso = `${m[3]}-${m[2]}-${m[1]}`;
      break;
    }
  }

  // 6. Extrai Nº Fatura / Documento
  let numFaturaDoc = '';
  const fatMatch =
    fullText.match(/FATURA\s*N[º°o]?\s*:?\s*(\d{3,12})/i) ||
    fullText.match(/Fat\s*:\s*(?:\d{1,2}\s+)?(\d{3,12})/i) ||
    fullText.match(/N(?:ro|º|o)?\.?\s*(?:do\s+)?Documento\s*:?\s*(?:\d{1,5}\s+)?(\d{3,15})/i);
  if (fatMatch) {
    numFaturaDoc = fatMatch[1];
  }

  return {
    carrierCnpj,
    cnpjRaiz: carrierCnpj ? carrierCnpj.slice(0, 8) : '',
    vlrPdfTotal,
    dtVencIso,
    numFaturaDoc,
    items: itemsList,
  };
}

async function handlePdfUpload(file) {
  if (!file) return;
  el('pdfFileName').textContent = `Lendo arquivo: ${file.name}...`;
  el('renegResultBanner').classList.add('hidden');
  renegState.lastSuccess = null;

  try {
    log(`Lendo fatura PDF "${file.name}"...`);
    const lines = await extractLinesFromPdf(file);
    const parsed = parseCarrierInvoiceText(lines);

    if (!parsed.items.length) {
      throw new Error('Não foi possível identificar números/chaves de CT-e neste PDF.');
    }
    if (!parsed.cnpjRaiz) {
      throw new Error('Não foi possível identificar o CNPJ da transportadora no PDF.');
    }

    renegState.cnpjCarrier = parsed.carrierCnpj;
    renegState.cnpjRaiz = parsed.cnpjRaiz;
    renegState.vlrPdfTotal = parsed.vlrPdfTotal;
    renegState.dtVencIso = parsed.dtVencIso;
    renegState.numFaturaDoc = parsed.numFaturaDoc;

    el('pdfFileName').textContent = `${file.name} — ${parsed.items.length} CT-e(s) lidos`;
    if (parsed.dtVencIso) el('renDtVenc').value = parsed.dtVencIso;

    // Se o número da fatura caber em NUMBER(9) do Sankhya usa ele; senão usa o nº do 1º CT-e (padrão visto nas renegociações da Alfa)
    const docNum = Number(parsed.numFaturaDoc || 0);
    el('renNumNota').value =
      docNum > 0 && docNum <= 999999999 ? docNum : parsed.items[0]?.numCte || '';
    el('renHistorico').value = parsed.numFaturaDoc ? `Fatura ${parsed.numFaturaDoc}` : '';

    log(
      `PDF interpretado: CNPJ raiz ${parsed.cnpjRaiz} | ${parsed.items.length} CT-es | Valor Fatura: ${formatCurrency(parsed.vlrPdfTotal)} | Venc: ${parsed.dtVencIso || '-'}`
    );

    await matchRenegItemsInSankhya(parsed.items, parsed.cnpjRaiz);
  } catch (err) {
    el('pdfFileName').textContent = `Erro ao ler ${file.name}: ${err.message}`;
    log(`ERRO PDF: ${err.message}`);
    alert(err.message);
  }
}

async function matchRenegItemsInSankhya(pdfItems, cnpjRaiz) {
  log(`Consultando títulos financeiros (TGFFIN) da transportadora no Sankhya...`);

  // Divide em blocos de até 200 números de CT-e para consulta segura no Oracle
  const nums = pdfItems.map((it) => Number(it.numCte)).filter((n) => n > 0);
  const snkRows = [];
  for (let i = 0; i < nums.length; i += 200) {
    const chunk = nums.slice(i, i + 200);
    const rows = await executeSql(`
      SELECT
        f.NUFIN,
        f.NUNOTA,
        f.NUMNOTA,
        f.NURENEG,
        f.RECDESP,
        f.DHBAIXA,
        f.VLRDESDOB,
        f.DTVENC,
        f.CODEMP,
        f.CODPARC,
        p.NOMEPARC,
        p.CGC_CPF,
        f.CODTIPOPER,
        f.CODCENCUS,
        c.CHAVECTE,
        CASE WHEN f.NURENEG IS NOT NULL THEN (
          SELECT MAX(f2.NUFIN) FROM TGFFIN f2 WHERE f2.NURENEG = ABS(f.NURENEG) AND f2.RECDESP = -1
        ) ELSE NULL END AS NUFIN_GERADO
      FROM TGFFIN f
      JOIN TGFPAR p ON p.CODPARC = f.CODPARC
      LEFT JOIN TGFCAB c ON c.NUNOTA = f.NUNOTA
      WHERE SUBSTR(p.CGC_CPF, 1, 8) = '${cnpjRaiz}'
        AND f.NUMNOTA IN (${chunk.join(',')})
      ORDER BY CASE WHEN f.RECDESP = -1 AND f.DHBAIXA IS NULL AND f.NURENEG IS NULL THEN 0 ELSE 1 END, f.NUFIN DESC
    `);
    snkRows.push(...rows);
  }

  // Associa cada CT-e do PDF ao título correspondente no Sankhya
  const usedNufins = new Set();
  const cencusFreq = new Map();
  let carrierLabel = '';

  renegState.items = pdfItems.map((it, idx) => {
    const candidates = snkRows.filter((r) => {
      if (usedNufins.has(r.NUFIN)) return false;
      if (it.chave && r.CHAVECTE) return r.CHAVECTE === it.chave;
      return Number(r.NUMNOTA) === Number(it.numCte);
    });

    const match = candidates[0] || null;
    if (match) {
      usedNufins.add(match.NUFIN);
      if (!carrierLabel) carrierLabel = `${match.CODPARC} - ${match.NOMEPARC} (CNPJ ${formatCnpj(match.CGC_CPF)})`;
      if (match.CODCENCUS) {
        cencusFreq.set(match.CODCENCUS, (cencusFreq.get(match.CODCENCUS) || 0) + 1);
      }
    }

    const isOpen = Boolean(
      match && Number(match.RECDESP) === -1 && !match.DHBAIXA && !match.NURENEG
    );

    return {
      idx,
      numCte: it.numCte,
      chave: it.chave,
      vlrPdf: it.vlrPdf,
      snk: match,
      isOpen,
      selected: isOpen,
    };
  });

  // Preenche o Centro de Resultado mais frequente dos títulos encontrados
  let bestCenCus = 50000;
  let bestCount = 0;
  for (const [cc, cnt] of cencusFreq.entries()) {
    if (cnt > bestCount) {
      bestCenCus = cc;
      bestCount = cnt;
    }
  }
  el('renCodCenCus').value = bestCenCus;
  el('renegPartnerInfo').textContent = carrierLabel
    ? `Parceiro no Sankhya: ${carrierLabel}`
    : `CNPJ raiz no PDF: ${cnpjRaiz} (nenhum título localizado ainda)`;

  renderRenegTable();
  log(`Cruzamento finalizado: ${renegState.items.filter((x) => x.isOpen).length} de ${renegState.items.length} CT-e(s) disponíveis em aberto no Financeiro.`);
}

function renderRenegTable() {
  const tbody = el('renegRowsBody');
  const items = renegState.items;

  const openItems = items.filter((x) => x.isOpen);
  const selectedItems = items.filter((x) => x.selected && x.snk);
  const sumSnk = Number(
    selectedItems.reduce((acc, x) => acc + Number(x.snk.VLRDESDOB || 0), 0).toFixed(2)
  );

  el('kpiQtdPdf').textContent = String(items.length);
  el('kpiQtdSnk').textContent = `${openItems.length} / ${items.length}`;
  el('kpiVlrPdf').textContent = formatCurrency(renegState.vlrPdfTotal);
  el('kpiVlrSnk').textContent = formatCurrency(
    renegState.lastSuccess && selectedItems.length === 0
      ? renegState.lastSuccess.vlrTotal
      : sumSnk
  );

  const badge = el('renegDiffBadge');
  const diff = Number((sumSnk - renegState.vlrPdfTotal).toFixed(2));
  if (!items.length) {
    badge.className = 'badge badge-other';
    badge.textContent = 'Aguardando PDF';
  } else if (renegState.lastSuccess && selectedItems.length === 0) {
    badge.className = 'badge badge-108';
    badge.textContent = `✔ Renegociação concluída — NU Gerada: ${renegState.lastSuccess.nuFin}`;
  } else if (Math.abs(diff) <= 0.02 && selectedItems.length === items.length) {
    badge.className = 'badge badge-108';
    badge.textContent = 'Valores e CT-es conferem 100%!';
  } else {
    badge.className = 'badge badge-112';
    badge.textContent = `Diferença: ${formatCurrency(diff)}`;
  }

  const btn = el('btnExecutarReneg');
  btn.disabled = selectedItems.length === 0;
  btn.textContent =
    renegState.lastSuccess && selectedItems.length === 0
      ? `Concluído (NU ${renegState.lastSuccess.nuFin})`
      : `Renegociar Títulos (${selectedItems.length})`;

  if (!items.length) {
    tbody.innerHTML = '<tr><td colspan="9" class="empty">Importe um PDF de fatura acima para listar os CT-es.</td></tr>';
    return;
  }

  tbody.innerHTML = items
    .map((it) => {
      const s = it.snk;
      let sitHtml = '<span class="status-err">Não encontrado (importe o XML antes)</span>';
      if (s) {
        if (it.isOpen) {
          const vlrDiff = it.vlrPdf && Math.abs(Number(s.VLRDESDOB) - it.vlrPdf) > 0.02;
          sitHtml = vlrDiff
            ? `<span class="status-warn">Em aberto (valor diverge do PDF)</span>`
            : `<span class="status-ok">Em aberto — Pronto</span>`;
        } else if (s.NURENEG) {
          const absReneg = Math.abs(Number(s.NURENEG));
          const nuGerada =
            s.NUFIN_GERADO ||
            (renegState.lastSuccess?.nuReneg === absReneg ? renegState.lastSuccess?.nuFin : null);
          if (renegState.lastSuccess && absReneg === Number(renegState.lastSuccess.nuReneg)) {
            sitHtml = `<span class="status-ok">✔ Renegociado com sucesso — NU: ${nuGerada ?? '-'}</span>`;
          } else {
            sitHtml = `<span class="status-warn">Já renegociado — NU: ${nuGerada ?? '-'} (Reneg. ${absReneg})</span>`;
          }
        } else if (s.DHBAIXA) {
          sitHtml = `<span class="status-warn">Já baixado</span>`;
        } else {
          sitHtml = `<span class="status-warn">Indisponível (RECDESP=${s.RECDESP})</span>`;
        }
      }

      return `
        <tr>
          <td class="chk-col">
            <input type="checkbox" class="ren-row-chk" data-idx="${it.idx}" ${it.selected ? 'checked' : ''} ${it.isOpen ? '' : 'disabled'} />
          </td>
          <td><strong>${it.numCte}</strong></td>
          <td class="num">${it.vlrPdf ? formatCurrency(it.vlrPdf) : '-'}</td>
          <td>${s?.NUFIN ?? '-'}</td>
          <td>${s?.NUNOTA ?? '-'}</td>
          <td>${s ? escapeHtml(`${s.CODPARC} - ${s.NOMEPARC}`) : '-'}</td>
          <td class="num">${s ? formatCurrency(s.VLRDESDOB) : '-'}</td>
          <td>${s ? formatSnkDate(s.DTVENC) : '-'}</td>
          <td>${sitHtml}</td>
        </tr>
      `;
    })
    .join('');
}

async function executarRenegociacao() {
  const selected = renegState.items.filter((x) => x.selected && x.snk);
  if (!selected.length) return;

  // Verifica se há mais de um CODPARC diferente (parâmetro RENEGPARCDIF = N no Sankhya)
  const distinctParcs = Array.from(new Set(selected.map((x) => x.snk.CODPARC)));
  if (distinctParcs.length > 1) {
    alert(
      `Atenção: os títulos selecionados pertencem a mais de um código de parceiro (${distinctParcs.join(', ')}). O Sankhya exige mesmo parceiro na renegociação.`
    );
    return;
  }

  const dtVencVal = el('renDtVenc').value;
  const m = dtVencVal.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) {
    alert('Informe a Data de Vencimento da fatura.');
    return;
  }
  const dtVencBr = `${m[3]}/${m[2]}/${m[1]}`;
  const vlrTotal = Number(
    selected.reduce((acc, x) => acc + Number(x.snk.VLRDESDOB || 0), 0).toFixed(2)
  );
  const firstSnk = selected[0].snk;

  const ok = confirm(
    `Confirma a Renegociação no Sankhya?\n\n` +
      `Parceiro: ${firstSnk.CODPARC} - ${firstSnk.NOMEPARC}\n` +
      `Títulos (CT-es): ${selected.length}\n` +
      `Valor Total: ${formatCurrency(vlrTotal)}\n` +
      `Novo Vencimento: ${dtVencBr}`
  );
  if (!ok) return;

  const btn = el('btnExecutarReneg');
  btn.disabled = true;
  btn.textContent = 'Renegociando...';

  try {
    log(`Enviando renegociação de ${selected.length} título(s) no valor total de ${formatCurrency(vlrTotal)}...`);
    const res = await apiPost('/api/renegociar', {
      nufinsOriginais: selected.map((x) => x.snk.NUFIN),
      codEmp: firstSnk.CODEMP || 2,
      codParc: firstSnk.CODPARC,
      codTipOper: 108,
      codTipTit: Number(el('renCodTipTit')?.value || 4),
      codBco: Number(el('renCodBco').value || 341),
      codCtaBcoInt: Number(el('renCodCta').value || 3),
      codNat: Number(el('renCodNat').value || 2060101),
      codCenCus: Number(el('renCodCenCus').value || 50000),
      numNota: Number(el('renNumNota').value || firstSnk.NUMNOTA || 0),
      dtVencBr,
      vlrTotal,
      historico: el('renHistorico').value.trim(),
    });

    renegState.lastSuccess = {
      nuFin: res.nuFin,
      nuReneg: Number(res.nuReneg || 0),
      vlrTotal: res.vlrTotal ?? vlrTotal,
    };

    el('resNuFin').textContent = res.nuFin ?? 'Consulte no Financeiro';
    el('resNuReneg').textContent = res.nuReneg ?? '-';
    el('resVlrTotal').textContent = formatCurrency(res.vlrTotal ?? vlrTotal);
    el('renegResultBanner').classList.remove('hidden');

    log(
      `SUCESSO NA RENEGOCIAÇÃO! NUFIN Gerado (NU): ${res.nuFin} | Nº Renegociação: ${res.nuReneg} | Valor Total: ${formatCurrency(res.vlrTotal ?? vlrTotal)}`
    );

    // Recarrega o status dos títulos no Sankhya para exibir a NU gerada em cada linha
    await matchRenegItemsInSankhya(renegState.items, renegState.cnpjRaiz);

    el('renegResultBanner').scrollIntoView({ behavior: 'smooth', block: 'center' });
    alert(
      `Renegociação realizada com sucesso!\n\n` +
        `NU Gerada (NUFIN): ${res.nuFin}\n` +
        `Nº Renegociação: ${res.nuReneg}\n` +
        `Valor Total: ${formatCurrency(res.vlrTotal ?? vlrTotal)}`
    );
  } catch (err) {
    log(`ERRO NA RENEGOCIAÇÃO: ${err.message}`);
    alert(`Erro ao renegociar no Sankhya:\n${err.message}`);
  } finally {
    renderRenegTable();
  }
}

// Eventos da Aba 2 (PDF + Renegociação)
el('pdfInput')?.addEventListener('change', (e) => {
  const f = e.target.files?.[0];
  if (f) handlePdfUpload(f);
});

const dropZone = el('pdfDropZone');
if (dropZone) {
  dropZone.addEventListener('click', () => el('pdfInput').click());
  dropZone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropZone.classList.add('dragover');
  });
  dropZone.addEventListener('dragleave', () => dropZone.classList.remove('dragover'));
  dropZone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropZone.classList.remove('dragover');
    const f = e.dataTransfer?.files?.[0];
    if (f) handlePdfUpload(f);
  });
}

el('btnClearReneg')?.addEventListener('click', () => {
  renegState.items = [];
  renegState.vlrPdfTotal = 0;
  renegState.lastSuccess = null;
  el('pdfInput').value = '';
  el('pdfFileName').textContent = 'Nenhum arquivo selecionado';
  el('renegResultBanner').classList.add('hidden');
  el('renegPartnerInfo').textContent = 'Importe um PDF para carregar os dados da transportadora.';
  renderRenegTable();
});

el('chkRenegAll')?.addEventListener('change', (e) => {
  for (const it of renegState.items) {
    if (it.isOpen) it.selected = e.target.checked;
  }
  renderRenegTable();
});

el('renegRowsBody')?.addEventListener('change', (e) => {
  if (!e.target.classList.contains('ren-row-chk')) return;
  const idx = Number(e.target.dataset.idx);
  const item = renegState.items.find((x) => x.idx === idx);
  if (item && item.isOpen) {
    item.selected = e.target.checked;
    renderRenegTable();
  }
});

el('btnExecutarReneg')?.addEventListener('click', executarRenegociacao);

// Inicializa Dt. Vencimento padrão (31/12 do ano atual, editável na tela) e últimos 7 dias
el('dtVencCte').value = `${new Date().getFullYear()}-12-31`;
setQuickRange(7);
loadCtes();
