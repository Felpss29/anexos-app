import express from 'express';
import cors from 'cors';
import { google } from 'googleapis';
import { Readable } from 'stream';

const app = express();
app.use(cors());
app.use(express.json({ limit: '50mb' }));

// IDs da Planilha e Pasta do Drive
const PLANILHA_LOG_ID = "14jkQX1qwmJ9FE1z0ICLmhfdmipEtd_U7IoYYX8qs-mg";
const PASTA_RAIZ_DESTINO_ID = "1BH8wH3X9KGc77vjpUdnDi_fj18aXlcat";

// Configuração de Autenticação do Google
// Em produção (nuvem), as credenciais vêm da variável de ambiente GOOGLE_CREDENTIALS
// Em local, continua lendo o arquivo credentials.json
let authClient;
try {
  let credentials;
  if (process.env.GOOGLE_CREDENTIALS) {
    credentials = JSON.parse(process.env.GOOGLE_CREDENTIALS);
    const auth = new google.auth.GoogleAuth({
      credentials,
      scopes: [
        'https://www.googleapis.com/auth/drive',
        'https://www.googleapis.com/auth/spreadsheets'
      ]
    });
    authClient = auth;
  } else {
    // Fallback para desenvolvimento local
    const { createRequire } = await import('module');
    const require = createRequire(import.meta.url);
    credentials = require('./credentials.json');
    const auth = new google.auth.GoogleAuth({
      credentials,
      scopes: [
        'https://www.googleapis.com/auth/drive',
        'https://www.googleapis.com/auth/spreadsheets'
      ]
    });
    authClient = auth;
  }
} catch (e) {
  console.error("Erro ao carregar credenciais:", e.message);
}

const drive = google.drive({ version: 'v3', auth: authClient });
const sheets = google.sheets({ version: 'v4', auth: authClient });

app.get('/api/config', async (req, res) => {
  try {
    const configResponse = await sheets.spreadsheets.values.get({
      spreadsheetId: PLANILHA_LOG_ID,
      range: 'CONFIG!A:B',
    });
    
    let mapaContas = {};
    let obrasSet = new Set();
    const rowsConfig = configResponse.data.values || [];
    
    // Pula cabeçalho
    for (let i = 1; i < rowsConfig.length; i++) {
      let conta = rowsConfig[i][0] ? rowsConfig[i][0].toString().trim() : "";
      let obra = rowsConfig[i][1] ? rowsConfig[i][1].toString().trim() : "";
      
      if (conta && obra) mapaContas[conta] = obra;
      if (obra) obrasSet.add(obra);
    }
    
    let existentes = [];
    try {
      const logResponse = await sheets.spreadsheets.values.get({
        spreadsheetId: PLANILHA_LOG_ID,
        range: 'LOG_PAG!A:G',
      });
      const rowsLog = logResponse.data.values || [];
      // 0=Carimbo, 1=Mes/Ano, 2=Obra, 3=Data, 4=Credor, 5=Valor, 6=URL
      for (let i = 1; i < rowsLog.length; i++) {
        let dataEf = rowsLog[i][3] ? rowsLog[i][3].toString().trim() : "";
        let credor = rowsLog[i][4] ? rowsLog[i][4].toString().trim() : "";
        let valor = rowsLog[i][5] ? rowsLog[i][5].toString().trim() : "";
        
        if (dataEf && credor && valor) {
          existentes.push(`${dataEf}|${credor}|${valor}`);
        }
      }
    } catch (e) {
      console.log("Aba LOG_PAG ainda não existe ou vazia.");
    }
    
    res.json({
      mapaContas,
      obras: Array.from(obrasSet).sort(),
      existentes
    });
    
  } catch (error) {
    console.error("Erro ao obter configurações:", error);
    res.status(500).json({ error: error.message });
  }
});

function getNomeMes(mesIndex) {
  const meses = ["Janeiro", "Fevereiro", "Março", "Abril", "Maio", "Junho", "Julho", "Agosto", "Setembro", "Outubro", "Novembro", "Dezembro"];
  return meses[mesIndex];
}

async function getOrCreateFolder(parentFolderId, folderName) {
  const query = `'${parentFolderId}' in parents and name='${folderName}' and mimeType='application/vnd.google-apps.folder' and trashed=false`;
  const response = await drive.files.list({ 
    q: query, 
    fields: 'files(id, name)',
    supportsAllDrives: true,
    includeItemsFromAllDrives: true
  });
  
  if (response.data.files.length > 0) {
    return response.data.files[0].id;
  } else {
    const fileMetadata = {
      name: folderName,
      mimeType: 'application/vnd.google-apps.folder',
      parents: [parentFolderId]
    };
    const folder = await drive.files.create({
      resource: fileMetadata,
      fields: 'id',
      supportsAllDrives: true
    });
    return folder.data.id;
  }
}

app.post('/api/upload', async (req, res) => {
  try {
    const { base64, credor, dataEfetivacao, obra, valor } = req.body;
    
    const buffer = Buffer.from(base64, 'base64');
    const fileName = `${credor} - ${dataEfetivacao.replace(/\//g, '-')}.pdf`;
    
    // Ano -> Mes Ano -> Obra -> Credor
    const dataParts = dataEfetivacao.split("/");
    const ano = dataParts[2];
    const mes = getNomeMes(parseInt(dataParts[1], 10) - 1);
    const nomeMesAno = `${mes} ${ano}`;
    
    const idAno = await getOrCreateFolder(PASTA_RAIZ_DESTINO_ID, ano);
    const idMes = await getOrCreateFolder(idAno, nomeMesAno);
    const idObra = await getOrCreateFolder(idMes, obra);
    const idCredor = await getOrCreateFolder(idObra, credor);
    
    // Upload do PDF
    const media = {
      mimeType: 'application/pdf',
      body: Readable.from(buffer)
    };
    
    const fileMetadata = {
      name: fileName,
      parents: [idCredor]
    };
    
    const file = await drive.files.create({
      resource: fileMetadata,
      media: media,
      fields: 'id, webViewLink',
      supportsAllDrives: true
    });
    
    const urlArquivo = file.data.webViewLink;
    
    // Gravar na planilha LOG_PAG
    const timestamp = new Date().toLocaleString("pt-BR");
    const rowData = [timestamp, nomeMesAno, obra, dataEfetivacao, credor, valor, urlArquivo];
    
    await sheets.spreadsheets.values.append({
      spreadsheetId: PLANILHA_LOG_ID,
      range: 'LOG_PAG!A:G',
      valueInputOption: 'USER_ENTERED',
      resource: { values: [rowData] }
    });
    
    res.json({ sucesso: true, url: urlArquivo });
    
  } catch (error) {
    console.error("Erro ao fazer upload:", error);
    res.status(500).json({ error: error.message });
  }
});

// Em produção no Render, usa a variável PORT do ambiente. Localmente usa 3000.
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Servidor rodando na porta ${PORT}`);
});
