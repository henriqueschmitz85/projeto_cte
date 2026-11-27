const fs = require('node:fs');
const path = require('node:path');

function loadEnv(envPath = path.join(__dirname, '.env')) {
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex === -1) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    const value = trimmed.slice(eqIndex + 1).trim().replace(/^["']|["']$/g, '');
    if (!(key in process.env)) {
      process.env[key] = value;
    }
  }
}

loadEnv();

const { CLIENT_ID, CLIENT_SECRET, API_TOKEN, SANKHYA_BASE_URL } = process.env;

if (!CLIENT_ID || !CLIENT_SECRET || !API_TOKEN) {
  console.error('Erro: defina CLIENT_ID, CLIENT_SECRET e API_TOKEN no arquivo .env.');
  process.exit(1);
}

const BASE_URLS = SANKHYA_BASE_URL
  ? [{ name: 'Custom', url: SANKHYA_BASE_URL.replace(/\/$/, '') }]
  : [
      { name: 'Produção', url: 'https://api.sankhya.com.br' },
      { name: 'Sandbox', url: 'https://api.sandbox.sankhya.com.br' },
    ];

async function authenticate(baseUrl) {
  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
  });

  const response = await fetch(`${baseUrl}/authenticate`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
      'X-Token': API_TOKEN,
    },
    body,
  });

  const rawText = await response.text();
  let data;
  try {
    data = JSON.parse(rawText);
  } catch {
    data = { raw: rawText };
  }

  return { ok: response.ok, status: response.status, data };
}

async function testGatewayCall(baseUrl, accessToken) {
  const url = `${baseUrl}/gateway/v1/mge/service.sbr?serviceName=CRUDServiceProvider.loadRecords&outputType=json`;
  const payload = {
    serviceName: 'CRUDServiceProvider.loadRecords',
    requestBody: {
      dataSet: {
        rootEntity: 'Empresa',
        includePresentationFields: 'N',
        offsetPage: '0',
        entity: {
          fieldset: {
            list: 'CODEMP,NOMEFANTASIA',
          },
        },
      },
    },
  };

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(payload),
  });

  const rawText = await response.text();
  let data;
  try {
    data = JSON.parse(rawText);
  } catch {
    data = { raw: rawText };
  }

  return { ok: response.ok, status: response.status, data };
}

function maskToken(token) {
  if (!token || token.length < 16) return '***';
  return `${token.slice(0, 12)}...${token.slice(-6)} (len=${token.length})`;
}

async function main() {
  let authenticatedEnv = null;
  let authData = null;

  for (const env of BASE_URLS) {
    console.log(`\n[1] Testando autenticação OAuth2 em ${env.name} (${env.url}/authenticate)...`);
    const result = await authenticate(env.url);
    console.log(`    HTTP Status: ${result.status}`);

    if (result.ok && result.data?.access_token) {
      authenticatedEnv = env;
      authData = result.data;
      console.log('    Autenticação bem-sucedida!');
      console.log(`    token_type : ${authData.token_type}`);
      console.log(`    expires_in : ${authData.expires_in}s`);
      console.log(`    access_token: ${maskToken(authData.access_token)}`);
      break;
    } else {
      console.log('    Falhou:', JSON.stringify(result.data));
    }
  }

  if (!authenticatedEnv) {
    console.error('\nNão foi possível autenticar na API Sankhya.');
    process.exit(1);
  }

  console.log(`\n[2] Testando chamada de leitura no Gateway (${authenticatedEnv.name})...`);
  const gw = await testGatewayCall(authenticatedEnv.url, authData.access_token);
  console.log(`    HTTP Status: ${gw.status}`);

  if (gw.ok && gw.data?.status === '1') {
    const entities = gw.data?.responseBody?.entities;
    const total = entities?.total ?? 'N/A';
    console.log(`    Gateway respondeu com sucesso! (status=1, registros retornados na página: ${total})`);
  } else {
    console.log('    Resposta do Gateway:', JSON.stringify(gw.data, null, 2));
  }
}

main().catch((err) => {
  console.error('Erro inesperado na conexão:', err.message);
  if (err.cause) console.error('Causa:', err.cause);
  process.exit(1);
});
